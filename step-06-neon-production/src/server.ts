import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import type { CallerContext } from "./auth";
import { copyDemoSalesToOrg, forTenant, sanitizeDbError } from "./db";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_SQL,
  COMPARE_SQL,
  CREATE_ORDER_CHECK_CUSTOMER_SQL,
  CREATE_ORDER_CHECK_PRODUCTS_SQL,
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  DESIGN_COMPARISONS,
  LIST_ORDERS_SQL,
  ORDER_STATUSES,
  SUMMARY_BY_GROUP_SQL,
  SUMMARY_GROUP_BY,
  SUMMARY_TOTALS_SQL,
  TOOL_BUSINESS_QUERIES,
} from "./queries";

export { BUSINESS_QUESTIONS, DESIGN_COMPARISONS, TOOL_BUSINESS_QUERIES };

const callerStorage = new AsyncLocalStorage<CallerContext>();

export function runWithCallerContext<T>(
  caller: CallerContext,
  fn: () => Promise<T>
): Promise<T> {
  return callerStorage.run(caller, fn);
}

function requireCallerContext(): CallerContext {
  const caller = callerStorage.getStore();
  if (!caller) {
    throw new Error(
      "Caller context is missing; /mcp requests must run inside requireMcpAuth."
    );
  }
  return caller;
}

function getHyperdriveConnectionString(): string {
  const conn = env.HYPERDRIVE?.connectionString;
  if (!conn) {
    throw new Error("HYPERDRIVE binding is missing or has no connectionString.");
  }
  return conn;
}

const SERVER_INFO = {
  name: "learn-mcp-step-06",
  version: "0.1.0",
} as const;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const describeSchemaInputSchema = z.object({
  includeStaging: z
    .boolean()
    .default(true)
    .describe(
      "Whether to include the staging.flat_sales table alongside the five normalized 3NF tables."
    ),
});

const describeSchemaOutputSchema = z.object({
  tables: z.array(
    z.object({
      schema: z.string(),
      table: z.string(),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          nullable: z.boolean(),
        })
      ),
      primaryKey: z.array(z.string()),
      foreignKeys: z.array(
        z.object({
          columns: z.array(z.string()),
          referencesTable: z.string(),
          referencesColumns: z.array(z.string()),
        })
      ),
    })
  ),
  designNotes: z.array(z.string()),
});

const answerBusinessQuestionInputSchema = z.object({
  question: z
    .enum(BUSINESS_QUESTIONS)
    .describe(
      "Which fixed, reviewed business question to run against your company's normalized 3NF sales tables."
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(12)
    .describe("Maximum number of rows to return (1-50, default 12)."),
});

const answerBusinessQuestionOutputSchema = z.object({
  question: z.enum(BUSINESS_QUESTIONS),
  organizationId: z.string(),
  rowCount: z.number().int(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const compareDesignsInputSchema = z.object({
  comparison: z
    .enum(DESIGN_COMPARISONS)
    .describe(
      "Which anomaly comparison to run between staging.flat_sales and the normalized 3NF tables."
    ),
});

const compareDesignsOutputSchema = z.object({
  comparison: z.enum(DESIGN_COMPARISONS),
  organizationId: z.string(),
  flatResult: z.array(z.record(z.string(), z.unknown())),
  normalizedResult: z.array(z.record(z.string(), z.unknown())),
  anomalyExplanation: z.string(),
});

const listOrdersInputSchema = z.object({
  status: z
    .enum(ORDER_STATUSES)
    .optional()
    .describe("Optional filter for order status (pending, fulfilled, or cancelled)."),
  customerId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional customer_id filter (e.g. cust_kf)."),
  productId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional product_id filter (e.g. SKU-RICE5) to list orders containing that product."),
  startDate: z
    .string()
    .regex(DATE_REGEX, "startDate must use YYYY-MM-DD format")
    .optional()
    .describe("Inclusive start order_date filter (YYYY-MM-DD)."),
  endDate: z
    .string()
    .regex(DATE_REGEX, "endDate must use YYYY-MM-DD format")
    .optional()
    .describe("Inclusive end order_date filter (YYYY-MM-DD)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe("Page size between 1 and 25 (default 10) to keep results small for context."),
  cursor: z
    .string()
    .max(256)
    .optional()
    .describe("Opaque pagination cursor returned by a previous list_orders call."),
});

const listOrdersOutputSchema = z.object({
  organizationId: z.string(),
  orders: z.array(
    z.object({
      orderId: z.string(),
      orderDate: z.string(),
      status: z.string(),
      customerId: z.string(),
      customerName: z.string(),
      customerCity: z.string(),
      itemCount: z.number().int(),
      orderTotal: z.number(),
    })
  ),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});

const getSalesSummaryInputSchema = z.object({
  groupBy: z
    .enum(SUMMARY_GROUP_BY)
    .default("month")
    .describe("How to aggregate sales revenue and units: month, product, or customer."),
  status: z
    .enum(["fulfilled", "pending", "cancelled", "all"])
    .default("fulfilled")
    .describe("Order status filter (default fulfilled; use 'all' to include pending and cancelled)."),
  startDate: z
    .string()
    .regex(DATE_REGEX, "startDate must use YYYY-MM-DD format")
    .optional()
    .describe("Optional inclusive start date (YYYY-MM-DD)."),
  endDate: z
    .string()
    .regex(DATE_REGEX, "endDate must use YYYY-MM-DD format")
    .optional()
    .describe("Optional inclusive end date (YYYY-MM-DD)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(12)
    .describe("Maximum summary groups to return (1-25, default 12)."),
});

const getSalesSummaryOutputSchema = z.object({
  organizationId: z.string(),
  groupBy: z.enum(SUMMARY_GROUP_BY),
  status: z.string(),
  totals: z.object({
    orderCount: z.number().int(),
    unitsSold: z.number().int(),
    revenue: z.number(),
  }),
  groups: z.array(z.record(z.string(), z.unknown())),
});

const createOrderInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1, "customerId is required")
    .max(64)
    .describe("Existing customer_id belonging to your company (e.g. cust_kf)."),
  orderDate: z
    .string()
    .regex(DATE_REGEX, "orderDate must use YYYY-MM-DD format")
    .optional()
    .describe("Order date in YYYY-MM-DD format (defaults to today's UTC date)."),
  status: z
    .enum(["pending", "fulfilled"])
    .default("pending")
    .describe("Initial order status: pending or fulfilled (default pending)."),
  items: z
    .array(
      z.object({
        productId: z
          .string()
          .trim()
          .min(1, "productId is required")
          .max(64)
          .describe("Existing product_id (e.g. SKU-RICE5)."),
        quantity: z
          .number()
          .int()
          .min(1, "quantity must be at least 1")
          .max(10000, "quantity exceeds single-line limit of 10000"),
      })
    )
    .min(1, "At least one order item is required")
    .max(25, "An order can contain at most 25 line items"),
});

const createOrderOutputSchema = z.object({
  organizationId: z.string(),
  orderId: z.string(),
  customerId: z.string(),
  customerName: z.string(),
  orderDate: z.string(),
  status: z.string(),
  items: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      productName: z.string(),
      quantity: z.number().int(),
      unitPrice: z.number(),
      lineTotal: z.number(),
    })
  ),
  orderTotal: z.number(),
});

// SQL definitions live in src/queries.ts so `npm run check:queries` can audit them in Node.

function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ orderDate, orderId }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } | null {
  try {
    const padded =
      cursor.replace(/-/g, "+").replace(/_/g, "/") +
      "===".slice((cursor.length + 3) % 4);
    const parsed = JSON.parse(atob(padded)) as {
      orderDate?: unknown;
      orderId?: unknown;
    };
    if (
      typeof parsed.orderDate === "string" &&
      DATE_REGEX.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0 &&
      parsed.orderId.length <= 64
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
    return null;
  } catch {
    return null;
  }
}

function recoverableError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Seed the caller's company on first read/write if they don't have sales rows yet.
 */
async function ensureOrgHasSalesData(
  connectionString: string,
  orgId: string
): Promise<void> {
  await copyDemoSalesToOrg(connectionString, orgId);
}

export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect the tables, columns, primary keys, and composite foreign keys of Stockroom's Neon Postgres sales database (3NF tables and optional staging.flat_sales) through Hyperdrive. Does not return sample rows.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        title: "Describe Sales Database Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeStaging }) => {
      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();

      const targetTables = includeStaging
        ? [
            { schema: "public", table: "categories" },
            { schema: "public", table: "customers" },
            { schema: "public", table: "products" },
            { schema: "public", table: "orders" },
            { schema: "public", table: "order_items" },
            { schema: "staging", table: "flat_sales" },
          ]
        : [
            { schema: "public", table: "categories" },
            { schema: "public", table: "customers" },
            { schema: "public", table: "products" },
            { schema: "public", table: "orders" },
            { schema: "public", table: "order_items" },
          ];

      const result = await forTenant(connStr, caller, async (client) => {
        const columnsRes = await client.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
          data_type: string;
          is_nullable: string;
        }>(
          `SELECT table_schema, table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
           WHERE (table_schema = 'public' AND table_name = ANY($1))
              OR (table_schema = 'staging' AND table_name = 'flat_sales')
           ORDER BY table_schema, table_name, ordinal_position`,
          [["categories", "customers", "products", "orders", "order_items"]]
        );

        const pkRes = await client.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
        }>(
          `SELECT tc.table_schema, tc.table_name, kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY'
             AND ((tc.table_schema = 'public' AND tc.table_name = ANY($1))
               OR (tc.table_schema = 'staging' AND tc.table_name = 'flat_sales'))
           ORDER BY tc.table_schema, tc.table_name, kcu.ordinal_position`,
          [["categories", "customers", "products", "orders", "order_items"]]
        );

        const fkRes = await client.query<{
          table_schema: string;
          table_name: string;
          constraint_name: string;
          column_name: string;
          ref_table: string;
          ref_column: string;
        }>(
          `SELECT
             tc.table_schema,
             tc.table_name,
             tc.constraint_name,
             kcu.column_name,
             ccu.table_name AS ref_table,
             ccu.column_name AS ref_column
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           JOIN information_schema.constraint_column_usage ccu
             ON tc.constraint_name = ccu.constraint_name
            AND tc.constraint_schema = ccu.constraint_schema
           WHERE tc.constraint_type = 'FOREIGN KEY'
             AND tc.table_schema = 'public'
             AND tc.table_name = ANY($1)
           ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
          [["categories", "customers", "products", "orders", "order_items"]]
        );

        return targetTables.map(({ schema, table }) => {
          const cols = columnsRes.rows
            .filter((r) => r.table_schema === schema && r.table_name === table)
            .map((r) => ({
              name: r.column_name,
              type: r.data_type,
              nullable: r.is_nullable === "YES",
            }));

          const primaryKey = pkRes.rows
            .filter((r) => r.table_schema === schema && r.table_name === table)
            .map((r) => r.column_name);

          const fkMap = new Map<
            string,
            { columns: string[]; referencesTable: string; referencesColumns: string[] }
          >();
          for (const row of fkRes.rows) {
            if (row.table_schema !== schema || row.table_name !== table) continue;
            const entry = fkMap.get(row.constraint_name) ?? {
              columns: [],
              referencesTable: row.ref_table,
              referencesColumns: [],
            };
            if (!entry.columns.includes(row.column_name)) {
              entry.columns.push(row.column_name);
            }
            if (!entry.referencesColumns.includes(row.ref_column)) {
              entry.referencesColumns.push(row.ref_column);
            }
            fkMap.set(row.constraint_name, entry);
          }

          return {
            schema,
            table,
            columns: cols,
            primaryKey,
            foreignKeys: [...fkMap.values()],
          };
        });
      });

      const designNotes = [
        "1NF: Exploded comma-separated product lists in staging.flat_sales into atomic rows.",
        "2NF: Split order headers (orders) and product catalog fields (products) out of (org_id, order_id, product_id).",
        "3NF: Moved customer attributes into customers and category tax_rate into categories.",
        "Copy on purpose: order_items.unit_price retains the historical sale price when catalog prices change.",
        "Defense in depth: Worker connects through Hyperdrive (query caching off) as NOBYPASSRLS role stockroom_app, using forTenant + FORCE ROW LEVEL SECURITY.",
      ];

      const summary = result
        .map(
          (t) =>
            `${t.schema}.${t.table} (PK: ${t.primaryKey.join(", ") || "none"}) — ${t.columns.map((c) => c.name).join(", ")}`
        )
        .join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { tables: result, designNotes },
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten fixed, parameterized business questions from your company's normalized 3NF Neon tables through Hyperdrive.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        title: "Answer Sales Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();
      const spec = BUSINESS_SQL[question];

      await ensureOrgHasSalesData(connStr, caller.orgId);

      const rows = await forTenant(connStr, caller, async (client) => {
        const params: unknown[] = spec.usesLimit
          ? [caller.orgId, limit]
          : [caller.orgId];
        const res = await client.query<Record<string, unknown>>(spec.sql, params);
        return res.rows;
      });

      const textSummary =
        rows.length === 0
          ? `No rows returned for "${question}".`
          : `${question} (${rows.length} row(s)):\n${JSON.stringify(rows, null, 2)}`;

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: {
          question,
          organizationId: caller.orgId,
          rowCount: rows.length,
          rows,
        },
      };
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs Normalized Design",
      description:
        "Compare staging.flat_sales against the normalized 3NF tables on customer_cities, product_prices, total_revenue, or order_line_count.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        title: "Compare Flat vs Normalized Design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();

      await ensureOrgHasSalesData(connStr, caller.orgId);

      const output = await forTenant(connStr, caller, async (client) => {
        if (comparison === "customer_cities") {
          const [flat, norm] = await Promise.all([
            client.query<Record<string, unknown>>(COMPARE_SQL.customer_cities_flat, [
              caller.orgId,
            ]),
            client.query<Record<string, unknown>>(COMPARE_SQL.customer_cities_norm, [
              caller.orgId,
            ]),
          ]);
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "Update anomaly in staging.flat_sales: Karachi Foods had two cities ('Karachi' and 'Karachi South'). In 3NF, city lives once in customers.",
          };
        }

        if (comparison === "product_prices") {
          const [flat, norm] = await Promise.all([
            client.query<Record<string, unknown>>(COMPARE_SQL.product_prices_flat, [
              caller.orgId,
            ]),
            client.query<Record<string, unknown>>(COMPARE_SQL.product_prices_norm, [
              caller.orgId,
            ]),
          ]);
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "In 3NF, products.catalog_price holds current price while order_items.unit_price preserves historical invoice prices.",
          };
        }

        if (comparison === "total_revenue") {
          const [flat, norm] = await Promise.all([
            client.query<Record<string, unknown>>(COMPARE_SQL.total_revenue_flat, [
              caller.orgId,
            ]),
            client.query<Record<string, unknown>>(COMPARE_SQL.total_revenue_norm, [
              caller.orgId,
            ]),
          ]);
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "1NF multi-product cells pack two products into one flat row with one unit_price; normalizing to order_items fixes revenue attribution.",
          };
        }

        const [flat, norm] = await Promise.all([
          client.query<Record<string, unknown>>(COMPARE_SQL.order_line_count_flat, [
            caller.orgId,
          ]),
          client.query<Record<string, unknown>>(COMPARE_SQL.order_line_count_norm, [
            caller.orgId,
          ]),
        ]);
        return {
          flatResult: flat.rows,
          normalizedResult: norm.rows,
          anomalyExplanation:
            "Every multi-product cell in staging.flat_sales expands into atomic rows in order_items.",
        };
      });

      const text =
        `${comparison} comparison:\n` +
        `Flat: ${JSON.stringify(output.flatResult)}\n` +
        `Normalized (3NF): ${JSON.stringify(output.normalizedResult)}\n` +
        `Why: ${output.anomalyExplanation}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          comparison,
          organizationId: caller.orgId,
          ...output,
        },
      };
    }
  );

  server.registerTool(
    "list_orders",
    {
      title: "List Orders (Paginated)",
      description:
        "List orders for your company with optional status, customerId, productId, and date range filters, returning a small page with a cursor for subsequent pages.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      annotations: {
        title: "List Orders (Paginated)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ status, customerId, productId, startDate, endDate, limit, cursor }) => {
      if (startDate && endDate && startDate > endDate) {
        return recoverableError(
          `Invalid date range: startDate (${startDate}) must be on or before endDate (${endDate}).`
        );
      }

      let decodedCursor: { orderDate: string; orderId: string } | null = null;
      if (cursor) {
        decodedCursor = decodeCursor(cursor);
        if (!decodedCursor) {
          return recoverableError(
            "Invalid pagination cursor. Omit cursor to start from the most recent page."
          );
        }
      }

      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();
      await ensureOrgHasSalesData(connStr, caller.orgId);

      const pageRows = await forTenant(connStr, caller, async (client) => {
        const res = await client.query<{
          order_id: string;
          order_date: string;
          status: string;
          customer_id: string;
          customer_name: string;
          customer_city: string;
          item_count: number;
          order_total: number;
        }>(LIST_ORDERS_SQL, [
          caller.orgId,
          status ?? null,
          customerId ?? null,
          productId ?? null,
          startDate ?? null,
          endDate ?? null,
          decodedCursor?.orderDate ?? null,
          decodedCursor?.orderId ?? null,
          limit + 1,
        ]);
        return res.rows;
      });

      const hasMore = pageRows.length > limit;
      const sliced = hasMore ? pageRows.slice(0, limit) : pageRows;
      const last = sliced[sliced.length - 1];
      const nextCursor =
        hasMore && last ? encodeCursor(last.order_date, last.order_id) : null;

      const orders = sliced.map((r) => ({
        orderId: r.order_id,
        orderDate: r.order_date,
        status: r.status,
        customerId: r.customer_id,
        customerName: r.customer_name,
        customerCity: r.customer_city,
        itemCount: r.item_count,
        orderTotal: r.order_total,
      }));

      const summary =
        orders.length === 0
          ? "No orders matched those filters."
          : `Showing ${orders.length} order(s)${hasMore ? " (more available via nextCursor)" : ""}:\n` +
            orders
              .map(
                (o) =>
                  `- ${o.orderId} (${o.orderDate}, ${o.status}): ${o.customerName} (${o.customerCity}) — ${o.itemCount} item(s), total ${o.orderTotal}`
              )
              .join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          organizationId: caller.orgId,
          orders,
          hasMore,
          nextCursor,
        },
      };
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize your company's sales revenue, order counts, and units sold grouped by month, product, or customer over an optional date range.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, status, startDate, endDate, limit }) => {
      if (startDate && endDate && startDate > endDate) {
        return recoverableError(
          `Invalid date range: startDate (${startDate}) must be on or before endDate (${endDate}).`
        );
      }

      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();
      await ensureOrgHasSalesData(connStr, caller.orgId);

      const { totals, groups } = await forTenant(connStr, caller, async (client) => {
        const [totalsRes, groupsRes] = await Promise.all([
          client.query<{
            order_count: number;
            units_sold: number;
            revenue: number;
          }>(SUMMARY_TOTALS_SQL, [
            caller.orgId,
            status,
            startDate ?? null,
            endDate ?? null,
          ]),
          client.query<Record<string, unknown>>(SUMMARY_BY_GROUP_SQL[groupBy], [
            caller.orgId,
            status,
            startDate ?? null,
            endDate ?? null,
            limit,
          ]),
        ]);

        const row = totalsRes.rows[0];
        return {
          totals: {
            orderCount: row?.order_count ?? 0,
            unitsSold: row?.units_sold ?? 0,
            revenue: row?.revenue ?? 0,
          },
          groups: groupsRes.rows,
        };
      });

      const textSummary =
        `Sales summary grouped by ${groupBy} (status=${status}): ` +
        `${totals.orderCount} order(s), ${totals.unitsSold} unit(s), total revenue ${totals.revenue}.\n` +
        JSON.stringify(groups, null, 2);

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: {
          organizationId: caller.orgId,
          groupBy,
          status,
          totals,
          groups,
        },
      };
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new order for an existing company customer with one or more products in a single database transaction, automatically snapshotting each product's current catalog_price into order_items.unit_price.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        title: "Create Sales Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      const seenProducts = new Set<string>();
      for (const item of items) {
        if (seenProducts.has(item.productId)) {
          return recoverableError(
            `Duplicate productId "${item.productId}" in items; combine quantities into a single line per product.`
          );
        }
        seenProducts.add(item.productId);
      }

      const resolvedDate = orderDate ?? new Date().toISOString().slice(0, 10);
      const parsedDate = new Date(`${resolvedDate}T00:00:00Z`);
      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== resolvedDate
      ) {
        return recoverableError(`Invalid calendar date "${resolvedDate}". Use YYYY-MM-DD.`);
      }

      const caller = requireCallerContext();
      const connStr = getHyperdriveConnectionString();
      await ensureOrgHasSalesData(connStr, caller.orgId);

      try {
        const result = await forTenant(connStr, caller, async (client) => {
          return createOrderInTx(client, caller.orgId, {
            customerId,
            orderDate: resolvedDate,
            status,
            items,
          });
        });

        if ("error" in result) {
          return recoverableError(result.error);
        }

        const linesText = result.items
          .map(
            (i) =>
              `- ${i.productName} (${i.sku}): ${i.quantity} × ${i.unitPrice} = ${i.lineTotal}`
          )
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `Created order ${result.orderId} for ${result.customerName} (${result.orderDate}, ${result.status}). Total: ${result.orderTotal}\n${linesText}`,
            },
          ],
          structuredContent: { ...result },
        };
      } catch (err) {
        return recoverableError(sanitizeDbError(err).message);
      }
    }
  );

  return server;
}

async function createOrderInTx(
  client: Client,
  orgId: string,
  input: {
    customerId: string;
    orderDate: string;
    status: "pending" | "fulfilled";
    items: Array<{ productId: string; quantity: number }>;
  }
): Promise<
  | { error: string }
  | {
      organizationId: string;
      orderId: string;
      customerId: string;
      customerName: string;
      orderDate: string;
      status: string;
      items: Array<{
        productId: string;
        sku: string;
        productName: string;
        quantity: number;
        unitPrice: number;
        lineTotal: number;
      }>;
      orderTotal: number;
    }
> {
  const customerRes = await client.query<{ customer_id: string; name: string }>(
    CREATE_ORDER_CHECK_CUSTOMER_SQL,
    [orgId, input.customerId]
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    // Identical error for missing or cross-tenant customer IDs (Lesson 19.10).
    return { error: `Not found: customer "${input.customerId}" was not found.` };
  }

  const productIds = input.items.map((i) => i.productId);
  const productsRes = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: number;
  }>(CREATE_ORDER_CHECK_PRODUCTS_SQL, [orgId, productIds]);

  const productMap = new Map(productsRes.rows.map((p) => [p.product_id, p]));
  for (const item of input.items) {
    if (!productMap.has(item.productId)) {
      return { error: `Not found: product "${item.productId}" was not found.` };
    }
  }

  const orderId = `ord_${crypto.randomUUID().slice(0, 8)}`;
  await client.query(CREATE_ORDER_INSERT_ORDER_SQL, [
    orgId,
    orderId,
    customer.customer_id,
    input.orderDate,
    input.status,
  ]);

  const createdItems: Array<{
    productId: string;
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }> = [];
  let orderTotal = 0;

  for (const item of input.items) {
    const prod = productMap.get(item.productId)!;
    const lineTotal = Math.round(item.quantity * prod.catalog_price * 100) / 100;
    orderTotal = Math.round((orderTotal + lineTotal) * 100) / 100;

    await client.query(CREATE_ORDER_INSERT_ITEM_SQL, [
      orgId,
      orderId,
      prod.product_id,
      item.quantity,
      prod.catalog_price,
    ]);

    createdItems.push({
      productId: prod.product_id,
      sku: prod.sku,
      productName: prod.name,
      quantity: item.quantity,
      unitPrice: prod.catalog_price,
      lineTotal,
    });
  }

  return {
    organizationId: orgId,
    orderId,
    customerId: customer.customer_id,
    customerName: customer.name,
    orderDate: input.orderDate,
    status: input.status,
    items: createdItems,
    orderTotal,
  };
}
