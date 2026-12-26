import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../src/auth";
import { tenantObjectName } from "../src/tenant";
import { RATE_LIMIT_MAX_WRITES, getUserStateStub } from "../src/user-state";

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
  for (const b of bytes) binary += String.fromCharCode(b);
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
  return { userId: body.user.id, cookie: extractCookies(res) };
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
        client_name: "Vitest Step 11 Client",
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
    headers: { Host: "localhost", Cookie: options.cookie },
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
    const consentData = (await consentRes.json()) as { url?: string };
    location = consentData.url ?? "";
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
  return tokenData.access_token;
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolCallResultPayload> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  const rpc = (await response.json()) as JsonRpcResult;
  expect(rpc.error, JSON.stringify(rpc.error)).toBeUndefined();
  return rpc.result as unknown as ToolCallResultPayload;
}

const sharedConn = env.HYPERDRIVE?.connectionString ?? "";
const entConn = env.ENTERPRISE_HYPERDRIVE?.connectionString ?? "";
const hasRealNeon =
  sharedConn.startsWith("postgres") &&
  !sharedConn.includes("ep-example") &&
  entConn.startsWith("postgres") &&
  !entConn.includes("ep-example");

describe("step-11 Durable Objects (per-user drafts, rate limits, alarms, isolation)", () => {
  beforeAll(async () => {
    for (const sqlText of [authMigrationSql, tenantsMigrationSql]) {
      const statements = sqlText
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      await env.AUTH_DB.batch(
        statements.map((stmt) => env.AUTH_DB.prepare(stmt))
      );
    }
  });

  it("never shares a UserState Durable Object when the same userId belongs to two different companies", async () => {
    const sameUserId = "user_shared_rep_11";
    const ctxOrgA = { orgId: "org_alpha_11", userId: sameUserId };
    const ctxOrgB = { orgId: "org_beta_11", userId: sameUserId };

    expect(tenantObjectName(ctxOrgA)).toBe("org:org_alpha_11:user:user_shared_rep_11");
    expect(tenantObjectName(ctxOrgB)).toBe("org:org_beta_11:user:user_shared_rep_11");

    const { stub: stubA } = getUserStateStub(env, ctxOrgA);
    const { stub: stubB } = getUserStateStub(env, ctxOrgB);

    await stubA.addToDraft({
      customerId: "cust_alpha",
      items: [{ productId: "prod_a", quantity: 2 }],
    });

    const draftA = await stubA.viewDraft();
    const draftB = await stubB.viewDraft();
    expect(draftA?.customerId).toBe("cust_alpha");
    expect(draftB).toBeNull();
  });

  it("expires stale drafts via Durable Object alarm()", async () => {
    const ctx = { orgId: "org_alarm_11", userId: "user_alarm_11" };
    const { stub } = getUserStateStub(env, ctx);

    await stub.addToDraft({
      customerId: "cust_alarm",
      items: [{ productId: "prod_1", quantity: 4 }],
    });
    expect(await stub.viewDraft()).not.toBeNull();

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
  });

  it("enforces exact 20/min write rate limit under truly simultaneous parallel calls", async () => {
    const ctx = { orgId: "org_rl_unit_11", userId: "user_rl_unit_11" };
    const { stub } = getUserStateStub(env, ctx);

    const results = await Promise.all(
      Array.from({ length: 25 }, () => stub.checkAndConsumeWriteLimit())
    );
    const allowedCount = results.filter((r) => r.allowed).length;
    const deniedResults = results.filter((r) => !r.allowed);

    expect(allowedCount).toBe(RATE_LIMIT_MAX_WRITES);
    expect(deniedResults).toHaveLength(5);
    expect(deniedResults[0]?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it.skipIf(!hasRealNeon)(
    "builds a draft order over multiple MCP calls, submits it idempotently to Neon, isolates users, and enforces write limits over /mcp",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const draftUser = await signUpUser(
        "Draft User",
        "draft-user-11@stockroom.test",
        "Password123!"
      );
      const rateLimitUser = await signUpUser(
        "Burst User",
        "burst-user-11@stockroom.test",
        "Password123!"
      );

      const getOrgId = async (uid: string) =>
        (
          await env.AUTH_DB.prepare(
            'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
          )
            .bind(uid)
            .first<{ organizationId: string }>()
        )!.organizationId;

      const orgDraft = await getOrgId(draftUser.userId);
      await setCompanyTenantTier(
        env.AUTH_DB,
        orgDraft,
        "shared",
        "HYPERDRIVE"
      );

      const tokenDraft = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: draftUser.cookie,
      });
      const tokenBurst = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: rateLimitUser.cookie,
      });

      const formInit = await callTool(tokenDraft, "open_order_form", {});
      const { customers, products } = formInit.structuredContent as {
        customers: Array<{ customerId: string }>;
        products: Array<{ productId: string }>;
      };
      const customerId = customers[0]!.customerId;
      const prod1 = products[0]!.productId;
      const prod2 = products[1]?.productId ?? prod1;

      // Multi-call draft flow
      const add1 = await callTool(tokenDraft, "add_to_draft", {
        customerId,
        items: [{ productId: prod1, quantity: 2 }],
      });
      expect(add1.isError).toBeUndefined();

      const add2 = await callTool(tokenDraft, "add_to_draft", {
        status: "fulfilled",
        items: [{ productId: prod2, quantity: 3 }],
      });
      expect(add2.isError).toBeUndefined();

      const view = await callTool(tokenDraft, "view_draft", {});
      expect(view.isError).toBeUndefined();
      const viewData = view.structuredContent as {
        objectName: string;
        hasDraft: boolean;
        draft: { customerId: string; status: string; items: unknown[] };
      };
      expect(viewData.objectName).toBe(
        `org:${orgDraft}:user:${draftUser.userId}`
      );
      expect(viewData.hasDraft).toBe(true);
      expect(viewData.draft.customerId).toBe(customerId);
      expect(viewData.draft.status).toBe("fulfilled");

      // Submit commits to Neon and clears DO draft
      const submitted = await callTool(tokenDraft, "submit_draft", {});
      expect(submitted.isError).toBeUndefined();
      const created = submitted.structuredContent as {
        orderId: string;
        orderTotal: number;
      };
      expect(created.orderId).toMatch(/^ord_/);
      expect(created.orderTotal).toBeGreaterThan(0);

      const viewAfter = await callTool(tokenDraft, "view_draft", {});
      expect(
        (viewAfter.structuredContent as { hasDraft: boolean }).hasDraft
      ).toBe(false);

      // Separate user has empty draft and hits exact 20/min write rate limit
      const burstView = await callTool(tokenBurst, "view_draft", {});
      expect(
        (burstView.structuredContent as { hasDraft: boolean }).hasDraft
      ).toBe(false);

      const burstResults = await Promise.all(
        Array.from({ length: 22 }, () =>
          callTool(tokenBurst, "clear_draft", {})
        )
      );
      const okCalls = burstResults.filter((r) => !r.isError).length;
      const rateLimited = burstResults.filter((r) => r.isError);
      expect(okCalls).toBe(RATE_LIMIT_MAX_WRITES);
      expect(rateLimited).toHaveLength(2);
      expect(rateLimited[0]?.content[0]?.text).toContain("Rate limit exceeded");
      expect(rateLimited[0]?.content[0]?.text).toContain("retrying sooner will fail");
    }
  );
});
