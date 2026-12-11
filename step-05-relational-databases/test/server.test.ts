import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import { BUSINESS_QUESTIONS, DESIGN_COMPARISONS } from "../src/server";
import { withNeonClient } from "../src/db";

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
        client_name: "Vitest Step 05 Client",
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

const hasRealNeonUrl =
  typeof env.DATABASE_URL === "string" &&
  env.DATABASE_URL.startsWith("postgres") &&
  !env.DATABASE_URL.includes("ep-example");

describe("learn-mcp-step-05 Neon relational sales MCP server", () => {
  beforeAll(async () => {
    const statements = authMigrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    await env.AUTH_DB.batch(
      statements.map((stmt) => env.AUTH_DB.prepare(stmt))
    );
  });

  it("exposes three read-only fixed-SQL tools behind Better Auth", { timeout: 15000 }, async () => {
    const unauth = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);

    const client = await registerDcrClient();
    const user = await signUpUser(
      "Ayesha Sales",
      "ayesha-step05@stockroom.test",
      "Password123!"
    );
    const token = await mintOAuthAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      cookie: user.cookie,
    });

    const listRes = await postMcp(token, "tools/list");
    expect(listRes.status).toBe(200);
    const tools = (
      listRes.body.result as {
        tools: Array<{
          name: string;
          annotations?: Record<string, unknown>;
        }>;
      }
    ).tools;

    expect(tools.map((t) => t.name)).toEqual([
      "describe_schema",
      "answer_business_question",
      "compare_designs",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    // Reject unknown question names cleanly via Zod enum validation.
    const invalidQuestion = await callTool(token, "answer_business_question", {
      question: "SELECT * FROM users",
    });
    expect(invalidQuestion.isError).toBe(true);
  });

  it.skipIf(!hasRealNeonUrl)(
    "runs describe_schema, all 10 business questions, compare_designs, and isolates tenants on real Neon",
    { timeout: 30000 },
    async () => {
      const client = await registerDcrClient();
      const userA = await signUpUser(
        "Tenant A Admin",
        "tenant-a@stockroom.test",
        "Password123!"
      );
      const userB = await signUpUser(
        "Tenant B Admin",
        "tenant-b@stockroom.test",
        "Password123!"
      );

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

      const schema = await callTool(tokenA, "describe_schema", {
        includeStaging: true,
      });
      expect(schema.isError).toBeUndefined();
      const tables = schema.structuredContent?.tables as Array<{
        table: string;
      }>;
      expect(tables.map((t) => t.table)).toEqual([
        "categories",
        "customers",
        "products",
        "orders",
        "order_items",
        "flat_sales",
      ]);

      for (const question of BUSINESS_QUESTIONS) {
        const res = await callTool(tokenA, "answer_business_question", {
          question,
          limit: 5,
        });
        expect(res.isError, `Failed question ${question}`).toBeUndefined();
        expect((res.structuredContent?.rowCount as number) > 0).toBe(true);
      }

      for (const comparison of DESIGN_COMPARISONS) {
        const res = await callTool(tokenA, "compare_designs", { comparison });
        expect(res.isError, `Failed comparison ${comparison}`).toBeUndefined();
      }

      const cityCompare = await callTool(tokenA, "compare_designs", {
        comparison: "customer_cities",
      });
      const flatCities = (
        cityCompare.structuredContent?.flatResult as Array<{
          cities_in_flat_table: string[];
        }>
      )[0]?.cities_in_flat_table;
      expect(flatCities).toEqual(["Karachi", "Karachi South"]);

      // Verify tenant B never sees a customer inserted exclusively into tenant A.
      const orgARes = await env.AUTH_DB.prepare(
        'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
      )
        .bind(userA.userId)
        .first<{ organizationId: string }>();
      const orgA = orgARes!.organizationId;

      await withNeonClient(env.DATABASE_URL, async (pgClient) => {
        await pgClient.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust_secret_a', 'Secret Tenant A Buyer', 'secret-a@example.com', 'Multan')
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [orgA]
        );
        await pgClient.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ord_secret_a', 'cust_secret_a', DATE '2026-12-05', 'fulfilled')
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [orgA]
        );
        await pgClient.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ord_secret_a', 'SKU-RICE5', 5000, 21.00)
           ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
          [orgA]
        );
      });

      const bestB = await callTool(tokenB, "answer_business_question", {
        question: "best_customers",
        limit: 20,
      });
      const serializedB = JSON.stringify(bestB.structuredContent);
      expect(serializedB).not.toContain("Secret Tenant A Buyer");
    }
  );
});
