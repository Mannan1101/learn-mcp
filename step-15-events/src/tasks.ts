import { env as workerEnv } from "cloudflare:workers";
import { EVENTS_CAPABILITY, EVENTS_EXTENSION_ID } from "./events";
import { z } from "zod";
import { forTenant } from "./db";
import {
  GET_SALES_REPORT_STATUS_SQL,
  LIST_SALES_REPORT_TASKS_SQL,
  MARK_SALES_REPORT_TERMINAL_SQL,
  UPDATE_SALES_REPORT_STEP_SQL,
} from "./queries";
import {
  REPORT_CONFIRMATION_EVENT_TYPE,
  mapDbStatusToMcpTaskStatus,
  type McpTaskStatus,
  type ReportSummary,
} from "./report-workflow";
import { resolveTenantContext, type TenantContext } from "./tenant";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export const TASK_ERROR_CODES = {
  INVALID_PARAMS: -32602,
  FORBIDDEN: -32001,
} as const;

export interface SalesReportRow {
  org_id: string;
  run_id: string;
  created_by_user_id: string;
  report_year: number;
  start_date: string | null;
  end_date: string | null;
  status: string;
  current_step: string;
  progress_pct: number;
  status_message: string | null;
  pages_processed: number;
  total_orders: number;
  total_units: number;
  total_revenue: number;
  summary_json: ReportSummary | Record<string, unknown> | null;
  approved_by_user_id: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export interface McpTaskView {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval?: number;
  _meta?: Record<string, unknown>;
}

const TaskIdParamSchema = z
  .object({
    taskId: z.string().trim().min(4).max(80),
  })
  .strict();

const TaskListParamSchema = z
  .object({
    cursor: z.string().trim().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict()
  .optional();

const TaskUpdateParamSchema = z
  .object({
    taskId: z.string().trim().min(4).max(80),
    confirmed: z.boolean().optional(),
    action: z.enum(["accept", "decline", "cancel"]).optional(),
    content: z
      .object({
        confirm: z.boolean().optional(),
        note: z.string().trim().max(300).optional(),
      })
      .optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

export function buildTaskStatusMessage(row: SalesReportRow): string {
  if (row.failure_reason) return row.failure_reason;
  if (row.status_message) return row.status_message;
  if (row.status === "input_required") {
    return "Multi-year date range exceeds 1 year. Confirm continuation via tasks/update.";
  }
  if (row.status === "awaiting_approval") {
    return "Report aggregated (85%). Waiting for company admin approval via approve_report.";
  }
  if (row.status === "published") {
    return `Sales report published (${row.total_orders} orders, ${row.total_units} units, PKR ${row.total_revenue}).`;
  }
  return `Step ${row.current_step} (${row.progress_pct}%).`;
}

export function formatMcpTask(row: SalesReportRow): McpTaskView {
  const status = mapDbStatusToMcpTaskStatus(row.status);
  return {
    taskId: row.run_id,
    status,
    statusMessage: buildTaskStatusMessage(row),
    createdAt: toIsoTimestamp(row.created_at),
    lastUpdatedAt: toIsoTimestamp(row.updated_at),
    ttl: 86_400_000,
    pollInterval: 2_000,
    _meta: {
      "io.modelcontextprotocol/task-progress": {
        progress: row.progress_pct,
        total: 100,
        currentStep: row.current_step,
      },
      stockroom: {
        organizationId: row.org_id,
        reportYear: row.report_year,
        startDate: row.start_date ?? `${row.report_year}-01-01`,
        endDate: row.end_date ?? `${row.report_year}-12-31`,
        dbStatus: row.status,
        progressPct: row.progress_pct,
        totalOrders: row.total_orders,
        totalUnits: row.total_units,
        totalRevenue: row.total_revenue,
        requiresConfirmation: row.status === "input_required",
        elicitationPrompt:
          row.status === "input_required"
            ? buildTaskStatusMessage(row)
            : null,
      },
    },
  };
}

function encodeTaskCursor(createdAt: string, runId: string): string {
  return btoa(JSON.stringify({ createdAt, runId }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function identicalTaskNotFoundMessage(taskId: string): string {
  return `Task "${taskId}" not found.`;
}

async function fetchOwnedTaskRow(
  env: Env,
  ctx: TenantContext,
  taskId: string
): Promise<SalesReportRow | null> {
  return forTenant(env, ctx, async (client) => {
    const res = await client.query<SalesReportRow>(GET_SALES_REPORT_STATUS_SQL, [
      ctx.orgId,
      taskId,
    ]);
    return res.rows[0] ?? null;
  });
}

async function terminateWorkflowBestEffort(env: Env, taskId: string): Promise<void> {
  const workflowBinding = workerEnv?.SALES_REPORT_WORKFLOW ?? env.SALES_REPORT_WORKFLOW;
  try {
    const instance = await workflowBinding.get(taskId);
    await instance.terminate();
  } catch {
    // Allow cancelling tasks whose local unit-test runs used mocked/unstarted Workflow instances.
  }
}

export type TaskMutationOutcome =
  | {
      ok: true;
      task: McpTaskView;
      row: SalesReportRow;
      cancelledDueToRemovedMember?: boolean;
    }
  | {
      ok: false;
      code: number;
      message: string;
    };

export async function getOwnedTask(
  env: Env,
  ctx: TenantContext,
  rawParams: unknown
): Promise<TaskMutationOutcome> {
  const parsed = TaskIdParamSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: parsed.error.issues[0]?.message ?? "Invalid taskId parameter.",
    };
  }
  const { taskId } = parsed.data;
  const row = await fetchOwnedTaskRow(env, ctx, taskId);
  if (!row) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: identicalTaskNotFoundMessage(taskId),
    };
  }
  return { ok: true, task: formatMcpTask(row), row };
}

export async function listOwnedTasks(
  env: Env,
  ctx: TenantContext,
  rawParams: unknown
): Promise<
  | { ok: true; tasks: McpTaskView[]; nextCursor?: string }
  | { ok: false; code: number; message: string }
> {
  const parsed = TaskListParamSchema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: parsed.error.issues[0]?.message ?? "Invalid tasks/list parameters.",
    };
  }
  const limit = parsed.data?.limit ?? 20;
  const rows = await forTenant(env, ctx, async (client) => {
    const res = await client.query<SalesReportRow>(LIST_SALES_REPORT_TASKS_SQL, [
      ctx.orgId,
      limit + 1,
    ]);
    return res.rows;
  });

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return {
    ok: true,
    tasks: slice.map(formatMcpTask),
    ...(hasMore && last
      ? { nextCursor: encodeTaskCursor(last.created_at, last.run_id) }
      : {}),
  };
}

export async function cancelOwnedTask(
  env: Env,
  ctx: TenantContext,
  rawParams: unknown
): Promise<TaskMutationOutcome> {
  const parsed = TaskIdParamSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: parsed.error.issues[0]?.message ?? "Invalid taskId parameter.",
    };
  }
  const { taskId } = parsed.data;
  const row = await fetchOwnedTaskRow(env, ctx, taskId);
  if (!row) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: identicalTaskNotFoundMessage(taskId),
    };
  }

  const currentMcpStatus = mapDbStatusToMcpTaskStatus(row.status);
  if (
    currentMcpStatus === "completed" ||
    currentMcpStatus === "failed" ||
    currentMcpStatus === "cancelled"
  ) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: `Cannot cancel task "${taskId}": already in terminal state "${currentMcpStatus}".`,
    };
  }

  const reason = `Cancelled by user ${ctx.userId}.`;
  await terminateWorkflowBestEffort(env, taskId);
  await forTenant(env, ctx, async (client) => {
    await client.query(MARK_SALES_REPORT_TERMINAL_SQL, [
      ctx.orgId,
      taskId,
      "cancelled",
      reason,
    ]);
  });

  const updated = (await fetchOwnedTaskRow(env, ctx, taskId))!;
  return { ok: true, task: formatMcpTask(updated), row: updated };
}

export async function updateOwnedTaskInput(
  env: Env,
  ctx: TenantContext,
  rawParams: unknown
): Promise<TaskMutationOutcome> {
  const parsed = TaskUpdateParamSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: parsed.error.issues[0]?.message ?? "Invalid tasks/update parameters.",
    };
  }

  const { taskId, confirmed, action, content, note } = parsed.data;
  const resolvedConfirmed =
    action === "decline" || action === "cancel"
      ? false
      : action === "accept"
        ? content?.confirm ?? true
        : confirmed ?? content?.confirm;

  if (typeof resolvedConfirmed !== "boolean") {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message:
        'Provide confirmed (boolean) or action ("accept" | "decline" | "cancel") to respond to input_required.',
    };
  }

  const row = await fetchOwnedTaskRow(env, ctx, taskId);
  if (!row) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: identicalTaskNotFoundMessage(taskId),
    };
  }

  if (row.status !== "input_required") {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: `Task "${taskId}" is in status "${row.status}" and is not awaiting input confirmation.`,
    };
  }

  if (row.created_by_user_id !== ctx.userId) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.FORBIDDEN,
      message: `Forbidden (403): only the user who started task "${taskId}" may confirm or update it.`,
    };
  }

  // Re-check live membership in D1 right before acting on the elicitation response.
  const liveStarter = await resolveTenantContext(
    env.AUTH_DB,
    row.created_by_user_id,
    ctx.orgId
  );
  if (!liveStarter) {
    const cancelReason =
      "Cancelled: the user who started this task was removed from the company while waiting for confirmation.";
    await terminateWorkflowBestEffort(env, taskId);
    await forTenant(env, ctx, async (client) => {
      await client.query(MARK_SALES_REPORT_TERMINAL_SQL, [
        ctx.orgId,
        taskId,
        "cancelled",
        cancelReason,
      ]);
    });
    const updated = (await fetchOwnedTaskRow(env, ctx, taskId))!;
    return {
      ok: true,
      task: formatMcpTask(updated),
      row: updated,
      cancelledDueToRemovedMember: true,
    };
  }

  if (!resolvedConfirmed) {
    const declineReason = "Cancelled: caller declined multi-year report execution.";
    await terminateWorkflowBestEffort(env, taskId);
    await forTenant(env, ctx, async (client) => {
      await client.query(MARK_SALES_REPORT_TERMINAL_SQL, [
        ctx.orgId,
        taskId,
        "cancelled",
        declineReason,
      ]);
    });
    const updated = (await fetchOwnedTaskRow(env, ctx, taskId))!;
    return { ok: true, task: formatMcpTask(updated), row: updated };
  }

  try {
    const workflowBinding = workerEnv?.SALES_REPORT_WORKFLOW ?? env.SALES_REPORT_WORKFLOW;
    const instance = await workflowBinding.get(taskId);
    await instance.sendEvent({
      type: REPORT_CONFIRMATION_EVENT_TYPE,
      payload: {
        confirmed: true,
        confirmerUserId: ctx.userId,
        note: note ?? content?.note,
      },
    });
  } catch (err) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message:
        err instanceof Error
          ? `Failed to deliver confirmation event to Workflow "${taskId}": ${err.message}`
          : `Failed to deliver confirmation event to Workflow "${taskId}".`,
    };
  }

  await forTenant(env, ctx, async (client) => {
    await client.query(UPDATE_SALES_REPORT_STEP_SQL, [
      ctx.orgId,
      taskId,
      "running",
      "reading_sales_pages",
      50,
      "Multi-year range confirmed (50%). Resuming sales report Workflow...",
    ]);
  });

  const updated = (await fetchOwnedTaskRow(env, ctx, taskId))!;
  return { ok: true, task: formatMcpTask(updated), row: updated };
}

export async function getOwnedTaskResult(
  env: Env,
  ctx: TenantContext,
  rawParams: unknown
): Promise<
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; code: number; message: string }
> {
  const parsed = TaskIdParamSchema.safeParse(rawParams);
  if (!parsed.success) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: parsed.error.issues[0]?.message ?? "Invalid taskId parameter.",
    };
  }
  const { taskId } = parsed.data;
  const row = await fetchOwnedTaskRow(env, ctx, taskId);
  if (!row) {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: identicalTaskNotFoundMessage(taskId),
    };
  }

  const mcpStatus = mapDbStatusToMcpTaskStatus(row.status);
  if (mcpStatus === "working" || mcpStatus === "input_required") {
    return {
      ok: false,
      code: TASK_ERROR_CODES.INVALID_PARAMS,
      message: `Task "${taskId}" is not finished yet (status=${mcpStatus}, dbStatus=${row.status}, step=${row.current_step}, progress=${row.progress_pct}%). ${buildTaskStatusMessage(row)}`,
    };
  }

  const isError = mcpStatus === "failed" || mcpStatus === "cancelled";
  const text = isError
    ? `Task ${taskId} (${mcpStatus}): ${buildTaskStatusMessage(row)}`
    : `Report ${taskId} published: ${row.total_orders} fulfilled orders, ${row.total_units} units, PKR ${row.total_revenue}.`;

  return {
    ok: true,
    payload: {
      isError,
      content: [{ type: "text", text }],
      structuredContent: {
        organizationId: row.org_id,
        taskId: row.run_id,
        runId: row.run_id,
        reportYear: row.report_year,
        startDate: row.start_date ?? `${row.report_year}-01-01`,
        endDate: row.end_date ?? `${row.report_year}-12-31`,
        taskStatus: mcpStatus,
        dbStatus: row.status,
        progressPct: row.progress_pct,
        totalOrders: row.total_orders,
        totalUnits: row.total_units,
        totalRevenue: row.total_revenue,
        approvedByUserId: row.approved_by_user_id,
        failureReason: row.failure_reason,
        summary: row.summary_json,
      },
      _meta: {
        "io.modelcontextprotocol/related-task": { taskId: row.run_id },
      },
    },
  };
}

function jsonRpcSuccess(id: string | number | null, result: unknown): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id,
      result,
    },
    {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
    }
  );
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    },
    {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
    }
  );
}

/**
 * Intercepts standard MCP Tasks Beta JSON-RPC requests (`tasks/get`, `tasks/result`,
 * `tasks/list`, `tasks/cancel`, `tasks/update`) inside `/mcp` after OAuth and D1 tenant
 * resolution, leaving all other MCP traffic to `createMcpHandler`.
 */
export async function maybeHandleTaskJsonRpc(
  request: Request,
  env: Env,
  ctx: TenantContext
): Promise<Response | null> {
  if (request.method !== "POST") return null;

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }

  const rpc = body as {
    id?: string | number | null;
    method?: unknown;
    params?: unknown;
  };
  if (typeof rpc.method !== "string" || !rpc.method.startsWith("tasks/")) {
    return null;
  }

  const id = rpc.id ?? null;

  switch (rpc.method) {
    case "tasks/get": {
      const outcome = await getOwnedTask(env, ctx, rpc.params);
      return outcome.ok
        ? jsonRpcSuccess(id, outcome.task)
        : jsonRpcError(id, outcome.code, outcome.message);
    }
    case "tasks/list": {
      const outcome = await listOwnedTasks(env, ctx, rpc.params);
      return outcome.ok
        ? jsonRpcSuccess(id, {
            tasks: outcome.tasks,
            ...(outcome.nextCursor ? { nextCursor: outcome.nextCursor } : {}),
          })
        : jsonRpcError(id, outcome.code, outcome.message);
    }
    case "tasks/cancel": {
      const outcome = await cancelOwnedTask(env, ctx, rpc.params);
      return outcome.ok
        ? jsonRpcSuccess(id, outcome.task)
        : jsonRpcError(id, outcome.code, outcome.message);
    }
    case "tasks/update": {
      const outcome = await updateOwnedTaskInput(env, ctx, rpc.params);
      return outcome.ok
        ? jsonRpcSuccess(id, outcome.task)
        : jsonRpcError(id, outcome.code, outcome.message);
    }
    case "tasks/result": {
      const outcome = await getOwnedTaskResult(env, ctx, rpc.params);
      return outcome.ok
        ? jsonRpcSuccess(id, outcome.payload)
        : jsonRpcError(id, outcome.code, outcome.message);
    }
    default:
      return null;
  }
}

const TASKS_CAPABILITY = {
  list: {},
  cancel: {},
  get: {},
  result: {},
  update: {},
  requests: {
    tools: {
      call: {},
    },
  },
};

function patchInitializeObject(parsed: Record<string, unknown>): boolean {
  const result = parsed.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== "object") return false;
  const caps = result.capabilities as Record<string, unknown> | undefined;
  if (!caps || typeof caps !== "object") return false;
  const existingExtensions =
    (caps.extensions as Record<string, unknown> | undefined) ?? {};
  caps.extensions = {
    ...existingExtensions,
    [TASKS_EXTENSION_ID]: TASKS_CAPABILITY,
    [EVENTS_EXTENSION_ID]: EVENTS_CAPABILITY,
  };
  caps.tasks = TASKS_CAPABILITY;
  caps.events = EVENTS_CAPABILITY;
  return true;
}

/**
 * Adds MCP Tasks extension capability advertisement to `initialize` responses
 * whether the host negotiated JSON or SSE transport.
 */
export async function enrichInitializeResponseWithTasks(
  response: Response
): Promise<Response> {
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (patchInitializeObject(parsed)) {
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return new Response(JSON.stringify(parsed), {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    } catch {
      // Pass through unmodified if non-JSON.
    }
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  if (ct.includes("text/event-stream")) {
    const text = await response.text();
    const lines = text.split("\n");
    let modified = false;
    const nextLines = lines.map((line) => {
      if (!line.startsWith("data:")) return line;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr.startsWith("{") || !jsonStr.includes('"capabilities"')) {
        return line;
      }
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        if (patchInitializeObject(parsed)) {
          modified = true;
          return `data: ${JSON.stringify(parsed)}`;
        }
      } catch {
        // Leave line intact.
      }
      return line;
    });
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(modified ? nextLines.join("\n") : text, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return response;
}
