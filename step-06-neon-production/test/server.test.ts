import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import { copyDemoSalesToOrg, forTenant, withPgClient } from "../src/db";
import {
  BUSINESS_QUESTIONS,
  TOOL_BUSINESS_QUERIES,
} from "../src/server";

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
        client_name: "Vitest Step 06 Client",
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

const hyperdriveConn = env.HYPERDRIVE?.connectionString ?? "";
const migrationUrl =
  ((env as unknown as Record<string, string>).MIGRATION_DATABASE_URL ?? "").trim();

const hasRealNeon =
  hyperdriveConn.startsWith("postgres") && !hyperdriveConn.includes("ep-example");

describe("learn-mcp-step-06 production Neon MCP server", () => {
  beforeAll(async () => {
    const statements = authMigrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    await env.AUTH_DB.batch(
      statements.map((stmt) => env.AUTH_DB.prepare(stmt))
    );
  });

  it("exposes all six production tools behind Better Auth with accurate annotations and static org_id check", { timeout: 15000 }, async () => {
    const unauth = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);

    // Query-level check (catches Planted Bug 3: missing WHERE org_id even with RLS).
    for (const [name, sql] of Object.entries(TOOL_BUSINESS_QUERIES)) {
      expect(sql, `Query ${name} must reference org_id`).toMatch(/\borg_id\b/i);
    }

    const client = await registerDcrClient();
    const user = await signUpUser(
      "Ayesha Step06",
      "ayesha-step06@stockroom.test",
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
      "list_orders",
      "get_sales_summary",
      "create_order",
    ]);

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("list_orders")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_order")?.annotations?.destructiveHint).toBe(false);
  });

  it.skipIf(!hasRealNeon)(
    "enforces NOBYPASSRLS, forced RLS, Lesson 19.10 hardening, pagination, transactional writes, and catches planted bugs",
    { timeout: 120000 },
    async () => {
      // 1. Verify connector role stockroom_app has NOBYPASSRLS and forced RLS is on every table.
      await withPgClient(hyperdriveConn, async (pg) => {
        const roleRes = await pg.query<{
          current_user: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          can_truncate_orders: boolean;
        }>(
          `SELECT current_user, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole,
                  has_table_privilege('stockroom_app', 'orders', 'TRUNCATE') AS can_truncate_orders
           FROM pg_roles
           WHERE rolname = 'stockroom_app'`
        );
        expect(roleRes.rows[0]?.current_user).toBe("stockroom_app");
        expect(roleRes.rows[0]?.rolbypassrls).toBe(false);
        expect(roleRes.rows[0]?.rolsuper).toBe(false);
        expect(roleRes.rows[0]?.rolcreatedb).toBe(false);
        expect(roleRes.rows[0]?.rolcreaterole).toBe(false);
        expect(roleRes.rows[0]?.can_truncate_orders).toBe(false);

        const rlsRes = await pg.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE (n.nspname = 'public' AND c.relname IN ('categories','customers','products','orders','order_items'))
              OR (n.nspname = 'staging' AND c.relname = 'flat_sales')
           ORDER BY c.relname`
        );
        expect(rlsRes.rows).toHaveLength(6);
        for (const row of rlsRes.rows) {
          expect(row.relrowsecurity, row.relname).toBe(true);
          expect(row.relforcerowsecurity, row.relname).toBe(true);
        }

        // Planted Bug 2 check (query outside forTenant / unset app.tenant_id): fails closed with 0 rows.
        const noTenantRes = await pg.query<{ cnt: number }>(
          "SELECT COUNT(*)::int AS cnt FROM orders"
        );
        expect(noTenantRes.rows[0]?.cnt).toBe(0);

        // DDL must fail for stockroom_app.
        await expect(
          pg.query("ALTER TABLE orders ADD COLUMN hack text")
        ).rejects.toThrow();

        // TRUNCATE must fail for stockroom_app.
        await expect(pg.query("TRUNCATE TABLE orders")).rejects.toThrow();
      });

      // 2. Authenticate two isolated companies through Better Auth + test all production tools.
      const client = await registerDcrClient();
      const userA = await signUpUser(
        "Tenant A Prod",
        "tenant-a-step06@stockroom.test",
        "Password123!"
      );
      const userB = await signUpUser(
        "Tenant B Prod",
        "tenant-b-step06@stockroom.test",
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

      const orgARow = await env.AUTH_DB.prepare(
        'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
      )
        .bind(userA.userId)
        .first<{ organizationId: string }>();
      const orgBRow = await env.AUTH_DB.prepare(
        'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
      )
        .bind(userB.userId)
        .first<{ organizationId: string }>();
      const orgA = orgARow!.organizationId;
      const orgB = orgBRow!.organizationId;

      await copyDemoSalesToOrg(hyperdriveConn, orgA);
      await copyDemoSalesToOrg(hyperdriveConn, orgB);

      // Pagination check across list_orders.
      const page1 = await callTool(tokenA, "list_orders", { limit: 5 });
      expect(page1.isError).toBeUndefined();
      const p1Orders = page1.structuredContent?.orders as Array<{ orderId: string }>;
      expect(p1Orders).toHaveLength(5);
      expect(page1.structuredContent?.hasMore).toBe(true);
      const cursor1 = page1.structuredContent?.nextCursor as string;
      expect(cursor1).toBeTruthy();

      const page2 = await callTool(tokenA, "list_orders", {
        limit: 5,
        cursor: cursor1,
      });
      const p2Orders = page2.structuredContent?.orders as Array<{ orderId: string }>;
      expect(p2Orders.length).toBeGreaterThan(0);
      const overlap = p1Orders.filter((a) =>
        p2Orders.some((b) => b.orderId === a.orderId)
      );
      expect(overlap).toHaveLength(0);

      // get_sales_summary check.
      for (const groupBy of ["month", "product", "customer"] as const) {
        const sumRes = await callTool(tokenA, "get_sales_summary", { groupBy });
        expect(sumRes.isError).toBeUndefined();
        expect(
          (sumRes.structuredContent?.groups as unknown[]).length
        ).toBeGreaterThan(0);
      }

      // Spot check answer_business_question still works through Hyperdrive + forTenant.
      for (const q of [BUSINESS_QUESTIONS[0], BUSINESS_QUESTIONS[1]]) {
        const qRes = await callTool(tokenA, "answer_business_question", {
          question: q,
          limit: 5,
        });
        expect(qRes.isError).toBeUndefined();
      }

      // create_order atomic write + snapshot catalog_price + rollback on bad item.
      const created = await callTool(tokenA, "create_order", {
        customerId: "cust_kf",
        status: "fulfilled",
        items: [
          { productId: "SKU-RICE5", quantity: 2 },
          { productId: "SKU-TEA1", quantity: 1 },
        ],
      });
      expect(created.isError).toBeUndefined();
      const createdOrderId = created.structuredContent?.orderId as string;
      expect(createdOrderId).toMatch(/^ord_/);
      expect(created.structuredContent?.orderTotal).toBe(57.5); // 2 * 21.00 + 1 * 15.50

      // Bad item inside create_order must return recoverable error and roll back completely.
      const beforeCount = await forTenant(
        hyperdriveConn,
        { orgId: orgA },
        async (pg) =>
          (
            await pg.query<{ cnt: number }>(
              "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1",
              [orgA]
            )
          ).rows[0]!.cnt
      );
      const badCreate = await callTool(tokenA, "create_order", {
        customerId: "cust_kf",
        items: [
          { productId: "SKU-RICE5", quantity: 1 },
          { productId: "SKU-DOES-NOT-EXIST", quantity: 1 },
        ],
      });
      expect(badCreate.isError).toBe(true);
      const afterCount = await forTenant(
        hyperdriveConn,
        { orgId: orgA },
        async (pg) =>
          (
            await pg.query<{ cnt: number }>(
              "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1",
              [orgA]
            )
          ).rows[0]!.cnt
      );
      expect(afterCount).toBe(beforeCount);

      // 3. Data Matrix (Lesson 19.12): insert exclusive Tenant A record, try reading/writing as Tenant B.
      await forTenant(hyperdriveConn, { orgId: orgA }, async (pg) => {
        await pg.query(
          `INSERT INTO categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'cat_secret_a', 'Secret A Category', 0.10)
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price)
           VALUES ($1, 'SKU-SECRET-A', 'cat_secret_a', 'SKU-SECRET-A', 'Secret A Product', 999.00)
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust_secret_a', 'Secret Tenant A Corp', 'secret-a-06@example.com', 'Quetta')
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, 'ord_secret_a', 'cust_secret_a', DATE '2026-12-10', 'fulfilled')
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [orgA]
        );
        await pg.query(
          `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ord_secret_a', 'SKU-SECRET-A', 10, 999.00)
           ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
          [orgA]
        );
      });

      // Lesson 19.10: "Not found" error for nonexistent customer == cross-tenant customer.
      const missingRes = await callTool(tokenB, "create_order", {
        customerId: "cust_nonexistent_xyz",
        items: [{ productId: "SKU-RICE5", quantity: 1 }],
      });
      const crossTenantRes = await callTool(tokenB, "create_order", {
        customerId: "cust_secret_a",
        items: [{ productId: "SKU-RICE5", quantity: 1 }],
      });
      expect(missingRes.isError).toBe(true);
      expect(crossTenantRes.isError).toBe(true);
      expect(crossTenantRes.content[0]?.text).toBe(
        'Not found: customer "cust_secret_a" was not found.'
      );
      expect(missingRes.content[0]?.text).toBe(
        'Not found: customer "cust_nonexistent_xyz" was not found.'
      );

      // Verify Tenant B sees ZERO Tenant A secret records across EVERY business table under stockroom_app.
      await forTenant(hyperdriveConn, { orgId: orgB }, async (pg) => {
        expect(
          (
            await pg.query(
              "SELECT 1 FROM categories WHERE category_id = 'cat_secret_a'"
            )
          ).rows
        ).toHaveLength(0);
        expect(
          (
            await pg.query(
              "SELECT 1 FROM products WHERE product_id = 'SKU-SECRET-A'"
            )
          ).rows
        ).toHaveLength(0);
        expect(
          (
            await pg.query(
              "SELECT 1 FROM customers WHERE customer_id = 'cust_secret_a'"
            )
          ).rows
        ).toHaveLength(0);
        expect(
          (await pg.query("SELECT 1 FROM orders WHERE order_id = 'ord_secret_a'"))
            .rows
        ).toHaveLength(0);
        expect(
          (
            await pg.query(
              "SELECT 1 FROM order_items WHERE order_id = 'ord_secret_a'"
            )
          ).rows
        ).toHaveLength(0);

        // Real WITH CHECK policy must refuse inserting a row stamped with orgA from orgB session.
        await expect(
          pg.query(
            `INSERT INTO categories (org_id, category_id, name, tax_rate)
             VALUES ($1, 'cat_forged', 'Forged Category', 0.05)`,
            [orgA]
          )
        ).rejects.toThrow();
      });

      // Verify MCP tools called as Tenant B never return Tenant A's secret data.
      const listB = await callTool(tokenB, "list_orders", {
        customerId: "cust_secret_a",
      });
      expect(listB.structuredContent?.orders).toEqual([]);
      const sumB = await callTool(tokenB, "get_sales_summary", {
        groupBy: "customer",
      });
      expect(JSON.stringify(sumB.structuredContent)).not.toContain(
        "Secret Tenant A Corp"
      );

      // Planted Bug 1 verification (using rolled-back DDL transaction via owner URL if available):
      // Proves WITH CHECK (true) WOULD allow Tenant B to insert into Tenant A, whereas real policy blocks it.
      if (migrationUrl) {
        await withPgClient(migrationUrl, async (ownerPg) => {
          // Owner also must not be able to TRUNCATE thanks to BEFORE TRUNCATE trigger.
          await expect(ownerPg.query("TRUNCATE TABLE order_items")).rejects.toThrow(
            /TRUNCATE is disabled/
          );

          await ownerPg.query("BEGIN");
          try {
            await ownerPg.query(`
              ALTER POLICY tenant_isolation ON categories
              USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
              WITH CHECK (true)
            `);
            await ownerPg.query(
              "DO $$ BEGIN EXECUTE format('GRANT stockroom_app TO %I', current_user); END $$;"
            );
            await ownerPg.query("SET LOCAL ROLE stockroom_app");
            await ownerPg.query(
              "SELECT set_config('app.tenant_id', $1, true)",
              [orgB]
            );
            // Under the planted bug (WITH CHECK (true)), Tenant B's insert for orgA succeeds
            // (omitting RETURNING so USING isn't checked on return), then orgA sees it until rollback.
            await ownerPg.query(
              `INSERT INTO categories (org_id, category_id, name, tax_rate)
               VALUES ($1, 'cat_planted_bug', 'Planted Bug', 0.05)`,
              [orgA]
            );
            await ownerPg.query(
              "SELECT set_config('app.tenant_id', $1, true)",
              [orgA]
            );
            const leakedRow = await ownerPg.query<{ org_id: string }>(
              "SELECT org_id FROM categories WHERE category_id = 'cat_planted_bug'"
            );
            expect(leakedRow.rows[0]?.org_id).toBe(orgA);
          } finally {
            await ownerPg.query("ROLLBACK");
          }
        });
      }
    }
  );
});
