import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { CallerContext } from "./auth";
import { copyDemoSalesToOrg, withNeonClient } from "./db";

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

const SERVER_INFO = {
  name: "learn-mcp-step-05",
  version: "0.1.0",
} as const;

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "repeat_customers",
  "price_changes_preserved",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "product_prices",
  "total_revenue",
  "order_line_count",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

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
      "Which fixed, reviewed business question to run against your company's normalized 3NF sales tables: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_status_breakdown, average_order_value, repeat_customers, price_changes_preserved, or recent_orders."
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
      "Which anomaly comparison to run between staging.flat_sales and the normalized 3NF tables: customer_cities, product_prices, total_revenue, or order_line_count."
    ),
});

const compareDesignsOutputSchema = z.object({
  comparison: z.enum(DESIGN_COMPARISONS),
  organizationId: z.string(),
  flatResult: z.array(z.record(z.string(), z.unknown())),
  normalizedResult: z.array(z.record(z.string(), z.unknown())),
  anomalyExplanation: z.string(),
});

const BUSINESS_SQL: Record<BusinessQuestion, { sql: string; usesLimit: boolean }> = {
  monthly_revenue: {
    usesLimit: true,
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM orders o
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY 1
          ORDER BY 1 DESC
          LIMIT $2`,
  },
  top_products: {
    usesLimit: true,
    sql: `SELECT p.sku, p.name AS product_name, c.name AS category,
                 SUM(oi.quantity)::int AS units_sold,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE o.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY p.sku, p.name, c.name
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  best_customers: {
    usesLimit: true,
    sql: `SELECT cu.customer_id, cu.name AS customer_name, cu.city,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spent
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.customer_id, cu.name, cu.city
          ORDER BY total_spent DESC
          LIMIT $2`,
  },
  revenue_by_category: {
    usesLimit: true,
    sql: `SELECT c.name AS category, c.tax_rate::float8 AS tax_rate,
                 SUM(oi.quantity)::int AS units_sold,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM categories c
          JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
          JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          WHERE c.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY c.name, c.tax_rate
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  revenue_by_city: {
    usesLimit: true,
    sql: `SELECT cu.city,
                 COUNT(DISTINCT cu.customer_id)::int AS customers,
                 COUNT(DISTINCT o.order_id)::int AS orders,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.city
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  order_status_breakdown: {
    usesLimit: false,
    sql: `SELECT o.status,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS gross_value
          FROM orders o
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.status
          ORDER BY order_count DESC`,
  },
  average_order_value: {
    usesLimit: false,
    sql: `SELECT COUNT(*)::int AS fulfilled_orders,
                 ROUND(AVG(order_total), 2)::float8 AS avg_order_value,
                 ROUND(MIN(order_total), 2)::float8 AS min_order_value,
                 ROUND(MAX(order_total), 2)::float8 AS max_order_value
          FROM (
            SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
            FROM orders o
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1 AND o.status = 'fulfilled'
            GROUP BY o.order_id
          ) totals`,
  },
  repeat_customers: {
    usesLimit: true,
    sql: `SELECT cu.customer_id, cu.name, cu.city,
                 COUNT(DISTINCT o.order_id)::int AS fulfilled_orders
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.customer_id, cu.name, cu.city
          HAVING COUNT(DISTINCT o.order_id) > 1
          ORDER BY fulfilled_orders DESC, cu.name ASC
          LIMIT $2`,
  },
  price_changes_preserved: {
    usesLimit: true,
    sql: `SELECT p.sku, p.name AS product_name,
                 p.catalog_price::float8 AS current_catalog_price,
                 oi.unit_price::float8 AS historical_sale_price,
                 o.order_id, o.order_date::text AS order_date
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1 AND oi.unit_price <> p.catalog_price
          ORDER BY o.order_date ASC
          LIMIT $2`,
  },
  recent_orders: {
    usesLimit: true,
    sql: `SELECT o.order_id, o.order_date::text AS order_date, o.status,
                 cu.name AS customer_name, cu.city,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
          FROM orders o
          JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.order_id, o.order_date, o.status, cu.name, cu.city
          ORDER BY o.order_date DESC, o.order_id DESC
          LIMIT $2`,
  },
};

/**
 * Seed the user's company on first read if they don't have sales rows yet,
 * keeping each company isolated by org_id in every query.
 */
async function ensureOrgHasSalesData(
  client: Parameters<Parameters<typeof withNeonClient>[1]>[0],
  orgId: string
): Promise<void> {
  const existing = await client.query<{ cnt: number }>(
    "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1",
    [orgId]
  );
  if ((existing.rows[0]?.cnt ?? 0) === 0) {
    await copyDemoSalesToOrg(client, orgId);
  }
}

export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect the tables, columns, primary keys, and composite foreign keys of Stockroom's Neon Postgres sales database (3NF tables and optional staging.flat_sales). Does not return sample rows. Use this when asked to explain the database schema or normal forms.",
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
      requireCallerContext();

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

      const result = await withNeonClient(env.DATABASE_URL, async (client) => {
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

        const tables = targetTables.map(({ schema, table }) => {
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

        return tables;
      });

      const designNotes = [
        "1NF: Exploded comma-separated product lists in staging.flat_sales into atomic rows.",
        "2NF: Split order headers (orders) and product catalog fields (products) out of the composite key (org_id, order_id, product_id).",
        "3NF: Moved customer attributes into customers and category tax_rate into categories to remove transitive dependencies.",
        "Copy on purpose: order_items.unit_price retains the historical sale price so catalog price updates never alter past invoices.",
        "Tenant keys: Every table includes org_id in its primary key and every foreign key includes org_id.",
      ];

      const summary = result
        .map(
          (t) =>
            `${t.schema}.${t.table} (PK: ${t.primaryKey.join(", ") || "none"}) — ${t.columns.map((c) => c.name).join(", ")}`
        )
        .join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          tables: result,
          designNotes,
        },
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten fixed, parameterized business questions (monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_status_breakdown, average_order_value, repeat_customers, price_changes_preserved, recent_orders) from the signed-in company's normalized 3NF Neon tables.",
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
      const spec = BUSINESS_SQL[question];

      const rows = await withNeonClient(env.DATABASE_URL, async (client) => {
        await ensureOrgHasSalesData(client, caller.orgId);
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
        "Compare the messy staging.flat_sales spreadsheet against the normalized 3NF tables on customer_cities, product_prices, total_revenue, or order_line_count, highlighting the exact anomalies fixed by 1NF, 2NF, and 3NF.",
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

      const output = await withNeonClient(env.DATABASE_URL, async (client) => {
        await ensureOrgHasSalesData(client, caller.orgId);

        if (comparison === "customer_cities") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT customer_id, customer_name,
                    array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities_in_flat_table,
                    COUNT(*)::int AS spreadsheet_rows
             FROM staging.flat_sales
             WHERE org_id = $1
             GROUP BY customer_id, customer_name
             HAVING COUNT(DISTINCT customer_city) > 1`,
            [caller.orgId]
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT customer_id, name AS customer_name, city AS single_canonical_city
             FROM customers
             WHERE org_id = $1 AND customer_id = 'cust_kf'`,
            [caller.orgId]
          );
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "Update anomaly in staging.flat_sales: Karachi Foods had its city stored on every order row ('Karachi' on some rows and 'Karachi South' on others). In 3NF, city lives once in customers.",
          };
        }

        if (comparison === "product_prices") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT product_codes, product_names,
                    array_agg(DISTINCT unit_price::float8 ORDER BY unit_price::float8) AS prices_found
             FROM staging.flat_sales
             WHERE org_id = $1 AND product_codes = 'SKU-RICE5'
             GROUP BY product_codes, product_names`,
            [caller.orgId]
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT p.sku, p.name, p.catalog_price::float8 AS current_catalog_price,
                    array_agg(DISTINCT oi.unit_price::float8 ORDER BY oi.unit_price::float8) AS historical_order_prices
             FROM products p
             JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
             WHERE p.org_id = $1 AND p.sku = 'SKU-RICE5'
             GROUP BY p.sku, p.name, p.catalog_price`,
            [caller.orgId]
          );
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "Price drift vs copy on purpose: staging.flat_sales mixes current price and historical prices in one flat column. In 3NF, products.catalog_price holds one current price while order_items.unit_price intentionally preserves the price paid at order time.",
          };
        }

        if (comparison === "total_revenue") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT ROUND(SUM(unit_price * quantity), 2)::float8 AS flat_fulfilled_revenue,
                    COUNT(*)::int AS flat_rows
             FROM staging.flat_sales
             WHERE org_id = $1 AND order_status = 'fulfilled'`,
            [caller.orgId]
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS normalized_fulfilled_revenue,
                    COUNT(*)::int AS normalized_line_items
             FROM orders o
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status = 'fulfilled'`,
            [caller.orgId]
          );
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "1NF multi-product cells (ord_1005 and ord_1014) pack two products into one flat row with a combined unit_price, making per-product revenue impossible to aggregate cleanly from staging.flat_sales without first normalizing to 1NF.",
          };
        }

        const flat = await client.query<Record<string, unknown>>(
          `SELECT COUNT(*)::int AS flat_row_count,
                  COUNT(*) FILTER (WHERE product_codes LIKE '%,%')::int AS multi_product_rows
           FROM staging.flat_sales
           WHERE org_id = $1`,
          [caller.orgId]
        );
        const norm = await client.query<Record<string, unknown>>(
          `SELECT COUNT(*)::int AS normalized_order_item_count
           FROM order_items
           WHERE org_id = $1`,
          [caller.orgId]
        );
        return {
          flatResult: flat.rows,
          normalizedResult: norm.rows,
          anomalyExplanation:
            "Every multi-product cell in staging.flat_sales (2 rows) expands into 2 atomic rows in order_items, giving 26 atomic line items from 24 spreadsheet rows.",
        };
      });

      const text =
        `${comparison} comparison:\n` +
        `Flat (staging.flat_sales): ${JSON.stringify(output.flatResult)}\n` +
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

  return server;
}
