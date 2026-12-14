import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../src/auth";
import {
  ORDERS_TABLE_HTML,
  ORDER_FORM_HTML,
  SALES_CHART_HTML,
} from "../src/generated/widgets";
import ordersTableSrc from "../widgets/orders-table.tsx?raw";
import salesChartSrc from "../widgets/sales-chart.tsx?raw";
import orderFormSrc from "../widgets/order-form.tsx?raw";
import useMcpAppSrc from "../widgets/useMcpApp.ts?raw";
import { TOOL_BUSINESS_QUERIES } from "../src/queries";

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
        client_name: "Vitest Step 09 Client",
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
  nameHeader?: string
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (nameHeader) headers["Mcp-Name"] = nameHeader;

  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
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
  expect(response.status).toBe(200);
  const body = (await response.json()) as JsonRpcResult;
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result ?? {};
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolCallResultPayload> {
  return (await postMcp(
    token,
    "tools/call",
    { name, arguments: args },
    name
  )) as unknown as ToolCallResultPayload;
}

const sharedConn = env.HYPERDRIVE?.connectionString ?? "";
const entConn = env.ENTERPRISE_HYPERDRIVE?.connectionString ?? "";
const hasRealNeon =
  sharedConn.startsWith("postgres") &&
  !sharedConn.includes("ep-example") &&
  entConn.startsWith("postgres") &&
  !entConn.includes("ep-example");

describe("step-09 generative UI widgets & MCP Apps metadata", () => {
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

  it("produces self-contained portable React MCP Apps HTML bundles with light/dark theme support and strict CSP", () => {
    for (const [name, sql] of Object.entries(TOOL_BUSINESS_QUERIES)) {
      expect(sql, `Query ${name} must filter on org_id`).toMatch(/\borg_id\b/i);
    }

    const bundles = [
      { label: "OrdersTable", html: ORDERS_TABLE_HTML },
      { label: "SalesChart", html: SALES_CHART_HTML },
      { label: "OrderForm", html: ORDER_FORM_HTML },
    ];

    for (const bundle of bundles) {
      expect(bundle.html).toContain("<!doctype html>");
      expect(bundle.html).toContain('<div id="root"></div>');
      expect(bundle.html).toContain("<style>");
      expect(bundle.html).toContain(":root.dark");
      expect(bundle.html).toContain("<script>");
      // Self-contained bundle without external script/style links or ChatGPT-only APIs
      expect(bundle.html).not.toMatch(/<script[^>]+src=["']https?:/i);
      expect(bundle.html).not.toMatch(/<link[^>]+href=["']https?:/i);
      expect(bundle.html).not.toContain("window.openai");
    }

    for (const src of [ordersTableSrc, salesChartSrc, orderFormSrc, useMcpAppSrc]) {
      expect(src).not.toContain("dangerouslySetInnerHTML");
      expect(src).not.toContain("window.openai");
    }
  });

  it("exposes UI tool metadata and ui:// HTML resources via MCP protocol", async () => {
    const client = await registerDcrClient();
    const user = await signUpUser(
      "UI Tester",
      "ui-proto@stockroom.test",
      "Password123!"
    );
    const token = await mintOAuthAccessToken({
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      cookie: user.cookie,
    });

    const toolsResult = await postMcp(token, "tools/list");
    const tools = toolsResult.tools as Array<{
      name: string;
      _meta?: Record<string, unknown>;
    }>;

    const findTool = (name: string) => tools.find((t) => t.name === name);
    expect(findTool("list_orders")?._meta).toMatchObject({
      ui: { resourceUri: "ui://stockroom/orders-table.html" },
      "ui/resourceUri": "ui://stockroom/orders-table.html",
    });
    expect(findTool("get_sales_summary")?._meta).toMatchObject({
      ui: { resourceUri: "ui://stockroom/sales-chart.html" },
      "ui/resourceUri": "ui://stockroom/sales-chart.html",
    });
    expect(findTool("open_order_form")?._meta).toMatchObject({
      ui: { resourceUri: "ui://stockroom/order-form.html" },
      "ui/resourceUri": "ui://stockroom/order-form.html",
    });
    expect(findTool("create_order")?._meta).toMatchObject({
      ui: { resourceUri: "ui://stockroom/order-form.html" },
      "ui/resourceUri": "ui://stockroom/order-form.html",
    });

    const resList = await postMcp(token, "resources/list");
    const resources = resList.resources as Array<{
      uri: string;
      mimeType?: string;
    }>;
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/orders-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");

    for (const uri of [
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
    ]) {
      const readRes = await postMcp(token, "resources/read", { uri }, uri);
      const contents = readRes.contents as Array<{
        uri: string;
        mimeType?: string;
        text?: string;
      }>;
      expect(contents[0]?.uri).toBe(uri);
      expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(contents[0]?.text).toContain("<!doctype html>");
    }
  });

  it.skipIf(!hasRealNeon)(
    "supports interactive order table, sales chart summary, two-way order creation, and cross-tenant isolation",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Standard Widget Co",
        "std-step09@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Enterprise Widget Co",
        "ent-step09@stockroom.test",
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

      const listRes = await callTool(tokenA, "list_orders", { limit: 5 });
      expect(listRes.isError).toBeUndefined();
      expect(listRes.content[0]?.text).toContain("Showing");
      const listData = listRes.structuredContent as {
        organizationId: string;
        orders: Array<{ orderId: string }>;
      };
      expect(listData.organizationId).toBe(orgA);
      expect(listData.orders.length).toBeGreaterThan(0);

      const summaryRes = await callTool(tokenA, "get_sales_summary", {
        groupBy: "product",
        status: "fulfilled",
      });
      expect(summaryRes.isError).toBeUndefined();
      expect(summaryRes.content[0]?.text).toContain("Summary by product");
      const summaryData = summaryRes.structuredContent as {
        totals: { revenue: number };
        groups: unknown[];
      };
      expect(summaryData.totals.revenue).toBeGreaterThan(0);
      expect(summaryData.groups.length).toBeGreaterThan(0);

      const formInitA = await callTool(tokenA, "open_order_form", {});
      expect(formInitA.isError).toBeUndefined();
      const formDataA = formInitA.structuredContent as {
        organizationId: string;
        customers: Array<{ customerId: string }>;
        products: Array<{ productId: string }>;
      };
      expect(formDataA.organizationId).toBe(orgA);
      expect(formDataA.customers.length).toBeGreaterThan(0);
      expect(formDataA.products.length).toBeGreaterThan(0);

      const createdRes = await callTool(tokenA, "create_order", {
        customerId: formDataA.customers[0]!.customerId,
        status: "pending",
        items: [{ productId: formDataA.products[0]!.productId, quantity: 3 }],
      });
      expect(createdRes.isError).toBeUndefined();
      const createdOrder = createdRes.structuredContent as { orderId: string };
      expect(createdOrder.orderId).toMatch(/^ord_/);

      // Company B cannot inspect Company A's newly created order
      const crossInspect = await callTool(tokenB, "get_order", {
        orderId: createdOrder.orderId,
      });
      expect(crossInspect.isError).toBe(true);

      // Seed B and ensure B has its own organization context
      const formInitB = await callTool(tokenB, "open_order_form", {});
      const formDataB = formInitB.structuredContent as { organizationId: string };
      expect(formDataB.organizationId).toBe(orgB);
    }
  );
});
