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
import { TASK_STATUS_HTML } from "../src/generated/widgets";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  REPORT_CONFIRMATION_EVENT_TYPE,
  runSalesReportLifecycle,
  type ReportApprovalPayload,
  type ReportConfirmationPayload,
  type WorkflowStepRunner,
} from "../src/report-workflow";
import { TASKS_EXTENSION_ID, updateOwnedTaskInput } from "../src/tasks";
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
        client_name: "Vitest Step 14 Tasks Client",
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

describe("step-14 MCP Tasks extension (sales report task, input_required, cancel, isolation)", () => {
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

  it("bundles the TaskStatus React widget cleanly without host-specific globals", () => {
    expect(TASK_STATUS_HTML).toContain("<div id=\"root\"></div>");
    expect(TASK_STATUS_HTML).toContain("StockroomTaskStatus");
    expect(TASK_STATUS_HTML).not.toContain("window.openai");
  });

  it.skipIf(!hasRealNeon)(
    "advertises Tasks extension, isolates tasks across companies identically to missing IDs, terminates Workflows on cancel, supports input_required + tasks/update, and cancels if starter is removed while waiting",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Tasks Admin A",
        "tasks-admin-a-14@stockroom.test",
        "Password123!"
      );
      const memberA = await signUpUser(
        "Tasks Member A",
        "tasks-member-a-14@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Tasks Admin B",
        "tasks-admin-b-14@stockroom.test",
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

      // Verify initialize advertises io.modelcontextprotocol/tasks
      const initRpc = await callMcpRpc(tokenAdminA, "initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      });
      expect(initRpc.error).toBeUndefined();
      const initCaps = initRpc.result?.capabilities as Record<string, unknown>;
      const initExt = initCaps?.extensions as Record<string, unknown>;
      expect(initExt?.[TASKS_EXTENSION_ID]).toBeDefined();

      // Add memberA to orgA
      const inviteRes = await callTool(tokenAdminA, "invite_member", {
        email: "tasks-member-a-14@stockroom.test",
        role: "member",
      });
      const invitationId = (
        inviteRes.structuredContent as { invitationId: string }
      ).invitationId;
      await env.AUTH_DB.prepare(
        'UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?'
      )
        .bind(memberA.userId)
        .run();
      await exports.default.fetch("http://localhost/api/mcp/accept-invite", {
        method: "POST",
        headers: {
          Host: "localhost",
          Origin: "http://localhost",
          "Content-Type": "application/json",
          Cookie: memberA.cookie,
        },
        body: JSON.stringify({ invitationId }),
      });
      const selectRes = await exports.default.fetch(
        "http://localhost/api/mcp/select-company",
        {
          method: "POST",
          headers: {
            Host: "localhost",
            Origin: "http://localhost",
            "Content-Type": "application/json",
            Cookie: memberA.cookie,
          },
          body: JSON.stringify({ organizationId: orgA }),
        }
      );
      expect(selectRes.status, await selectRes.clone().text()).toBe(200);
      const tokenMemberA = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: memberA.cookie,
      });

      // Track Workflow runtime calls cleanly
      const createdParams: Array<{ id: string; params: Record<string, unknown> }> = [];
      const terminatedIds: string[] = [];
      const sentEvents: Array<{ id: string; type: string; payload: unknown }> = [];

      const spyCreate = vi
        .spyOn(env.SALES_REPORT_WORKFLOW, "create")
        .mockImplementation(async (opts?: { id?: string; params?: unknown }) => {
          const id = opts?.id ?? crypto.randomUUID();
          createdParams.push({ id, params: (opts?.params ?? {}) as Record<string, unknown> });
          return {
            id,
            status: async () => ({ status: "running" }),
            pause: async () => {},
            resume: async () => {},
            terminate: async () => {
              terminatedIds.push(id);
            },
            restart: async () => {},
            sendEvent: async () => {},
            subscribe: async () => ({
              next: async () => ({ done: true, value: undefined }),
              [Symbol.dispose]: () => {},
            }),
          } as unknown as WorkflowInstance;
        });

      const spyGet = vi
        .spyOn(env.SALES_REPORT_WORKFLOW, "get")
        .mockImplementation(async (id: string) => {
          return {
            id,
            status: async () => ({ status: "waiting" }),
            pause: async () => {},
            resume: async () => {},
            terminate: async () => {
              terminatedIds.push(id);
            },
            restart: async () => {},
            sendEvent: async (evt: { type: string; payload: unknown }) => {
              sentEvents.push({ id, type: evt.type, payload: evt.payload });
            },
            subscribe: async () => ({
              next: async () => ({ done: true, value: undefined }),
              [Symbol.dispose]: () => {},
            }),
          } as unknown as WorkflowInstance;
        });

      // 1. Multi-year generate_sales_report -> enters input_required -> confirm via tasks/update -> approve_report -> tasks/result
      const genMulti = await callTool(tokenAdminA, "generate_sales_report", {
        startDate: "2024-01-01",
        endDate: "2026-12-31",
      });
      expect(genMulti.isError).toBeUndefined();
      const taskIdMulti = (genMulti.structuredContent as { taskId: string }).taskId;
      expect(
        (genMulti.structuredContent as { requiresConfirmation: boolean })
          .requiresConfirmation
      ).toBe(true);

      let confirmedSeen = false;
      const multiStepRunner: WorkflowStepRunner = {
        async do(_name, fn) {
          return fn();
        },
        async sleep() {},
        async waitForEvent(_name, options) {
          if (options.type === REPORT_CONFIRMATION_EVENT_TYPE) {
            // While paused at waitForEvent, assert DB state is input_required & test cross-company + tasks/update!
            const getOwned = await callMcpRpc(tokenAdminA, "tasks/get", {
              taskId: taskIdMulti,
            });
            expect(getOwned.error).toBeUndefined();
            expect(getOwned.result).toMatchObject({
              taskId: taskIdMulti,
              status: "input_required",
            });

            // Wrong company gets IDENTICAL error as missing task ID on tasks/get & tasks/cancel
            const bogusId = "rpt_missing99";
            const [crossGet, bogusGet, crossCancel, bogusCancel] =
              await Promise.all([
                callMcpRpc(tokenAdminB, "tasks/get", { taskId: taskIdMulti }),
                callMcpRpc(tokenAdminB, "tasks/get", { taskId: bogusId }),
                callMcpRpc(tokenAdminB, "tasks/cancel", { taskId: taskIdMulti }),
                callMcpRpc(tokenAdminB, "tasks/cancel", { taskId: bogusId }),
              ]);

            expect(crossGet.error?.code).toBe(-32602);
            expect(crossGet.error?.message).toBe(
              bogusGet.error?.message.replace(bogusId, taskIdMulti)
            );
            expect(crossCancel.error?.code).toBe(-32602);
            expect(crossCancel.error?.message).toBe(
              bogusCancel.error?.message.replace(bogusId, taskIdMulti)
            );

            // Non-starter memberA in same org cannot confirm starter adminA's task
            const memberUpdate = await callMcpRpc(tokenMemberA, "tasks/update", {
              taskId: taskIdMulti,
              confirmed: true,
            });
            expect(memberUpdate.error?.code).toBe(-32001);

            // Starter adminA confirms via tasks/update -> sends report-confirmation event
            const ownerUpdate = await callMcpRpc(tokenAdminA, "tasks/update", {
              taskId: taskIdMulti,
              confirmed: true,
              note: "Confirmed 3-year audit run.",
            });
            expect(ownerUpdate.error).toBeUndefined();
            expect(ownerUpdate.result).toMatchObject({
              taskId: taskIdMulti,
              status: "working",
            });
            confirmedSeen = sentEvents.some(
              (e) =>
                e.id === taskIdMulti && e.type === REPORT_CONFIRMATION_EVENT_TYPE
            );

            return {
              payload: {
                confirmed: true,
                confirmerUserId: adminA.userId,
              } satisfies ReportConfirmationPayload,
            };
          }

          expect(options.type).toBe(REPORT_APPROVAL_EVENT_TYPE);
          return {
            payload: {
              approved: true,
              approverUserId: adminA.userId,
            } satisfies ReportApprovalPayload,
          };
        },
      };

      const multiOutcome = await runSalesReportLifecycle(
        {
          runId: taskIdMulti,
          reportYear: 2026,
          startDate: "2024-01-01",
          endDate: "2026-12-31",
          envelope: {
            orgId: orgA,
            userId: adminA.userId,
            requestId: crypto.randomUUID(),
          },
        },
        multiStepRunner,
        env
      );
      expect(multiOutcome.status, multiOutcome.reason).toBe("published");
      expect(confirmedSeen).toBe(true);

      const taskResultRpc = await callMcpRpc(tokenAdminA, "tasks/result", {
        taskId: taskIdMulti,
      });
      expect(taskResultRpc.error).toBeUndefined();
      expect(taskResultRpc.result).toMatchObject({
        isError: false,
        structuredContent: {
          taskId: taskIdMulti,
          taskStatus: "completed",
          dbStatus: "published",
        },
      });

      // 2. Cancelling a task via tasks/cancel calls Workflow.terminate() and transitions to cancelled
      const genToCancel = await callTool(tokenAdminA, "generate_sales_report", {
        reportYear: 2026,
      });
      const cancelTaskId = (
        genToCancel.structuredContent as { taskId: string }
      ).taskId;

      const listRpc = await callMcpRpc(tokenAdminA, "tasks/list", { limit: 10 });
      expect(listRpc.error).toBeUndefined();
      const listedIds = (
        (listRpc.result?.tasks as Array<{ taskId: string }>) ?? []
      ).map((t) => t.taskId);
      expect(listedIds).toContain(cancelTaskId);
      expect(listedIds).toContain(taskIdMulti);

      const listB = await callMcpRpc(tokenAdminB, "tasks/list", { limit: 10 });
      const listedBIds = (
        (listB.result?.tasks as Array<{ taskId: string }>) ?? []
      ).map((t) => t.taskId);
      expect(listedBIds).not.toContain(cancelTaskId);

      const cancelRpc = await callMcpRpc(tokenAdminA, "tasks/cancel", {
        taskId: cancelTaskId,
      });
      expect(cancelRpc.error).toBeUndefined();
      expect(cancelRpc.result).toMatchObject({
        taskId: cancelTaskId,
        status: "cancelled",
      });
      expect(terminatedIds).toContain(cancelTaskId);

      // 3. Removing user while waiting in input_required cancels the task instead of continuing!
      const genMember = await callTool(tokenMemberA, "generate_sales_report", {
        startDate: "2024-01-01",
        endDate: "2026-12-31",
      });
      const memberTaskId = (genMember.structuredContent as { taskId: string }).taskId;
      const memberCtxBeforeRemoval = (await resolveTenantContext(
        env.AUTH_DB,
        memberA.userId,
        orgA
      ))!;
      expect(memberCtxBeforeRemoval).toBeTruthy();

      const removalRunner: WorkflowStepRunner = {
        async do(_name, fn) {
          return fn();
        },
        async sleep() {},
        async waitForEvent(_name, options) {
          expect(options.type).toBe(REPORT_CONFIRMATION_EVENT_TYPE);
          // Remove memberA from D1 WHILE task sits in input_required!
          await env.AUTH_DB.prepare(
            'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?'
          )
            .bind(orgA, memberA.userId)
            .run();

          return {
            payload: {
              confirmed: true,
              confirmerUserId: memberA.userId,
            } satisfies ReportConfirmationPayload,
          };
        },
      };

      const removedOutcome = await runSalesReportLifecycle(
        {
          runId: memberTaskId,
          reportYear: 2026,
          startDate: "2024-01-01",
          endDate: "2026-12-31",
          envelope: {
            orgId: orgA,
            userId: memberA.userId,
            requestId: crypto.randomUUID(),
          },
        },
        removalRunner,
        env
      );
      expect(removedOutcome.status).toBe("cancelled");
      expect(removedOutcome.reason).toContain("no longer an active member");

      // Also test tasks/update handler directly with stale cached context after removal -> marks cancelled + terminates
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "userId" = ? WHERE "userId" = ?'
      )
        .bind(adminA.userId, adminA.userId)
        .run();

      const genSecondMember = await callTool(
        tokenAdminA,
        "generate_sales_report",
        { startDate: "2024-01-01", endDate: "2026-12-31" }
      );
      const secondTaskId = (
        genSecondMember.structuredContent as { taskId: string }
      ).taskId;

      // Move task to input_required via lifecycle step 1 + 2, then test updateOwnedTaskInput after member delete
      const fakeStarterId = adminA.userId;
      await env.AUTH_DB.prepare(
        'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind(orgA, fakeStarterId)
        .run();

      const staleRunner: WorkflowStepRunner = {
        async do(name, fn) {
          if (name === "verify-starter-and-init-report") {
            return {
              authorized: true,
              tier: "shared",
              dbBinding: "HYPERDRIVE",
            } as never;
          }
          return fn();
        },
        async sleep() {},
        async waitForEvent() {
          throw new Error("stop_before_resume");
        },
      };

      await runSalesReportLifecycle(
        {
          runId: secondTaskId,
          reportYear: 2026,
          startDate: "2024-01-01",
          endDate: "2026-12-31",
          envelope: {
            orgId: orgA,
            userId: fakeStarterId,
            requestId: crypto.randomUUID(),
          },
        },
        staleRunner,
        env
      ).catch(() => {});

      // Restore input_required status to verify updateOwnedTaskInput detects removed user & cancels
      const { forTenant } = await import("../src/db");
      const { UPDATE_SALES_REPORT_STEP_SQL } = await import("../src/queries");
      await forTenant(
        env,
        { orgId: orgA, tier: "shared", dbBinding: "HYPERDRIVE" },
        async (dbClient) => {
          await dbClient.query(
            `UPDATE sales_reports SET status = 'input_required', current_step = 'awaiting_range_confirmation', progress_pct = 40 WHERE org_id = $1 AND run_id = $2`,
            [orgA, secondTaskId]
          );
          // Re-verify UPDATE_SALES_REPORT_STEP_SQL constant exists
          expect(UPDATE_SALES_REPORT_STEP_SQL).toContain("UPDATE sales_reports");
        }
      );

      const updateRemovedOutcome = await updateOwnedTaskInput(
        env,
        {
          orgId: orgA,
          userId: fakeStarterId,
          role: "admin",
          tier: "shared",
          dbBinding: "HYPERDRIVE",
          requestId: crypto.randomUUID(),
        },
        { taskId: secondTaskId, confirmed: true }
      );
      expect(updateRemovedOutcome.ok).toBe(true);
      if (updateRemovedOutcome.ok) {
        expect(updateRemovedOutcome.task.status).toBe("cancelled");
        expect(updateRemovedOutcome.cancelledDueToRemovedMember).toBe(true);
      }
      expect(terminatedIds).toContain(secondTaskId);

      spyCreate.mockRestore();
      spyGet.mockRestore();
    }
  );
});
