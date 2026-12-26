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
import {
  REPORT_APPROVAL_EVENT_TYPE,
  runSalesReportLifecycle,
  type ReportApprovalPayload,
  type WorkflowStepRunner,
} from "../src/report-workflow";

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
        client_name: "Vitest Step 13 Client",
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

describe("step-13 Cloudflare Workflows (durable annual sales report + approval gate)", () => {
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

  it.skipIf(!hasRealNeon)(
    "runs durable report steps idempotently, pauses for admin approval, enforces cross-company isolation, and refuses publishing if approver is demoted before publish",
    { timeout: 120000 },
    async () => {
      const client = await registerDcrClient();
      const adminA = await signUpUser(
        "Workflow Admin A",
        "wf-admin-a-13@stockroom.test",
        "Password123!"
      );
      const memberA = await signUpUser(
        "Workflow Member A",
        "wf-member-a-13@stockroom.test",
        "Password123!"
      );
      const adminB = await signUpUser(
        "Workflow Admin B",
        "wf-admin-b-13@stockroom.test",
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

      // Add memberA as non-admin "member" in orgA
      const inviteRes = await callTool(tokenAdminA, "invite_member", {
        email: "wf-member-a-13@stockroom.test",
        role: "member",
      });
      const invitationId = (
        inviteRes.structuredContent as { invitationId: string }
      ).invitationId;
      await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?')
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
      await exports.default.fetch("http://localhost/api/mcp/select-company", {
        method: "POST",
        headers: {
          Host: "localhost",
          Origin: "http://localhost",
          "Content-Type": "application/json",
          Cookie: memberA.cookie,
        },
        body: JSON.stringify({ organizationId: orgA }),
      });
      const tokenMemberA = await mintOAuthAccessToken({
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        cookie: memberA.cookie,
      });

      // Spy on Cloudflare Workflow binding create() & get()
      const createdRuns: Array<{ id: string; params: Record<string, unknown> }> = [];
      const sentEvents: Array<{ type: string; payload: unknown }> = [];

      const spyCreate = vi
        .spyOn(env.SALES_REPORT_WORKFLOW, "create")
        .mockImplementation(async (opts) => {
          const id = opts?.id ?? `rpt_${crypto.randomUUID().slice(0, 8)}`;
          createdRuns.push({
            id,
            params: (opts?.params ?? {}) as Record<string, unknown>,
          });
          return {
            id,
            status: async () => ({ status: "running" }),
            pause: async () => {},
            resume: async () => {},
            terminate: async () => {},
            restart: async () => {},
            sendEvent: async () => {},
            subscribe: async () => ({ next: async () => ({ done: true, value: undefined }), [Symbol.dispose]: () => {} }),
          } as unknown as WorkflowInstance;
        });

      const spyGet = vi
        .spyOn(env.SALES_REPORT_WORKFLOW, "get")
        .mockImplementation(async (id) => {
          return {
            id,
            status: async () => ({ status: "waiting" }),
            pause: async () => {},
            resume: async () => {},
            terminate: async () => {},
            restart: async () => {},
            sendEvent: async (evt: { type: string; payload: unknown }) => {
              sentEvents.push(evt);
            },
            subscribe: async () => ({ next: async () => ({ done: true, value: undefined }), [Symbol.dispose]: () => {} }),
          } as unknown as WorkflowInstance;
        });

      // 1. Start workflow via MCP tool (seed demo orders live in 2026)
      const started = await callTool(tokenAdminA, "start_sales_report", {
        reportYear: 2026,
      });
      spyCreate.mockRestore();
      expect(started.isError).toBeUndefined();
      const runId1 = (started.structuredContent as { runId: string }).runId;
      expect(createdRuns).toHaveLength(1);

      // Simulate replay-cached steps + step.sleep + step.waitForEvent -> approval -> publish
      const stepCache = new Map<string, unknown>();
      const makeRunner = (
        approvalPromise: Promise<ReportApprovalPayload>
      ): WorkflowStepRunner => ({
        async do(name, fn) {
          if (stepCache.has(name)) {
            return stepCache.get(name) as never;
          }
          const result = await fn();
          stepCache.set(name, result);
          return result;
        },
        async sleep() {},
        async waitForEvent(_name, options) {
          expect(options.type).toBe(REPORT_APPROVAL_EVENT_TYPE);
          return { payload: await approvalPromise };
        },
      });

      const outcome1 = await runSalesReportLifecycle(
        {
          runId: runId1,
          reportYear: 2026,
          envelope: {
            orgId: orgA,
            userId: adminA.userId,
            requestId: crypto.randomUUID(),
          },
        },
        makeRunner(
          Promise.resolve({
            approved: true,
            approverUserId: adminA.userId,
          })
        ),
        env
      );
      expect(outcome1.status).toBe("published");
      expect(outcome1.summary?.totalOrders).toBeGreaterThan(0);

      // 2. Non-admin member cannot call approve_report; cross-company adminB cannot read or approve runId1
      const statusA = await callTool(tokenAdminA, "get_report_status", {
        runId: runId1,
      });
      expect(statusA.isError).toBeUndefined();
      expect(statusA.structuredContent).toMatchObject({
        organizationId: orgA,
        runId: runId1,
        status: "published",
        currentStep: "completed",
        approvedByUserId: adminA.userId,
      });

      const memberApprove = await callTool(tokenMemberA, "approve_report", {
        runId: runId1,
        approved: true,
      });
      expect(memberApprove.isError).toBe(true);
      expect(memberApprove.content[0]?.text).toContain("Forbidden (403)");

      const crossStatus = await callTool(tokenAdminB, "get_report_status", {
        runId: runId1,
      });
      expect(crossStatus.isError).toBe(true);

      const crossApprove = await callTool(tokenAdminB, "approve_report", {
        runId: runId1,
        approved: true,
      });
      expect(crossApprove.isError).toBe(true);

      // 3. approve_report succeeds and sends event to Workflow instance when awaiting_approval
      const started2 = await callTool(tokenAdminA, "start_sales_report", {
        reportYear: 2026,
      });
      const runId2 = (started2.structuredContent as { runId: string }).runId;
      const approvedSend = await callTool(tokenAdminA, "approve_report", {
        runId: runId2,
        approved: true,
      });
      spyGet.mockRestore();
      expect(approvedSend.isError).toBeUndefined();
      expect(sentEvents.some((e) => e.type === REPORT_APPROVAL_EVENT_TYPE)).toBe(true);

      // 4. Authority at run time: promote memberA to admin, approve, then DEMOTE back to member before publish!
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?'
      )
        .bind("admin", orgA, memberA.userId)
        .run();

      const started3 = await callTool(tokenMemberA, "start_sales_report", {
        reportYear: 2026,
      });
      const runId3 = (started3.structuredContent as { runId: string }).runId;

      const stepRunnerDemote: WorkflowStepRunner = {
        async do(_name, fn) {
          return fn();
        },
        async sleep() {},
        async waitForEvent() {
          // Demote approver from admin -> member WHILE Workflow waited for publish!
          await env.AUTH_DB.prepare(
            'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?'
          )
            .bind("member", orgA, memberA.userId)
            .run();
          return {
            payload: {
              approved: true,
              approverUserId: memberA.userId,
            },
          };
        },
      };

      const outcome3 = await runSalesReportLifecycle(
        {
          runId: runId3,
          reportYear: 2026,
          envelope: {
            orgId: orgA,
            userId: memberA.userId,
            requestId: crypto.randomUUID(),
          },
        },
        stepRunnerDemote,
        env
      );
      expect(outcome3.status).toBe("refused");
      expect(outcome3.reason).toContain("no longer an admin");

      const status3 = await callTool(tokenAdminA, "get_report_status", {
        runId: runId3,
      });
      expect(status3.structuredContent).toMatchObject({
        runId: runId3,
        status: "refused",
      });
    }
  );
});
