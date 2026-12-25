import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import tenantsMigrationSql from "../migrations/0002_tenants.sql?raw";
import { setCompanyTenantTier } from "../src/auth";
import { forTenant } from "../src/db";
import {
  ORDER_IMPORT_DLQ_NAME,
  ORDER_IMPORT_QUEUE_NAME,
  chunkOrderRows,
  parseOrderCsv,
  processOrderImportBatch,
  type OrderImportMessage,
} from "../src/queues";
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
        client_name: "Vitest Step 12 Client",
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

function makeFakeMessage(
  body: OrderImportMessage,
  attempts = 1
): Message<OrderImportMessage> & { acked: boolean; retried: boolean } {
  const msg = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry() {
      msg.retried = true;
    },
  };
  return msg;
}

const emptyQueueResp = {
  metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
};

function makeBatch(
  queue: string,
  messages: Array<Message<OrderImportMessage>>
): MessageBatch<OrderImportMessage> {
  return {
    queue,
    messages,
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    ackAll() {},
    retryAll() {},
  };
}

const sharedConn = env.HYPERDRIVE?.connectionString ?? "";
const entConn = env.ENTERPRISE_HYPERDRIVE?.connectionString ?? "";
const hasRealNeon =
  sharedConn.startsWith("postgres") &&
  !sharedConn.includes("ep-example") &&
  entConn.startsWith("postgres") &&
  !entConn.includes("ep-example");

describe("step-12 Cloudflare Queues bulk order imports", () => {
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

  it("validates CSV headers and row limits and splits rows into 50-row batches", () => {
    const badHeader = parseOrderCsv("cust,product,qty\ncust_1,SKU-1,2");
    expect("error" in badHeader && badHeader.error).toContain("Invalid CSV header");

    const lines = ["customer_id,sku,quantity,order_date,status"];
    for (let i = 1; i <= 120; i++) {
      lines.push(`cust_1,SKU-RICE5,${i % 5 + 1},2026-12-01,pending`);
    }
    const parsed = parseOrderCsv(lines.join("\n"));
    expect("rows" in parsed).toBe(true);
    if ("rows" in parsed) {
      expect(parsed.rows).toHaveLength(120);
      const chunks = chunkOrderRows(parsed.rows);
      expect(chunks.map((c) => c.length)).toEqual([50, 50, 20]);
    }
  });

  it.skipIf(!hasRealNeon)(
    "queues CSV imports, processes batches idempotently under duplicate delivery, isolates tenants & users, runs DLQ, and refuses batches when user membership is removed mid-import",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const userA = await signUpUser(
        "Import Owner A",
        "imp-a-12@stockroom.test",
        "Password123!"
      );
      const userB = await signUpUser(
        "Import Owner B",
        "imp-b-12@stockroom.test",
        "Password123!"
      );
      const removedUser = await signUpUser(
        "Import Removed User",
        "imp-removed-12@stockroom.test",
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

      const orgA = await getOrgId(userA.userId);
      const orgB = await getOrgId(userB.userId);
      await setCompanyTenantTier(
        env.AUTH_DB,
        orgB,
        "dedicated",
        "ENTERPRISE_HYPERDRIVE"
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
      const tokenRemoved = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: removedUser.cookie,
      });

      // Seed B first and grab valid customer IDs / SKUs for A
      const formA = await callTool(tokenA, "open_order_form", {});
      const dataA = formA.structuredContent as {
        customers: Array<{ customerId: string }>;
        products: Array<{ sku: string }>;
      };
      const custA = dataA.customers[0]!.customerId;
      const skuA = dataA.products[0]!.sku;

      const csv = [
        "customer_id,sku,quantity,order_date,status",
        `${custA},${skuA},2,2026-12-01,fulfilled`,
        `${custA},${skuA},4,2026-12-02,pending`,
        `cust_not_real,${skuA},1,2026-12-03,pending`,
        `${custA},${skuA},3,2026-02-31,pending`,
      ].join("\n");

      const sentPayloads: OrderImportMessage[] = [];
      const spySendBatch = vi
        .spyOn(env.ORDER_IMPORTS_QUEUE, "sendBatch")
        .mockImplementation(async (msgs) => {
          for (const m of msgs as Array<{ body: OrderImportMessage }>) {
            sentPayloads.push(m.body);
          }
          return emptyQueueResp;
        });

      const importRes = await callTool(tokenA, "bulk_import_orders", { csv });
      spySendBatch.mockRestore();

      expect(importRes.isError).toBeUndefined();
      const impStruct = importRes.structuredContent as {
        importId: string;
        status: string;
        totalRows: number;
        batchCount: number;
      };
      expect(impStruct.status).toBe("queued");
      expect(impStruct.totalRows).toBe(4);
      expect(impStruct.batchCount).toBe(1);
      expect(sentPayloads).toHaveLength(1);

      const batchMsg1 = makeFakeMessage(sentPayloads[0]!);
      await processOrderImportBatch(
        makeBatch(ORDER_IMPORT_QUEUE_NAME, [batchMsg1]),
        env
      );
      expect(batchMsg1.acked).toBe(true);

      // Deliver the EXACT same batch a second time (at-least-once simulation)
      const batchMsg2 = makeFakeMessage(sentPayloads[0]!);
      await processOrderImportBatch(
        makeBatch(ORDER_IMPORT_QUEUE_NAME, [batchMsg2]),
        env
      );
      expect(batchMsg2.acked).toBe(true);

      const statusA = await callTool(tokenA, "get_import_status", {
        importId: impStruct.importId,
      });
      expect(statusA.isError).toBeUndefined();
      const stData = statusA.structuredContent as {
        status: string;
        finished: boolean;
        rowsDone: number;
        rowsFailed: number;
        failures: Array<{ rowNumber: number; reason: string }>;
      };
      expect(stData.status).toBe("completed_with_errors");
      expect(stData.finished).toBe(true);
      expect(stData.rowsDone).toBe(2); // Idempotent: still 2, not 4!
      expect(stData.rowsFailed).toBe(2);
      expect(stData.failures.map((f) => f.rowNumber)).toEqual([3, 4]);

      // Company B cannot inspect Company A's import
      const crossStatus = await callTool(tokenB, "get_import_status", {
        importId: impStruct.importId,
      });
      expect(crossStatus.isError).toBe(true);

      // Forged queue message targeting Company B with Company A's importId writes nothing
      const forgedMsg = makeFakeMessage({
        importId: impStruct.importId,
        batchIndex: 0,
        totalBatches: 1,
        envelope: {
          orgId: orgB,
          userId: userB.userId,
          requestId: crypto.randomUUID(),
        },
        rows: [
          {
            rowNumber: 99,
            customerId: custA,
            sku: skuA,
            quantityText: "1",
            orderDate: "2026-12-09",
            status: "pending",
          },
        ],
      });
      await processOrderImportBatch(
        makeBatch(ORDER_IMPORT_QUEUE_NAME, [forgedMsg]),
        env
      );
      expect(forgedMsg.acked).toBe(true);
      const forgedCount = await forTenant(
        env,
        { orgId: orgB, tier: "dedicated", dbBinding: "ENTERPRISE_HYPERDRIVE" },
        async (client) => {
          const r = await client.query<{ cnt: number }>(
            "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1 AND import_id = $2",
            [orgB, impStruct.importId]
          );
          return r.rows[0]?.cnt ?? 0;
        }
      );
      expect(forgedCount).toBe(0);

      // Dead-letter queue handler finishes stuck imports instead of leaving them queued
      const spyDlq = vi
        .spyOn(env.ORDER_IMPORTS_QUEUE, "sendBatch")
        .mockResolvedValue(emptyQueueResp);
      const dlqImport = await callTool(tokenB, "bulk_import_orders", {
        csv: [
          "customer_id,sku,quantity,order_date,status",
          `${custA},${skuA},1,2026-12-05,pending`,
        ].join("\n"),
      });
      spyDlq.mockRestore();
      const dlqImportId = (dlqImport.structuredContent as { importId: string }).importId;
      const dlqMsg = makeFakeMessage(
        {
          importId: dlqImportId,
          batchIndex: 0,
          totalBatches: 1,
          envelope: {
            orgId: orgB,
            userId: userB.userId,
            requestId: crypto.randomUUID(),
          },
          rows: [
            {
              rowNumber: 1,
              customerId: custA,
              sku: skuA,
              quantityText: "1",
              orderDate: "2026-12-05",
              status: "pending",
            },
          ],
        },
        3
      );
      await processOrderImportBatch(
        makeBatch(ORDER_IMPORT_DLQ_NAME, [dlqMsg]),
        env
      );
      expect(dlqMsg.acked).toBe(true);
      const dlqStatus = await callTool(tokenB, "get_import_status", {
        importId: dlqImportId,
      });
      expect(
        (dlqStatus.structuredContent as { status: string; rowsFailed: number })
      ).toMatchObject({ status: "completed_with_errors", rowsFailed: 1 });

      // Authority check at run time: remove user mid-import -> consumer refuses batches
      const removedSent: OrderImportMessage[] = [];
      const spyRemoved = vi
        .spyOn(env.ORDER_IMPORTS_QUEUE, "sendBatch")
        .mockImplementation(async (msgs) => {
          for (const m of msgs as Array<{ body: OrderImportMessage }>) {
            removedSent.push(m.body);
          }
          return emptyQueueResp;
        });
      const remRes = await callTool(tokenRemoved, "bulk_import_orders", {
        csv: [
          "customer_id,sku,quantity,order_date,status",
          `${custA},${skuA},1,2026-12-06,pending`,
        ].join("\n"),
      });
      spyRemoved.mockRestore();
      const remImportId = (remRes.structuredContent as { importId: string }).importId;
      const orgRemoved = await getOrgId(removedUser.userId);

      // Remove user's membership from D1 before the queue consumer runs
      await env.AUTH_DB.prepare(
        'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind(orgRemoved, removedUser.userId)
        .run();

      const remMsg = makeFakeMessage(removedSent[0]!);
      await processOrderImportBatch(
        makeBatch(ORDER_IMPORT_QUEUE_NAME, [remMsg]),
        env
      );
      expect(remMsg.acked).toBe(true);

      // Confirm import record was marked refused and 0 orders were created
      const remCtx = await resolveTenantContext(
        env.AUTH_DB,
        userB.userId,
        orgB
      );
      expect(remCtx).not.toBeNull();
      const checkShared = await forTenant(
        env,
        { orgId: orgRemoved, tier: "shared", dbBinding: "HYPERDRIVE" },
        async (client) => {
          const imp = await client.query<{ status: string; rows_done: number }>(
            "SELECT status, rows_done FROM imports WHERE org_id = $1 AND import_id = $2",
            [orgRemoved, remImportId]
          );
          return imp.rows[0];
        }
      );
      expect(checkShared).toMatchObject({ status: "refused", rows_done: 0 });
    }
  );
});
