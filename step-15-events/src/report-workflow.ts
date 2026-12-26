import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import {
  forTenant,
  forTenantConnection,
  resolveTenantConnectionString,
} from "./db";
import {
  GET_SALES_REPORT_STATUS_SQL,
  INIT_SALES_REPORT_SQL,
  MARK_SALES_REPORT_TERMINAL_SQL,
  PUBLISH_SALES_REPORT_SQL,
  READ_REPORT_ORDERS_PAGE_SQL,
  SAVE_DRAFT_SALES_REPORT_SQL,
  UPDATE_SALES_REPORT_STEP_SQL,
} from "./queries";
import {
  assertTenantEnvelope,
  isCompanyAdmin,
  resolveTenantContext,
  type DbBindingName,
  type TenantEnvelope,
  type TenantTier,
} from "./tenant";

export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_CONFIRMATION_EVENT_TYPE = "report-confirmation";
export const REPORT_PAGE_SIZE = 50;
export const MAX_STANDARD_RANGE_DAYS = 366;

export type SalesReportDbStatus =
  | "running"
  | "input_required"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "failed"
  | "cancelled";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface SalesReportParams {
  runId: string;
  reportYear: number;
  startDate?: string;
  endDate?: string;
  envelope: TenantEnvelope;
}

export interface ReportConfirmationPayload {
  confirmed: boolean;
  confirmerUserId: string;
  note?: string;
}

export interface ReportApprovalPayload {
  approved: boolean;
  approverUserId: string;
  note?: string;
}

export interface ReportSummary {
  reportYear: number;
  startDate?: string;
  endDate?: string;
  pagesProcessed: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: number }>;
  topProducts: Array<{ sku: string; name: string; units: number; revenue: number }>;
  topCustomers: Array<{ customerId: string; name: string; orders: number; revenue: number }>;
}

export type ReportEventPayload = ReportApprovalPayload | ReportConfirmationPayload;

export interface WorkflowStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string): Promise<void>;
  waitForEvent(
    name: string,
    options: { type: string; timeout?: string }
  ): Promise<{ payload: ReportEventPayload }>;
}

export function resolveReportDateRange(
  reportYear: number,
  startDate?: string,
  endDate?: string
): {
  startDate: string;
  endDate: string;
  spanDays: number;
  requiresConfirmation: boolean;
} {
  const start = startDate ?? `${reportYear}-01-01`;
  const end = endDate ?? `${reportYear}-12-31`;
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  const spanDays = Math.floor((endMs - startMs) / 86_400_000) + 1;
  return {
    startDate: start,
    endDate: end,
    spanDays,
    requiresConfirmation: spanDays > MAX_STANDARD_RANGE_DAYS,
  };
}

export function mapDbStatusToMcpTaskStatus(status: string): McpTaskStatus {
  switch (status) {
    case "input_required":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "refused":
      return "failed";
    case "running":
    case "awaiting_approval":
    default:
      return "working";
  }
}

async function resolveFallbackTenantConn(
  env: Env,
  orgId: string
): Promise<string> {
  const row = await env.AUTH_DB.prepare(
    `SELECT COALESCE("tier", 'shared') AS tier,
            COALESCE("db_binding", 'HYPERDRIVE') AS db_binding
     FROM "tenants"
     WHERE "org_id" = ?
     LIMIT 1`
  )
    .bind(orgId)
    .first<{ tier: TenantTier; db_binding: DbBindingName }>();

  return resolveTenantConnectionString(env, {
    tier: row?.tier === "dedicated" ? "dedicated" : "shared",
    dbBinding:
      row?.db_binding === "ENTERPRISE_HYPERDRIVE"
        ? "ENTERPRISE_HYPERDRIVE"
        : "HYPERDRIVE",
  });
}

async function markReportTerminal(
  env: Env,
  orgId: string,
  runId: string,
  status: "refused" | "failed" | "cancelled",
  reason: string
): Promise<void> {
  const conn = await resolveFallbackTenantConn(env, orgId);
  await forTenantConnection(conn, orgId, async (client) => {
    const existing = await client.query(GET_SALES_REPORT_STATUS_SQL, [
      orgId,
      runId,
    ]);
    if (existing.rows[0]) {
      await client.query(MARK_SALES_REPORT_TERMINAL_SQL, [
        orgId,
        runId,
        status,
        reason,
      ]);
    }
  });
}

/**
 * Shared durable lifecycle executed both by Cloudflare's GenerateSalesReportWorkflow
 * runtime and by deterministic unit/integration tests.
 */
export async function runSalesReportLifecycle(
  params: SalesReportParams,
  step: WorkflowStepRunner,
  env: Env
): Promise<{
  status: "published" | "refused" | "failed" | "cancelled";
  runId: string;
  reason?: string;
  summary?: ReportSummary;
}> {
  const envelope = assertTenantEnvelope(params.envelope);
  const { runId, reportYear } = params;
  const range = resolveReportDateRange(
    reportYear,
    params.startDate,
    params.endDate
  );

  // Step 1: Verify caller authority in D1 and idempotently create the report record.
  const initState = await step.do("verify-starter-and-init-report", async () => {
    const starterCtx = await resolveTenantContext(
      env.AUTH_DB,
      envelope.userId,
      envelope.orgId
    );
    if (!starterCtx) {
      await markReportTerminal(
        env,
        envelope.orgId,
        runId,
        "refused",
        "Report starter is no longer an active member of this company."
      );
      return { authorized: false as const };
    }

    await forTenant(env, starterCtx, async (client) => {
      await client.query(INIT_SALES_REPORT_SQL, [
        starterCtx.orgId,
        runId,
        starterCtx.userId,
        reportYear,
        range.startDate,
        range.endDate,
        10,
        "Verified caller authority and initialized task (10%).",
      ]);
    });

    return {
      authorized: true as const,
      tier: starterCtx.tier,
      dbBinding: starterCtx.dbBinding,
    };
  });

  if (!initState.authorized) {
    return {
      status: "refused",
      runId,
      reason: "Report starter is no longer an active member of this company.",
    };
  }

  // Step 2 (conditional): If range spans > 1 year, enter input_required and wait for confirmation.
  if (range.requiresConfirmation) {
    await step.do("request-multiyear-confirmation", async () => {
      await forTenant(
        env,
        {
          orgId: envelope.orgId,
          tier: initState.tier,
          dbBinding: initState.dbBinding,
        },
        async (client) => {
          await client.query(UPDATE_SALES_REPORT_STEP_SQL, [
            envelope.orgId,
            runId,
            "input_required",
            "awaiting_range_confirmation",
            40,
            `Report spans ${range.spanDays} days (${range.startDate} to ${range.endDate}), exceeding 1 year. Confirm continuation via tasks/update or confirm_report_task.`,
          ]);
        }
      );
    });

    let confirmation: ReportConfirmationPayload;
    try {
      const evt = await step.waitForEvent("wait-for-range-confirmation", {
        type: REPORT_CONFIRMATION_EVENT_TYPE,
        timeout: "24 hours",
      });
      confirmation = evt.payload as ReportConfirmationPayload;
    } catch (err) {
      const reason =
        err instanceof Error
          ? `Confirmation wait expired or failed: ${err.message}`
          : "Multi-year confirmation wait timed out after 24 hours.";
      await markReportTerminal(env, envelope.orgId, runId, "failed", reason);
      return { status: "failed", runId, reason };
    }

    const confirmOutcome = await step.do(
      "verify-confirmation-and-starter-membership",
      async () => {
        if (confirmation?.confirmerUserId !== envelope.userId) {
          const reason =
            "Refused: multi-year task confirmation must come from the user who started the task.";
          await markReportTerminal(
            env,
            envelope.orgId,
            runId,
            "cancelled",
            reason
          );
          return { proceed: false as const, status: "cancelled" as const, reason };
        }

        const liveStarter = await resolveTenantContext(
          env.AUTH_DB,
          envelope.userId,
          envelope.orgId
        );
        if (!liveStarter) {
          const reason =
            "Cancelled: the user who started this task is no longer an active member of this company.";
          await markReportTerminal(
            env,
            envelope.orgId,
            runId,
            "cancelled",
            reason
          );
          return { proceed: false as const, status: "cancelled" as const, reason };
        }

        if (!confirmation.confirmed) {
          const reason = `Cancelled: caller declined multi-year report covering ${range.spanDays} days.`;
          await markReportTerminal(
            env,
            envelope.orgId,
            runId,
            "cancelled",
            reason
          );
          return { proceed: false as const, status: "cancelled" as const, reason };
        }

        await forTenant(env, liveStarter, async (client) => {
          await client.query(UPDATE_SALES_REPORT_STEP_SQL, [
            envelope.orgId,
            runId,
            "running",
            "reading_sales_pages",
            50,
            `Confirmed ${range.spanDays}-day range (50%). Aggregating fulfilled sales pages...`,
          ]);
        });
        return { proceed: true as const };
      }
    );

    if (!confirmOutcome.proceed) {
      return {
        status: confirmOutcome.status,
        runId,
        reason: confirmOutcome.reason,
      };
    }
  } else {
    await step.do("advance-to-aggregating", async () => {
      await forTenant(
        env,
        {
          orgId: envelope.orgId,
          tier: initState.tier,
          dbBinding: initState.dbBinding,
        },
        async (client) => {
          await client.query(UPDATE_SALES_REPORT_STEP_SQL, [
            envelope.orgId,
            runId,
            "running",
            "reading_sales_pages",
            35,
            `Aggregating fulfilled orders from ${range.startDate} to ${range.endDate} (35%).`,
          ]);
        }
      );
    });
  }

  // Step 3: Page through fulfilled Neon orders in deterministic order and aggregate.
  const summary = await step.do("aggregate-year-sales-in-pages", async () => {
    const startDate = range.startDate;
    const endDate = range.endDate;

    const orderIds = new Set<string>();
    const monthAgg = new Map<
      string,
      { orders: Set<string>; units: number; revenue: number }
    >();
    const prodAgg = new Map<
      string,
      { sku: string; name: string; units: number; revenue: number }
    >();
    const custAgg = new Map<
      string,
      { customerId: string; name: string; orders: Set<string>; revenue: number }
    >();

    let totalUnits = 0;
    let totalRevenue = 0;
    let pagesProcessed = 0;
    let cursorDate: string | null = null;
    let cursorOrderId: string | null = null;

    await forTenant(
      env,
      {
        orgId: envelope.orgId,
        tier: initState.tier,
        dbBinding: initState.dbBinding,
      },
      async (client) => {
        while (true) {
          const res = await client.query<{
            order_id: string;
            order_date: string;
            customer_id: string;
            customer_name: string;
            sku: string;
            product_name: string;
            quantity: number;
            unit_price: number;
          }>(READ_REPORT_ORDERS_PAGE_SQL, [
            envelope.orgId,
            startDate,
            endDate,
            cursorDate,
            cursorOrderId,
            REPORT_PAGE_SIZE,
          ]);

          if (res.rows.length === 0) break;
          pagesProcessed++;

          const distinctPageOrders = new Set<string>();
          for (const r of res.rows) {
            distinctPageOrders.add(r.order_id);
            orderIds.add(r.order_id);

            const lineRev = Math.round(r.quantity * r.unit_price * 100) / 100;
            totalUnits += r.quantity;
            totalRevenue = Math.round((totalRevenue + lineRev) * 100) / 100;

            const monthKey = r.order_date.slice(0, 7);
            const mEntry = monthAgg.get(monthKey) ?? {
              orders: new Set<string>(),
              units: 0,
              revenue: 0,
            };
            mEntry.orders.add(r.order_id);
            mEntry.units += r.quantity;
            mEntry.revenue = Math.round((mEntry.revenue + lineRev) * 100) / 100;
            monthAgg.set(monthKey, mEntry);

            const pEntry = prodAgg.get(r.sku) ?? {
              sku: r.sku,
              name: r.product_name,
              units: 0,
              revenue: 0,
            };
            pEntry.units += r.quantity;
            pEntry.revenue = Math.round((pEntry.revenue + lineRev) * 100) / 100;
            prodAgg.set(r.sku, pEntry);

            const cEntry = custAgg.get(r.customer_id) ?? {
              customerId: r.customer_id,
              name: r.customer_name,
              orders: new Set<string>(),
              revenue: 0,
            };
            cEntry.orders.add(r.order_id);
            cEntry.revenue = Math.round((cEntry.revenue + lineRev) * 100) / 100;
            custAgg.set(r.customer_id, cEntry);

            cursorDate = r.order_date;
            cursorOrderId = r.order_id;
          }

          if (distinctPageOrders.size < REPORT_PAGE_SIZE) break;
        }
      }
    );

    const summaryResult: ReportSummary = {
      reportYear,
      startDate: range.startDate,
      endDate: range.endDate,
      pagesProcessed,
      totalOrders: orderIds.size,
      totalUnits,
      totalRevenue,
      byMonth: [...monthAgg.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, v]) => ({
          month,
          orders: v.orders.size,
          units: v.units,
          revenue: v.revenue,
        })),
      topProducts: [...prodAgg.values()]
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10),
      topCustomers: [...custAgg.values()]
        .map((c) => ({
          customerId: c.customerId,
          name: c.name,
          orders: c.orders.size,
          revenue: c.revenue,
        }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10),
    };

    await forTenant(
      env,
      {
        orgId: envelope.orgId,
        tier: initState.tier,
        dbBinding: initState.dbBinding,
      },
      async (client) => {
        await client.query(UPDATE_SALES_REPORT_STEP_SQL, [
          envelope.orgId,
          runId,
          "running",
          "saving_draft_report",
          75,
          `Aggregated ${summaryResult.totalOrders} orders (${summaryResult.totalUnits} units) across ${summaryResult.pagesProcessed} page(s) (75%).`,
        ]);
      }
    );

    return summaryResult;
  });

  // Step 3: Persist draft report idempotently keyed by (org_id, run_id).
  await step.do("save-awaiting-approval-report", async () => {
    await forTenant(
      env,
      {
        orgId: envelope.orgId,
        tier: initState.tier,
        dbBinding: initState.dbBinding,
      },
      async (client) => {
        await client.query(SAVE_DRAFT_SALES_REPORT_SQL, [
          envelope.orgId,
          runId,
          envelope.userId,
          reportYear,
          summary.pagesProcessed,
          summary.totalOrders,
          summary.totalUnits,
          summary.totalRevenue,
          JSON.stringify(summary),
        ]);
      }
    );
  });

  // Step 4: Brief durable sleep (zero CPU while paused) before opening approval gate.
  await step.sleep("settle-before-approval", "1 second");

  // Step 5: Pause with zero CPU cost until an admin approves via approve_report.
  let approval: ReportApprovalPayload;
  try {
    const evt = await step.waitForEvent("wait-for-manager-approval", {
      type: REPORT_APPROVAL_EVENT_TYPE,
      timeout: "24 hours",
    });
    approval = evt.payload as ReportApprovalPayload;
  } catch (err) {
    const reason =
      err instanceof Error
        ? `Approval wait expired or failed: ${err.message}`
        : "Approval wait timed out after 24 hours.";
    await markReportTerminal(env, envelope.orgId, runId, "failed", reason);
    return { status: "failed", runId, reason };
  }

  if (!approval?.approved) {
    const reason = "Manager declined publishing the report.";
    await markReportTerminal(env, envelope.orgId, runId, "refused", reason);
    return { status: "refused", runId, reason };
  }

  // Step 6: Re-check BOTH starter membership and approver admin role right before publishing!
  const publishOutcome = await step.do("verify-authority-and-publish", async () => {
    const [starterCtx, approverCtx] = await Promise.all([
      resolveTenantContext(env.AUTH_DB, envelope.userId, envelope.orgId),
      resolveTenantContext(env.AUTH_DB, approval.approverUserId, envelope.orgId),
    ]);

    if (!starterCtx) {
      const reason =
        "Refused before publish: the report starter is no longer an active member of this company.";
      await markReportTerminal(env, envelope.orgId, runId, "refused", reason);
      return { status: "refused" as const, reason };
    }

    if (!approverCtx || !isCompanyAdmin(approverCtx)) {
      const reason =
        "Refused before publish: the approver is no longer an admin of this company.";
      await markReportTerminal(env, envelope.orgId, runId, "refused", reason);
      return { status: "refused" as const, reason };
    }

    await forTenant(env, starterCtx, async (client) => {
      await client.query(PUBLISH_SALES_REPORT_SQL, [
        envelope.orgId,
        runId,
        approverCtx.userId,
      ]);
    });

    return { status: "published" as const, reason: undefined };
  });

  if (publishOutcome.status === "refused") {
    return {
      status: "refused",
      runId,
      reason: publishOutcome.reason,
    };
  }

  return {
    status: "published",
    runId,
    summary,
  };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(event: Readonly<WorkflowEvent<SalesReportParams>>, step: WorkflowStep) {
    const stepRunner: WorkflowStepRunner = {
      do: (name, fn) =>
        step.do(
          name,
          { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
          () => fn() as never
        ) as never,
      sleep: (name, duration) =>
        step.sleep(name, duration as Parameters<WorkflowStep["sleep"]>[1]),
      waitForEvent: (name, options) =>
        step.waitForEvent<ReportEventPayload>(name, options as {
          type: string;
          timeout?: Parameters<WorkflowStep["waitForEvent"]>[1]["timeout"];
        }),
    };

    return runSalesReportLifecycle(event.payload, stepRunner, this.env);
  }
}
