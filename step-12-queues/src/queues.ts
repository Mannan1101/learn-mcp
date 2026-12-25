import {
  forTenant,
  forTenantConnection,
  resolveTenantConnectionString,
} from "./db";
import {
  CHECK_IMPORT_CUSTOMERS_SQL,
  CHECK_IMPORT_EXISTING_ORDER_ROW_SQL,
  CHECK_IMPORT_PRODUCTS_BY_SKU_SQL,
  CREATE_ORDER_INSERT_ITEM_SQL,
  GET_IMPORT_RECORD_SQL,
  INSERT_IMPORT_ORDER_IDEMPOTENT_SQL,
  MARK_IMPORT_REFUSED_SQL,
  SYNC_IMPORT_PROGRESS_SQL,
  UPSERT_IMPORT_ROW_ERROR_SQL,
} from "./queries";
import {
  assertTenantEnvelope,
  resolveTenantContext,
  type DbBindingName,
  type TenantContext,
  type TenantEnvelope,
  type TenantTier,
} from "./tenant";

export const ORDER_IMPORT_QUEUE_NAME = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORT_DLQ_NAME = "learn-mcp-step-12-order-imports-dlq";
export const MAX_CSV_BYTES = 100_000;
export const MAX_CSV_ROWS = 500;
export const BATCH_ROW_SIZE = 50;
export const EXPECTED_CSV_COLUMNS = [
  "customer_id",
  "sku",
  "quantity",
  "order_date",
  "status",
] as const;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface CsvOrderRow {
  rowNumber: number;
  customerId: string;
  sku: string;
  quantityText: string;
  orderDate: string;
  status: string;
}

export interface OrderImportMessage {
  importId: string;
  batchIndex: number;
  totalBatches: number;
  envelope: TenantEnvelope;
  rows: CsvOrderRow[];
}

export function canImportOrders(ctx: Pick<TenantContext, "role">): boolean {
  return ctx.role === "owner" || ctx.role === "admin" || ctx.role === "member";
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseOrderCsv(
  csvText: string
): { error: string } | { rows: CsvOrderRow[] } {
  const bytes = new TextEncoder().encode(csvText).byteLength;
  if (bytes > MAX_CSV_BYTES) {
    return {
      error: `CSV payload too large (${bytes} bytes). Limit is ${MAX_CSV_BYTES} bytes (${MAX_CSV_ROWS} rows max) while files pass through tool text.`,
    };
  }

  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      error: `CSV must include a header row (${EXPECTED_CSV_COLUMNS.join(",")}) followed by at least 1 data row.`,
    };
  }

  const header = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  if (
    header.length !== EXPECTED_CSV_COLUMNS.length ||
    EXPECTED_CSV_COLUMNS.some((col, idx) => header[idx] !== col)
  ) {
    return {
      error: `Invalid CSV header "${lines[0]}". Expected exact columns: ${EXPECTED_CSV_COLUMNS.join(",")}.`,
    };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    return {
      error: `CSV has ${dataLines.length} rows, exceeding the ${MAX_CSV_ROWS}-row limit per import call.`,
    };
  }

  const rows: CsvOrderRow[] = dataLines.map((rawLine, idx) => {
    const cols = splitCsvLine(rawLine);
    return {
      rowNumber: idx + 1,
      customerId: cols[0] ?? "",
      sku: cols[1] ?? "",
      quantityText: cols[2] ?? "",
      orderDate: cols[3] ?? "",
      status: (cols[4] ?? "").toLowerCase(),
    };
  });

  return { rows };
}

export function chunkOrderRows(
  rows: CsvOrderRow[],
  chunkSize = BATCH_ROW_SIZE
): CsvOrderRow[][] {
  const chunks: CsvOrderRow[][] = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    chunks.push(rows.slice(i, i + chunkSize));
  }
  return chunks;
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_REGEX.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function summarizeRow(row: CsvOrderRow): string {
  return `${row.customerId || "?"}/${row.sku || "?"}/qty=${row.quantityText || "?"}/${row.orderDate || "?"}`.slice(
    0,
    120
  );
}

function isTransientQueueError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message.toLowerCase()
      : String(err).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("socket") ||
    msg.includes("too many") ||
    msg.includes("hyperdrive") ||
    msg.includes("connection terminated")
  );
}

async function resolveFallbackOrgTenant(
  db: D1Database,
  orgId: string
): Promise<Pick<TenantContext, "tier" | "dbBinding">> {
  const row = await db
    .prepare(
      `SELECT COALESCE("tier", 'shared') AS tier,
              COALESCE("db_binding", 'HYPERDRIVE') AS db_binding
       FROM "tenants"
       WHERE "org_id" = ?
       LIMIT 1`
    )
    .bind(orgId)
    .first<{ tier: TenantTier; db_binding: DbBindingName }>();

  return {
    tier: row?.tier === "dedicated" ? "dedicated" : "shared",
    dbBinding:
      row?.db_binding === "ENTERPRISE_HYPERDRIVE"
        ? "ENTERPRISE_HYPERDRIVE"
        : "HYPERDRIVE",
  };
}

async function refuseImportForOrg(
  env: Env,
  orgId: string,
  importId: string,
  reason: string
): Promise<void> {
  const tenantSpec = await resolveFallbackOrgTenant(env.AUTH_DB, orgId);
  const conn = resolveTenantConnectionString(env, tenantSpec);
  await forTenantConnection(conn, orgId, async (client) => {
    const exists = await client.query<{ import_id: string }>(
      GET_IMPORT_RECORD_SQL,
      [orgId, importId]
    );
    if (exists.rows[0]) {
      await client.query(MARK_IMPORT_REFUSED_SQL, [orgId, importId, reason]);
    }
  });
}

async function handleDlqMessage(
  msg: Message<OrderImportMessage>,
  env: Env
): Promise<void> {
  let envelope: TenantEnvelope;
  try {
    envelope = assertTenantEnvelope(msg.body?.envelope);
  } catch {
    msg.ack();
    return;
  }

  const importId = msg.body?.importId;
  const rows = Array.isArray(msg.body?.rows) ? msg.body.rows : [];
  if (!importId || rows.length === 0) {
    msg.ack();
    return;
  }

  const tenantCtx = await resolveTenantContext(
    env.AUTH_DB,
    envelope.userId,
    envelope.orgId
  );
  const tenantSpec = tenantCtx ?? (await resolveFallbackOrgTenant(env.AUTH_DB, envelope.orgId));
  const conn = resolveTenantConnectionString(env, tenantSpec);

  await forTenantConnection(conn, envelope.orgId, async (client) => {
    const imp = await client.query<{ status: string }>(GET_IMPORT_RECORD_SQL, [
      envelope.orgId,
      importId,
    ]);
    if (!imp.rows[0] || imp.rows[0].status === "refused") {
      return;
    }

    for (const row of rows) {
      const doneRes = await client.query(CHECK_IMPORT_EXISTING_ORDER_ROW_SQL, [
        envelope.orgId,
        importId,
        row.rowNumber,
      ]);
      if (doneRes.rowCount === 0) {
        await client.query(UPSERT_IMPORT_ROW_ERROR_SQL, [
          envelope.orgId,
          importId,
          row.rowNumber,
          summarizeRow(row),
          `Dead-lettered after max queue delivery retries (attempts: ${msg.attempts}).`,
        ]);
      }
    }

    await client.query(SYNC_IMPORT_PROGRESS_SQL, [envelope.orgId, importId]);
  });

  msg.ack();
}

export async function processOrderImportBatch(
  batch: MessageBatch<OrderImportMessage>,
  env: Env
): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORT_DLQ_NAME || batch.queue.endsWith("-dlq");

  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        await handleDlqMessage(msg, env);
        continue;
      }

      let envelope: TenantEnvelope;
      try {
        envelope = assertTenantEnvelope(msg.body?.envelope);
      } catch {
        // Poison message without a valid tenant envelope should never retry endlessly.
        msg.ack();
        continue;
      }

      const importId = msg.body?.importId;
      const rows = Array.isArray(msg.body?.rows) ? msg.body.rows : [];
      if (!importId || rows.length === 0) {
        msg.ack();
        continue;
      }

      // Re-verify live D1 membership and role before touching any tenant business rows.
      const tenantCtx = await resolveTenantContext(
        env.AUTH_DB,
        envelope.userId,
        envelope.orgId
      );
      if (!tenantCtx || !canImportOrders(tenantCtx)) {
        await refuseImportForOrg(
          env,
          envelope.orgId,
          importId,
          "Refused at consumer runtime: caller is no longer an active member authorized to import orders."
        );
        msg.ack();
        continue;
      }

      await forTenant(env, tenantCtx, async (client) => {
        const importRes = await client.query<{
          status: string;
          created_by_user_id: string;
        }>(GET_IMPORT_RECORD_SQL, [tenantCtx.orgId, importId]);

        const record = importRes.rows[0];
        if (!record || record.status === "refused") {
          return;
        }
        if (record.created_by_user_id !== tenantCtx.userId) {
          await client.query(MARK_IMPORT_REFUSED_SQL, [
            tenantCtx.orgId,
            importId,
            "Refused: import starter userId does not match tenant envelope.",
          ]);
          return;
        }

        const uniqueCustomerIds = [...new Set(rows.map((r) => r.customerId).filter(Boolean))];
        const uniqueSkus = [...new Set(rows.map((r) => r.sku).filter(Boolean))];

        const [custRes, prodRes] = await Promise.all([
          uniqueCustomerIds.length > 0
            ? client.query<{ customer_id: string }>(CHECK_IMPORT_CUSTOMERS_SQL, [
                tenantCtx.orgId,
                uniqueCustomerIds,
              ])
            : Promise.resolve({ rows: [] as Array<{ customer_id: string }> }),
          uniqueSkus.length > 0
            ? client.query<{
                product_id: string;
                sku: string;
                catalog_price: number;
              }>(CHECK_IMPORT_PRODUCTS_BY_SKU_SQL, [tenantCtx.orgId, uniqueSkus])
            : Promise.resolve({
                rows: [] as Array<{
                  product_id: string;
                  sku: string;
                  catalog_price: number;
                }>,
              }),
        ]);

        const validCustomers = new Set(custRes.rows.map((c) => c.customer_id));
        const productBySku = new Map(prodRes.rows.map((p) => [p.sku, p]));

        for (const row of rows) {
          const reason = validateCsvRow(row, validCustomers, productBySku);
          if (reason) {
            await client.query(UPSERT_IMPORT_ROW_ERROR_SQL, [
              tenantCtx.orgId,
              importId,
              row.rowNumber,
              summarizeRow(row),
              reason,
            ]);
            continue;
          }

          const prod = productBySku.get(row.sku)!;
          const quantity = Number(row.quantityText);
          const candidateOrderId = `ord_imp_${crypto.randomUUID().slice(0, 8)}`;

          const inserted = await client.query<{ order_id: string }>(
            INSERT_IMPORT_ORDER_IDEMPOTENT_SQL,
            [
              tenantCtx.orgId,
              candidateOrderId,
              row.customerId,
              row.orderDate,
              row.status,
              importId,
              row.rowNumber,
            ]
          );

          // Only insert order_items if this import row was newly inserted (at-least-once safe).
          const createdOrderId = inserted.rows[0]?.order_id;
          if (createdOrderId) {
            await client.query(CREATE_ORDER_INSERT_ITEM_SQL, [
              tenantCtx.orgId,
              createdOrderId,
              prod.product_id,
              quantity,
              prod.catalog_price,
            ]);
          }
        }

        await client.query(SYNC_IMPORT_PROGRESS_SQL, [tenantCtx.orgId, importId]);
      });

      msg.ack();
    } catch (err) {
      if (!isDlq && isTransientQueueError(err)) {
        msg.retry({ delaySeconds: Math.min(30, 2 ** Math.min(msg.attempts, 4)) });
      } else {
        // Non-transient error: ack so it does not loop, or if DLQ fails log cleanly.
        console.error("Queue consumer non-retryable error:", err);
        msg.ack();
      }
    }
  }
}

function validateCsvRow(
  row: CsvOrderRow,
  validCustomers: Set<string>,
  productBySku: Map<string, { product_id: string; sku: string; catalog_price: number }>
): string | null {
  if (!row.customerId) {
    return "Missing customer_id.";
  }
  if (!validCustomers.has(row.customerId)) {
    return `Unknown customer_id "${row.customerId}" for this company.`;
  }
  if (!row.sku || !productBySku.has(row.sku)) {
    return `Unknown SKU "${row.sku}" for this company.`;
  }
  const qty = Number(row.quantityText);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
    return `Invalid quantity "${row.quantityText}"; expected whole integer 1..10000.`;
  }
  if (!isValidCalendarDate(row.orderDate)) {
    return `Invalid order_date "${row.orderDate}"; expected valid YYYY-MM-DD.`;
  }
  if (row.status !== "pending" && row.status !== "fulfilled") {
    return `Invalid status "${row.status}"; expected "pending" or "fulfilled".`;
  }
  return null;
}
