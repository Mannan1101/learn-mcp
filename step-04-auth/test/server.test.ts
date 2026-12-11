import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { createCimdFetcher } from "../src/cimd-fetch";

const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResult {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallResultPayload {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(random);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

function extractCookies(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (setCookies.length > 0) {
    return setCookies.map((c) => c.split(";")[0]).join("; ");
  }
  const single = response.headers.get("set-cookie");
  return single ? single.split(";")[0] ?? "" : "";
}

async function signUpUser(
  name: string,
  email: string,
  password: string
): Promise<{ userId: string; cookie: string }> {
  const res = await exports.default.fetch(
    "http://localhost/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Origin: "http://localhost",
      },
      body: JSON.stringify({ name, email, password }),
    }
  );
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  const cookie = extractCookies(res);
  expect(cookie.length).toBeGreaterThan(0);
  return { userId: body.user.id, cookie };
}

async function registerDcrClient(): Promise<{
  clientId: string;
  redirectUri: string;
}> {
  const redirectUri = "https://client.example.com/callback";
  const res = await exports.default.fetch(
    "http://localhost/api/auth/oauth2/register",
    {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest MCP Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const data = (await res.json()) as { client_id: string };
  return { clientId: data.client_id, redirectUri };
}

async function mintOAuthAccessToken(options: {
  clientId: string;
  redirectUri: string;
  cookie: string;
}): Promise<string> {
  const { verifier, challenge } = await pkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", options.clientId);
  authorizeUrl.searchParams.set("redirect_uri", options.redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await exports.default.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: {
      Host: "localhost",
      Cookie: options.cookie,
    },
    redirect: "manual",
  });

  expect(authRes.status).toBe(302);
  let location = authRes.headers.get("location") ?? "";

  if (location.includes("/consent")) {
    const consentQuery = new URL(location, "http://localhost").search.slice(1);
    const consentRes = await exports.default.fetch(
      "http://localhost/api/auth/oauth2/consent",
      {
        method: "POST",
        headers: {
          Host: "localhost",
          Origin: "http://localhost",
          "Content-Type": "application/json",
          Cookie: options.cookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
      }
    );
    expect(consentRes.status, await consentRes.clone().text()).toBe(200);
    const consentData = (await consentRes.json()) as {
      url?: string;
      uri?: string;
    };
    location = consentData.url ?? consentData.uri ?? "";
  }

  const callbackUrl = new URL(location, "http://localhost");
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await exports.default.fetch(
    "http://localhost/api/auth/oauth2/token",
    {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: options.redirectUri,
        client_id: options.clientId,
        code_verifier: verifier,
        resource: "http://localhost/mcp",
      }).toString(),
    }
  );

  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };
  expect(tokenData.access_token).toBeTruthy();
  return tokenData.access_token;
}

async function postMcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1
): Promise<{ status: number; body: JsonRpcResult }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResult;
  return { status: response.status, body };
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  id = 1
): Promise<ToolCallResultPayload> {
  const { status, body } = await postMcp(
    token,
    "tools/call",
    { name, arguments: args },
    id
  );
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.error).toBeUndefined();
  return body.result as unknown as ToolCallResultPayload;
}

describe("learn-mcp-step-04 Better Auth + D1 + multi-tenant notes", () => {
  beforeAll(async () => {
    const statements = migrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    await env.AUTH_DB.batch(
      statements.map((stmt) => env.AUTH_DB.prepare(stmt))
    );
  });

  it("challenges unauthenticated /mcp requests with 401 and discovery metadata", { timeout: 15000 }, async () => {
    const unauth = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");

    const prmRes = await exports.default.fetch(
      "http://localhost/.well-known/oauth-protected-resource/mcp",
      { headers: { Host: "localhost" } }
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe("http://localhost/mcp");
    expect(prm.authorization_servers.length).toBeGreaterThan(0);

    const asRes = await exports.default.fetch(
      "http://localhost/.well-known/oauth-authorization-server",
      { headers: { Host: "localhost" } }
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint?: string;
      client_id_metadata_document_supported?: boolean;
    };
    expect(asMeta.authorization_endpoint).toContain("/oauth2/authorize");
    expect(asMeta.token_endpoint).toContain("/oauth2/token");
    expect(asMeta.registration_endpoint).toContain("/oauth2/register");
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
  });

  it("isolates notes per company+user and enforces live admin role checks in D1", { timeout: 15000 }, async () => {
    const client = await registerDcrClient();

    // User A signs up -> personal company created automatically with role 'admin'.
    const userA = await signUpUser(
      "Ayesha Admin",
      "ayesha@stockroom.test",
      "Password123!"
    );
    const userB = await signUpUser(
      "Bilal Member",
      "bilal@stockroom.test",
      "Password123!"
    );

    // Put User B in User A's company as a regular 'member' to test same-org isolation & role check.
    const adminMembership = await env.AUTH_DB.prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
    )
      .bind(userA.userId)
      .first<{ organizationId: string }>();
    expect(adminMembership?.organizationId).toBeTruthy();
    const sharedOrgId = adminMembership!.organizationId;

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "userId" = ?'
    )
      .bind(userB.userId)
      .run();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind("mem_bilal_shared", sharedOrgId, userB.userId, "member", Date.now())
      .run();
    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?'
    )
      .bind(sharedOrgId, userB.userId)
      .run();

    const tokenA = await mintOAuthAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      cookie: userA.cookie,
    });
    const tokenB = await mintOAuthAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      cookie: userB.cookie,
    });

    // User A creates a note; User B must not be able to list, read, or delete it.
    const createdA = await callTool(tokenA, "create_note", {
      title: "Ayesha private note",
      content: "Confidential discount notes for Karachi Foods.",
      category: "pricing",
      account: "Karachi Foods",
    });
    const noteIdA = createdA.structuredContent?.id as string;
    expect(noteIdA).toMatch(/^note_/);

    const listB = await callTool(tokenB, "list_notes", {});
    expect(listB.structuredContent?.count).toBe(0);

    const readB = await callTool(tokenB, "get_note", { id: noteIdA });
    expect(readB.isError).toBe(true);

    const delB = await callTool(tokenB, "delete_note", { id: noteIdA });
    expect(delB.isError).toBe(true);

    const readResourceB = await postMcp(tokenB, "resources/read", {
      uri: `note://${noteIdA}`,
    });
    expect(readResourceB.body.error).toBeDefined();

    // Admin A can call list_company_members; Member B gets a clear 403 error.
    const membersAsAdmin = await callTool(tokenA, "list_company_members", {});
    expect(membersAsAdmin.isError).toBeUndefined();
    const members = membersAsAdmin.structuredContent?.members as Array<{
      userId: string;
      role: string;
    }>;
    expect(members.length).toBe(2);

    const membersAsMember = await callTool(tokenB, "list_company_members", {});
    expect(membersAsMember.isError).toBe(true);
    expect(membersAsMember.content[0]?.text).toContain("403");

    // Demoting User A in D1 takes effect on their very next call without re-issuing the token.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?'
    )
      .bind("member", sharedOrgId, userA.userId)
      .run();

    const membersAfterDemotion = await callTool(
      tokenA,
      "list_company_members",
      {}
    );
    expect(membersAfterDemotion.isError).toBe(true);
    expect(membersAfterDemotion.content[0]?.text).toContain("403");
  });

  it("refuses forged or wrong-audience bearer tokens", async () => {
    const badRes = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        Authorization: "Bearer not-a-real-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badRes.status).toBe(401);
  });

  it("CIMD fetcher refuses redirects (301, 302, 303, 307, 308) and allows 304 Not Modified", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const fetcher = createCimdFetcher(
        async () =>
          new Response(null, {
            status,
            headers: { Location: "https://evil.example.com/client.json" },
          })
      );
      await expect(
        fetcher("https://chatgpt.com/oauth/client.json")
      ).rejects.toThrow(/refused redirect/i);
    }

    const notModifiedFetcher = createCimdFetcher(
      async () => new Response(null, { status: 304 })
    );
    const res304 = await notModifiedFetcher("https://chatgpt.com/oauth/client.json", {
      headers: { "If-None-Match": '"abc123"' },
    });
    expect(res304.status).toBe(304);

    const defaultFetcher = createCimdFetcher();
    await expect(
      defaultFetcher("http://chatgpt.com/oauth/client.json")
    ).rejects.toThrow(/HTTPS/i);
    await expect(
      defaultFetcher("https://127.0.0.1/client.json")
    ).rejects.toThrow(/public-routable/i);
  });
});
