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
export const REPORT_PAGE_SIZE = 50;

export interface SalesReportParams {
  runId: string;
  reportYear: number;
  envelope: TenantEnvelope;
}

export interface ReportApprovalPayload {
  approved: boolean;
  approverUserId: string;
  note?: string;
}

export interface ReportSummary {
  reportYear: number;
  pagesProcessed: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: number }>;
  topProducts: Array<{ sku: string; name: string; units: number; revenue: number }>;
  topCustomers: Array<{ customerId: string; name: string; orders: number; revenue: number }>;
}

export interface WorkflowStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string): Promise<void>;
  waitForEvent(
    name: string,
    options: { type: string; timeout?: string }
  ): Promise<{ payload: ReportApprovalPayload }>;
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
  status: "refused" | "failed",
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
  status: "published" | "refused" | "failed";
  runId: string;
  reason?: string;
  summary?: ReportSummary;
}> {
  const envelope = assertTenantEnvelope(params.envelope);
  const { runId, reportYear } = params;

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

  // Step 2: Page through a year of fulfilled Neon orders in deterministic order and aggregate.
  const summary = await step.do("aggregate-year-sales-in-pages", async () => {
    const startDate = `${reportYear}-01-01`;
    const endDate = `${reportYear}-12-31`;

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
    approval = evt.payload;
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
        step.waitForEvent<ReportApprovalPayload>(name, options as {
          type: string;
          timeout?: Parameters<WorkflowStep["waitForEvent"]>[1]["timeout"];
        }),
    };

    return runSalesReportLifecycle(event.payload, stepRunner, this.env);
  }
}
