import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../../src/auth";
import { forTenant } from "../../src/db";
import { TOOL_BUSINESS_QUERIES } from "../../src/queries";
import { resolveTenantContext, tenantKey } from "../../src/tenant";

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
        client_name: "Vitest Step 07 Multi-Tenant Client",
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
  selectOrgId?: string;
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
    if (options.selectOrgId) {
      const selectRes = await exports.default.fetch(
        "http://localhost/api/mcp/select-company",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: options.cookie,
          },
          body: JSON.stringify({ organizationId: options.selectOrgId }),
        }
      );
      expect(selectRes.status, await selectRes.clone().text()).toBe(200);
    }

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
  args: Record<string, unknown> = {},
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

const sharedConn = env.HYPERDRIVE?.connectionString ?? "";
const entConn = env.ENTERPRISE_HYPERDRIVE?.connectionString ?? "";
const hasRealNeon =
  sharedConn.startsWith("postgres") &&
  !sharedConn.includes("ep-example") &&
  entConn.startsWith("postgres") &&
  !entConn.includes("ep-example");

describe("cross-tenant & multi-database isolation suite", () => {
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

  it("enforces static org_id query check and rejects tool input containing org_id or user_id", { timeout: 20000 }, async () => {
    for (const [name, sql] of Object.entries(TOOL_BUSINESS_QUERIES)) {
      expect(sql, `Query ${name} must filter on org_id`).toMatch(/\borg_id\b/i);
    }

    const client = await registerDcrClient();
    const user = await signUpUser(
      "Input Guard Admin",
      "guard-step07@stockroom.test",
      "Password123!"
    );
    const token = await mintOAuthAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      cookie: user.cookie,
    });

    // Strict Zod schema rejects attempts to inject org_id or user_id in tool arguments.
    const smuggledOrg = await callTool(token, "list_orders", {
      org_id: "org_another_company",
    });
    expect(smuggledOrg.isError).toBe(true);

    const smuggledUser = await callTool(token, "remove_member", {
      email: "someone@stockroom.test",
      user_id: "usr_victim",
    });
    expect(smuggledUser.isError).toBe(true);
  });

  it.skipIf(!hasRealNeon)(
    "routes shared vs dedicated enterprise tenants, isolates data/KV/resources, verifies RBAC, revokes removed members, and switches companies without looping",
    { timeout: 150000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Shared Co Admin",
        "shared-admin@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Enterprise Retailer Admin",
        "ent-admin@stockroom.test",
        "Password123!"
      );
      const memberUser = await signUpUser(
        "Invited Staff",
        "staff-invite@stockroom.test",
        "Password123!"
      );

      const getOrgIdForUser = async (uid: string) => {
        const r = await env.AUTH_DB.prepare(
          'SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1'
        )
          .bind(uid)
          .first<{ organizationId: string }>();
        return r!.organizationId;
      };

      const orgA = await getOrgIdForUser(adminA.userId); // shared tier
      const orgB = await getOrgIdForUser(adminB.userId); // promote to dedicated tier
      const orgStaffPersonal = await getOrgIdForUser(memberUser.userId);

      // Promote Company B to the dedicated enterprise Neon database tier.
      await setCompanyTenantTier(
        env.AUTH_DB,
        orgB,
        "dedicated",
        "ENTERPRISE_HYPERDRIVE"
      );

      const resolvedA = await resolveTenantContext(env.AUTH_DB, adminA.userId, orgA);
      const resolvedB = await resolveTenantContext(env.AUTH_DB, adminB.userId, orgB);
      expect(resolvedA?.tier).toBe("shared");
      expect(resolvedA?.dbBinding).toBe("HYPERDRIVE");
      expect(resolvedB?.tier).toBe("dedicated");
      expect(resolvedB?.dbBinding).toBe("ENTERPRISE_HYPERDRIVE");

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

      // 1. Company B (dedicated tier) creates an exclusive customer + order; verify stored ONLY in ENTERPRISE DB.
      await forTenant(env, resolvedB!, async (pg) => {
        await pg.query(
          `INSERT INTO categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'cat_ent', 'Enterprise Exclusives', 0.05)
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [orgB]
        );
        await pg.query(
          `INSERT INTO customers (org_id, customer_id, name, email, city)
           VALUES ($1, 'cust_ent_only', 'Enterprise Flagship', 'vip@enterprise.test', 'Karachi')
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [orgB]
        );
      });

      // Seed baseline demo rows in B by calling get_order / list_orders first, then create exclusive order in B.
      await callTool(tokenB, "list_orders", { limit: 1 });
      const createdB = await callTool(tokenB, "create_order", {
        customerId: "cust_ent_only",
        status: "fulfilled",
        items: [{ productId: "SKU-RICE5", quantity: 10 }],
      });
      expect(createdB.isError).toBeUndefined();
      const secretOrderB = createdB.structuredContent?.orderId as string;

      // Verify Company A (shared tier) CANNOT see Company B's order even by guessed order ID.
      const guessedOrder = await callTool(tokenA, "get_order", {
        orderId: secretOrderB,
      });
      expect(guessedOrder.isError).toBe(true);
      expect(guessedOrder.content[0]?.text).toBe(
        `Not found: order "${secretOrderB}" was not found.`
      );

      // Same identical "Not found" message as a nonexistent order ID.
      const fakeOrder = await callTool(tokenA, "get_order", {
        orderId: "ord_never_existed",
      });
      expect(fakeOrder.isError).toBe(true);
      expect(fakeOrder.content[0]?.text).toBe(
        'Not found: order "ord_never_existed" was not found.'
      );

      // Company A also cannot create an order for Company B's exclusive customer.
      const crossCust = await callTool(tokenA, "create_order", {
        customerId: "cust_ent_only",
        items: [{ productId: "SKU-RICE5", quantity: 1 }],
      });
      expect(crossCust.isError).toBe(true);
      expect(crossCust.content[0]?.text).toContain("Not found: customer");

      // Query WITHOUT WHERE org_id running via forTenant under A must never see orgB rows (RLS fails closed to orgA).
      const noWhereRows = await forTenant(env, resolvedA!, async (pg) => {
        const res = await pg.query<{ order_id: string }>(
          "SELECT order_id FROM orders"
        );
        return res.rows.map((r) => r.order_id);
      });
      expect(noWhereRows).not.toContain(secretOrderB);

      // 2. Company settings: Neon RLS + KV cache under tenantKey(ctx, "settings"), isolated per company.
      const updateB = await callTool(tokenB, "update_company_settings", {
        currency: "USD",
        fiscalYearStartMonth: 1,
        highValueOrderThreshold: 99000,
      });
      expect(updateB.isError).toBeUndefined();

      const getB1 = await callTool(tokenB, "get_company_settings");
      expect(getB1.structuredContent?.currency).toBe("USD");
      expect(getB1.structuredContent?.cacheSource).toBe("database");

      const getB2 = await callTool(tokenB, "get_company_settings");
      expect(getB2.structuredContent?.cacheSource).toBe("kv_cache");

      // KV keys for A and B remain strictly separate; A keeps default PKR.
      const getA = await callTool(tokenA, "get_company_settings");
      expect(getA.structuredContent?.currency).toBe("PKR");
      expect(
        await env.SETTINGS_KV.get(tenantKey(resolvedB!, "settings"))
      ).toContain("USD");

      // MCP Resource reads only the verified token's company profile.
      const resourceA = await postMcp(tokenA, "resources/read", {
        uri: "stockroom://company/profile",
      });
      expect(resourceA.status, JSON.stringify(resourceA.body)).toBe(200);
      const resourceTextA = JSON.stringify(resourceA.body.result);
      expect(resourceTextA).toContain(orgA);
      expect(resourceTextA).not.toContain(orgB);

      // 3. Invitations: admin invites staff -> unverified email blocked -> verified email accepted -> multi-company picker.
      const inviteRes = await callTool(tokenA, "invite_member", {
        email: "staff-invite@stockroom.test",
        role: "member",
      });
      expect(inviteRes.isError).toBeUndefined();
      const invId = inviteRes.structuredContent?.invitationId as string;

      // Mismatched user (adminB) cannot accept staff's invite -> 403.
      const wrongUserAccept = await exports.default.fetch(
        "http://localhost/api/mcp/accept-invite",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: adminB.cookie,
          },
          body: JSON.stringify({ invitationId: invId }),
        }
      );
      expect(wrongUserAccept.status).toBe(403);

      // Staff without verified email is blocked -> 403.
      const unverifiedAccept = await exports.default.fetch(
        "http://localhost/api/mcp/accept-invite",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: memberUser.cookie,
          },
          body: JSON.stringify({ invitationId: invId }),
        }
      );
      expect(unverifiedAccept.status).toBe(403);

      // Simulate email verification on server; matching verified email succeeds -> 200.
      await env.AUTH_DB.prepare(
        'UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?'
      )
        .bind(memberUser.userId)
        .run();

      const verifiedAccept = await exports.default.fetch(
        "http://localhost/api/mcp/accept-invite",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: memberUser.cookie,
          },
          body: JSON.stringify({ invitationId: invId }),
        }
      );
      expect(verifiedAccept.status, await verifiedAccept.clone().text()).toBe(200);

      // User cannot select an org they do NOT belong to (orgB).
      const forbiddenPick = await exports.default.fetch(
        "http://localhost/api/mcp/select-company",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: memberUser.cookie,
          },
          body: JSON.stringify({ organizationId: orgB }),
        }
      );
      expect(forbiddenPick.status).toBe(403);

      // 4. Staff connects selecting Company A -> token speaks for Company A with 'member' role.
      const staffTokenOrgA = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: memberUser.cookie,
        selectOrgId: orgA,
      });

      const listCompaniesA = await callTool(staffTokenOrgA, "list_my_companies");
      expect(listCompaniesA.structuredContent?.activeOrganizationId).toBe(orgA);
      expect(
        (listCompaniesA.structuredContent?.companies as unknown[]).length
      ).toBe(2);

      // Member CANNOT call admin-only tools -> clear 403 error.
      const memberUpdate = await callTool(staffTokenOrgA, "update_company_settings", {
        currency: "EUR",
      });
      expect(memberUpdate.isError).toBe(true);
      expect(memberUpdate.content[0]?.text).toContain("Forbidden (403)");

      // Same user reconnects choosing their personal company -> token speaks for personal org.
      const staffTokenPersonal = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: memberUser.cookie,
        selectOrgId: orgStaffPersonal,
      });
      const listCompaniesPersonal = await callTool(
        staffTokenPersonal,
        "list_my_companies"
      );
      expect(
        listCompaniesPersonal.structuredContent?.activeOrganizationId
      ).toBe(orgStaffPersonal);

      // 5. Demoted admin & removed member lose access on the VERY NEXT call even with live JWT.
      const staffPromote = await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = \'admin\' WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind(orgA, memberUser.userId)
        .run();
      expect(staffPromote.success).toBe(true);
      // Now demote back to member; existing token immediately gets refused on admin tool!
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind(orgA, memberUser.userId)
        .run();
      const demotedCall = await callTool(staffTokenOrgA, "invite_member", {
        email: "another@stockroom.test",
        role: "member",
      });
      expect(demotedCall.isError).toBe(true);
      expect(demotedCall.content[0]?.text).toContain("Forbidden (403)");

      // Admin A removes staff member; staff's existing live token gets HTTP 403 on next /mcp request!
      const removed = await callTool(tokenA, "remove_member", {
        email: "staff-invite@stockroom.test",
      });
      expect(removed.isError).toBeUndefined();

      const afterRemoval = await postMcp(staffTokenOrgA, "tools/call", {
        name: "list_orders",
        arguments: { limit: 2 },
      });
      expect(afterRemoval.status).toBe(403);
    }
  );
});
