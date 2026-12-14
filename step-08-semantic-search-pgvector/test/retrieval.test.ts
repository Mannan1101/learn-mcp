import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../src/auth";
import { forTenant } from "../src/db";
import { assertValidVectors, embedTexts } from "../src/embeddings";
import { splitPolicyIntoPassages } from "../src/policies-seed";
import { TOOL_BUSINESS_QUERIES } from "../src/queries";
import { resolveTenantContext } from "../src/tenant";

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
        client_name: "Vitest Step 08 Client",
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
  args: Record<string, unknown> = {},
  id = 1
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
      id,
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
  const body = (await response.json()) as JsonRpcResult;
  expect(body.error).toBeUndefined();
  return body.result as unknown as ToolCallResultPayload;
}

const sharedConn = env.HYPERDRIVE?.connectionString ?? "";
const entConn = env.ENTERPRISE_HYPERDRIVE?.connectionString ?? "";
const hasRealNeon =
  sharedConn.startsWith("postgres") &&
  !sharedConn.includes("ep-example") &&
  entConn.startsWith("postgres") &&
  !entConn.includes("ep-example");

describe("step-08 pgvector semantic search, citations & abstention", () => {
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

  it("validates 1024-dim embeddings strictly and splits policy lines deterministically", async () => {
    for (const [name, sql] of Object.entries(TOOL_BUSINESS_QUERIES)) {
      expect(sql, `Query ${name} must filter on org_id`).toMatch(/\borg_id\b/i);
    }

    const { vectors, model } = await embedTexts(
      ["Can I give a 15% discount to a new customer?", "keeping vaccines cold"],
      { mode: "test" }
    );
    expect(model).toBe("test-bge-m3-1024");
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(1024);

    expect(() => assertValidVectors([[1, 2, 3]], 1)).toThrow(/expected 1024/i);
    expect(() => assertValidVectors([], 1)).toThrow(/Expected 1/);

    const passages = splitPolicyIntoPassages("1. Rule one.\n\n2. Rule two.");
    expect(passages).toEqual([
      { lineNumber: 1, content: "1. Rule one." },
      { lineNumber: 2, content: "2. Rule two." },
    ]);
  });

  it.skipIf(!hasRealNeon)(
    "cites matching passages, abstains below threshold, searches products by meaning/SKU, restricts add_policy_document, and isolates tenants under forced RLS",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Standard Distributor",
        "std-step08@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Enterprise Buyer",
        "ent-step08@stockroom.test",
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

      const orgA = await getOrgId(adminA.userId);
      const orgB = await getOrgId(adminB.userId);
      await setCompanyTenantTier(
        env.AUTH_DB,
        orgB,
        "dedicated",
        "ENTERPRISE_HYPERDRIVE"
      );

      const tokenA = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: adminA.cookie,
      });
      const tokenB = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: adminB.cookie,
      });

      // 1. Company A vs Company B discount rule differences with exact document/line citations.
      const qA = await callTool(tokenA, "search_sales_policy", {
        query: "Can I give a 15% discount to a new customer?",
      });
      expect(qA.isError, JSON.stringify(qA)).toBeUndefined();
      expect(qA.structuredContent?.abstained).toBe(false);
      const passagesA = qA.structuredContent?.passages as Array<{
        documentId: string;
        lineNumber: number;
        content: string;
      }>;
      expect(passagesA[0]?.documentId).toBe("discounts");
      expect(passagesA[0]?.lineNumber).toBe(1);
      expect(passagesA[0]?.content).toContain("10 percent");

      const qB = await callTool(tokenB, "search_sales_policy", {
        query: "Can I give a 15% discount to a new customer?",
      });
      expect(qB.structuredContent?.abstained).toBe(false);
      const passagesB = qB.structuredContent?.passages as Array<{
        documentId: string;
        lineNumber: number;
        content: string;
      }>;
      expect(passagesB[0]?.documentId).toBe("discounts");
      expect(passagesB[0]?.lineNumber).toBe(1);
      expect(passagesB[0]?.content).toContain("5 percent");

      // 2. Off-topic question abstains cleanly with zero passages.
      const abstainRes = await callTool(tokenA, "search_sales_policy", {
        query: "Can sales reps expense international airline lounge passes on travel?",
      });
      expect(abstainRes.structuredContent?.abstained).toBe(true);
      expect(abstainRes.structuredContent?.passages).toEqual([]);

      // 3. find_products searches by meaning ("keeping vaccines cold") and hybrid exact SKU.
      const coldProd = await callTool(tokenA, "find_products", {
        query: "something for keeping vaccines cold",
      });
      expect(coldProd.structuredContent?.abstained).toBe(false);
      const coldHits = coldProd.structuredContent?.products as Array<{
        sku: string;
      }>;
      expect(coldHits[0]?.sku).toBe("SKU-COLD20");

      const skuProd = await callTool(tokenA, "find_products", {
        query: "Do we carry SKU-TEA1?",
      });
      const skuHits = skuProd.structuredContent?.products as Array<{
        sku: string;
        matchType: string;
      }>;
      expect(skuHits[0]?.sku).toBe("SKU-TEA1");
      expect(skuHits[0]?.matchType).toBe("exact_code");

      // 4. add_policy_document replaces passages atomically and isolates between companies.
      const addB = await callTool(tokenB, "add_policy_document", {
        documentId: "secret-vault",
        title: "Enterprise Vault Protocol",
        content:
          "1. Secret purple flamingo vault code applies only to Company B diplomatic shipments.",
      });
      expect(addB.isError).toBeUndefined();
      expect(addB.structuredContent?.passagesStored).toBe(1);

      // Company A searching for Company B's unique passage NEVER returns it.
      const crossSearch = await callTool(tokenA, "search_sales_policy", {
        query: "Secret purple flamingo vault code diplomatic shipments",
      });
      expect(crossSearch.structuredContent?.abstained).toBe(true);
      expect(JSON.stringify(crossSearch.structuredContent?.passages)).not.toContain(
        "flamingo"
      );

      // Non-admin member cannot call add_policy_document; forced RLS enabled on new tables.
      const ctxA = await resolveTenantContext(env.AUTH_DB, adminA.userId, orgA);
      await forTenant(env, ctxA!, async (pg) => {
        const rlsCheck = await pg.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT relname, relrowsecurity, relforcerowsecurity
           FROM pg_class
           WHERE relname IN ('policy_documents', 'policy_passages')
           ORDER BY relname`
        );
        expect(rlsCheck.rows).toHaveLength(2);
        for (const r of rlsCheck.rows) {
          expect(r.relrowsecurity).toBe(true);
          expect(r.relforcerowsecurity).toBe(true);
        }
      });

      // Demote adminA -> member; verify add_policy_document refuses with 403 error.
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind(orgA, adminA.userId)
        .run();
      const memberAdd = await callTool(tokenA, "add_policy_document", {
        documentId: "member-blocked",
        title: "Should Fail",
        content: "1. Non-admins cannot alter company rules.",
      });
      expect(memberAdd.isError).toBe(true);
      expect(memberAdd.content[0]?.text).toContain("Forbidden (403)");
    }
  );
});
