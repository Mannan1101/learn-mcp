import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../src/auth";
import {
  EVENTS_EXTENSION_ID,
  processDomainEventMessage,
  validateWebhookUrl,
  type OutboxQueueMessage,
} from "../src/events";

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
        client_name: "Vitest Step 15 Events Client",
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

async function callMcpRpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<JsonRpcResult> {
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Method": method,
  };
  if (method !== "initialize") {
    headers["MCP-Protocol-Version"] = MODERN_PROTOCOL_VERSION;
  }
  if (method === "tools/call" && typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const rawText = await response.text();
  if (rawText.trimStart().startsWith("event:") || rawText.includes("\ndata:")) {
    const dataLine = rawText
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    expect(dataLine, rawText).toBeTruthy();
    return JSON.parse(dataLine!) as JsonRpcResult;
  }
  return JSON.parse(rawText) as JsonRpcResult;
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolCallResultPayload> {
  const rpc = await callMcpRpc(token, "tools/call", {
    name,
    arguments: args,
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
      [CLIENT_INFO_META_KEY]: { name: "vitest", version: "1.0.0" },
      [CLIENT_CAPABILITIES_META_KEY]: {},
    },
  });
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

describe("step-15 MCP Events extension (outbox, queues, DO subscriptions, isolation, deduplication)", () => {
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

  it("blocks insecure HTTP, localhost, internal, and private IP webhook URLs", () => {
    expect(validateWebhookUrl("https://hooks.example.com/stockroom").ok).toBe(
      true
    );
    expect(validateWebhookUrl("http://hooks.example.com/stockroom").ok).toBe(
      false
    );
    expect(validateWebhookUrl("https://localhost/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://127.0.0.1/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://10.0.0.5/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://192.168.1.1/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://169.254.169.254/latest").ok).toBe(false);
    expect(validateWebhookUrl("https://[::1]/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://service.internal/hook").ok).toBe(false);
  });

  it.skipIf(!hasRealNeon)(
    "writes order.created and once-per-month sales.threshold_reached atomically via transactional outbox, delivers via queue with duplicate suppression, isolates companies, guards webhooks, and triggers report tasks",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Events Admin A",
        "events-admin-a-15@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Events Admin B",
        "events-admin-b-15@stockroom.test",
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

      const tokenAdminA = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: adminA.cookie,
      });
      const tokenAdminB = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: adminB.cookie,
      });

      // 1. initialize advertises io.modelcontextprotocol/events
      const initRpc = await callMcpRpc(tokenAdminA, "initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      });
      const initCaps = initRpc.result?.capabilities as Record<string, unknown>;
      const initExt = initCaps?.extensions as Record<string, unknown>;
      expect(initExt?.[EVENTS_EXTENSION_ID]).toBeDefined();

      // 2. Both companies subscribe (adminA with webhook + poll; adminB with poll only)
      const badWebhookSub = await callMcpRpc(tokenAdminA, "events/subscribe", {
        eventTypes: ["order.created", "sales.threshold_reached"],
        modes: ["webhook"],
        webhookUrl: "https://127.0.0.1/private-callback",
      });
      expect(badWebhookSub.error?.code).toBe(-32602);

      const subA = await callMcpRpc(tokenAdminA, "events/subscribe", {
        eventTypes: ["order.created", "sales.threshold_reached"],
        modes: ["poll", "webhook"],
        webhookUrl: "https://webhooks.partner.test/stockroom-events",
      });
      expect(subA.error).toBeUndefined();

      const subB = await callMcpRpc(tokenAdminB, "events/subscribe", {
        eventTypes: ["order.created", "sales.threshold_reached"],
        modes: ["poll"],
      });
      expect(subB.error).toBeUndefined();

      // Seed orders + set a small threshold for company A so threshold fires cleanly
      const thresholdCfg = await callTool(tokenAdminA, "configure_sales_threshold", {
        threshold: 50,
      });
      expect(thresholdCfg.isError).toBeUndefined();

      // Spy on DOMAIN_EVENTS_QUEUE.send so we inspect queued outbox messages deterministically
      const queuedEvents: OutboxQueueMessage[] = [];
      const spyQueueSend = vi
        .spyOn(env.DOMAIN_EVENTS_QUEUE, "send")
        .mockImplementation(async (body: unknown) => {
          queuedEvents.push(body as OutboxQueueMessage);
          return undefined as unknown as Awaited<
            ReturnType<Queue["send"]>
          >;
        });

      const optsRes = await callTool(tokenAdminA, "open_order_form", {});
      expect(optsRes.isError).toBeUndefined();
      const optsData = optsRes.structuredContent as {
        customers: Array<{ customerId: string }>;
        products: Array<{ productId: string }>;
      };
      const metaRes = {
        customerId: optsData.customers[0]!.customerId,
        productId: optsData.products[0]!.productId,
      };

      // Rolled-back invalid order must write ZERO outbox rows and enqueue ZERO events!
      const failedOrder = await callTool(tokenAdminA, "create_order", {
        customerId: "cust_nonexistent_999",
        orderDate: "2026-11-15",
        status: "fulfilled",
        items: [{ productId: metaRes.productId, quantity: 1 }],
      });
      expect(failedOrder.isError).toBe(true);
      expect(queuedEvents).toHaveLength(0);

      // First valid order -> emits order.created AND sales.threshold_reached (once!)
      const created1 = await callTool(tokenAdminA, "create_order", {
        customerId: metaRes.customerId,
        orderDate: "2026-11-15",
        status: "fulfilled",
        items: [{ productId: metaRes.productId, quantity: 5 }],
      });
      expect(created1.isError).toBeUndefined();
      const orderId1 = (created1.structuredContent as { orderId: string }).orderId;
      expect(queuedEvents.map((e) => e.eventType)).toEqual([
        "order.created",
        "sales.threshold_reached",
      ]);
      // Payload shape check: small actionable order payload without phone/email/payment notes
      const ordEvt = queuedEvents.find((e) => e.eventType === "order.created")!;
      expect(ordEvt.payload.orderId).toBe(orderId1);
      expect(ordEvt.payload.customerName).toBeTruthy();
      expect(ordEvt.payload.orderTotal).toBeGreaterThan(0);
      expect((ordEvt.payload as Record<string, unknown>).customerEmail).toBeUndefined();

      // Second order in same month -> emits order.created ONLY, NOT a second sales.threshold_reached!
      const beforeSecond = queuedEvents.length;
      const created2 = await callTool(tokenAdminA, "create_order", {
        customerId: metaRes.customerId,
        orderDate: "2026-11-18",
        status: "fulfilled",
        items: [{ productId: metaRes.productId, quantity: 1 }],
      });
      expect(created2.isError).toBeUndefined();
      const secondBatch = queuedEvents.slice(beforeSecond);
      expect(secondBatch.map((e) => e.eventType)).toEqual(["order.created"]);

      spyQueueSend.mockRestore();

      // 3. Queue delivery to UserState DO + SSRF webhook (with redirect refused & duplicate ignored!)
      const webhookCalls: Array<{ url: string; eventId: string; redirect?: string }> = [];
      const okFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
        webhookCalls.push({
          url: String(input),
          eventId: (init?.headers as Record<string, string>)["X-MCP-Event-Id"] ?? "",
          redirect: init?.redirect,
        });
        return new Response("ok", { status: 200 });
      }) as typeof fetch;

      for (const msg of queuedEvents) {
        const delivery = await processDomainEventMessage(msg, env, okFetcher);
        expect(delivery.deliveredCount).toBe(1);
        expect(delivery.duplicateSkips).toBe(0);
      }

      expect(webhookCalls).toHaveLength(queuedEvents.length);
      expect(webhookCalls.every((c) => c.redirect === "manual")).toBe(true);

      // Re-deliver the exact same message -> DO ignores duplicate event ID!
      const duplicateDelivery = await processDomainEventMessage(
        queuedEvents[0]!,
        env,
        okFetcher
      );
      expect(duplicateDelivery.deliveredCount).toBe(0);
      expect(duplicateDelivery.duplicateSkips).toBe(1);
      expect(webhookCalls).toHaveLength(queuedEvents.length);

      // 4. Tenant isolation: Company A sees its polled + outbox events; Company B receives ZERO of them!
      const pollA = await callMcpRpc(tokenAdminA, "events/poll", {});
      expect(pollA.error).toBeUndefined();
      expect((pollA.result?.events as unknown[]).length).toBe(3);

      const pollB = await callMcpRpc(tokenAdminB, "events/poll", {});
      expect(pollB.error).toBeUndefined();
      expect((pollB.result?.events as unknown[])).toHaveLength(0);

      const listB = await callTool(tokenAdminB, "list_recent_events", { limit: 20 });
      expect((listB.structuredContent as { count: number }).count).toBe(0);

      const listA = await callTool(tokenAdminA, "list_recent_events", { limit: 20 });
      expect((listA.structuredContent as { count: number }).count).toBe(3);
      expect(
        (listA.structuredContent as { suggestedNextAction: string | null })
          .suggestedNextAction
      ).toContain("react_to_sales_event");

      // 5. Event -> Task workflow example: react_to_sales_event launches a Workflow report task!
      const spyCreate = vi
        .spyOn(env.SALES_REPORT_WORKFLOW, "create")
        .mockResolvedValue({
          id: "mock",
          status: async () => ({ status: "running" }),
          pause: async () => {},
          resume: async () => {},
          terminate: async () => {},
          restart: async () => {},
          sendEvent: async () => {},
          subscribe: async () => ({
            next: async () => ({ done: true, value: undefined }),
            [Symbol.dispose]: () => {},
          }),
        } as unknown as WorkflowInstance);

      const reaction = await callTool(tokenAdminA, "react_to_sales_event", {
        month: "2026-11",
      });
      spyCreate.mockRestore();
      expect(reaction.isError).toBeUndefined();
      expect(
        (reaction.structuredContent as { triggeredFromEventId: string | null })
          .triggeredFromEventId
      ).toContain("evt_thr_");
    }
  );
});
