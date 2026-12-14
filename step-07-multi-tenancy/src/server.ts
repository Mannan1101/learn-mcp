import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import {
  createCompanyInvitation,
  listUserCompanies,
  removeCompanyMember,
} from "./auth";
import {
  copyDemoSalesToOrg,
  forTenant,
  resolveTenantConnectionString,
  sanitizeDbError,
} from "./db";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_SQL,
  COMPARE_SQL,
  CREATE_ORDER_CHECK_CUSTOMER_SQL,
  CREATE_ORDER_CHECK_PRODUCTS_SQL,
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  CURRENCY_CODES,
  DESIGN_COMPARISONS,
  GET_COMPANY_SETTINGS_SQL,
  GET_ORDER_ITEMS_SQL,
  GET_ORDER_SQL,
  LIST_ORDERS_SQL,
  ORDER_STATUSES,
  SUMMARY_BY_GROUP_SQL,
  SUMMARY_GROUP_BY,
  SUMMARY_TOTALS_SQL,
  TOOL_BUSINESS_QUERIES,
  UPSERT_COMPANY_SETTINGS_SQL,
} from "./queries";
import {
  isCompanyAdmin,
  requireTenantContext,
  tenantKey,
  type TenantContext,
} from "./tenant";

export { BUSINESS_QUESTIONS, DESIGN_COMPARISONS, TOOL_BUSINESS_QUERIES };

const SERVER_INFO = {
  name: "learn-mcp-step-07",
  version: "0.1.0",
} as const;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const describeSchemaInputSchema = z
  .object({
    includeStaging: z
      .boolean()
      .default(true)
      .describe(
        "Whether to include the staging.flat_sales table alongside the normalized 3NF tables."
      ),
  })
  .strict();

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

const answerBusinessQuestionInputSchema = z
  .object({
    question: z
      .enum(BUSINESS_QUESTIONS)
      .describe(
        "Which fixed, reviewed business question to run against your company's normalized Neon tables."
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(12)
      .describe("Maximum number of rows to return (1-50, default 12)."),
  })
  .strict();

const answerBusinessQuestionOutputSchema = z.object({
  question: z.enum(BUSINESS_QUESTIONS),
  organizationId: z.string(),
  rowCount: z.number().int(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const compareDesignsInputSchema = z
  .object({
    comparison: z
      .enum(DESIGN_COMPARISONS)
      .describe(
        "Which anomaly comparison to run between staging.flat_sales and the normalized 3NF tables."
      ),
  })
  .strict();

const compareDesignsOutputSchema = z.object({
  comparison: z.enum(DESIGN_COMPARISONS),
  organizationId: z.string(),
  flatResult: z.array(z.record(z.string(), z.unknown())),
  normalizedResult: z.array(z.record(z.string(), z.unknown())),
  anomalyExplanation: z.string(),
});

const listOrdersInputSchema = z
  .object({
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
      .describe("Optional product_id filter (e.g. SKU-RICE5)."),
    startDate: z
      .string()
      .regex(DATE_REGEX, "startDate must use YYYY-MM-DD format")
      .optional(),
    endDate: z
      .string()
      .regex(DATE_REGEX, "endDate must use YYYY-MM-DD format")
      .optional(),
    limit: z.number().int().min(1).max(25).default(10),
    cursor: z.string().max(256).optional(),
  })
  .strict();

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

const getOrderInputSchema = z
  .object({
    orderId: z
      .string()
      .trim()
      .min(1, "orderId is required")
      .max(64)
      .describe("The order ID to look up within your company (e.g. ord_1001)."),
  })
  .strict();

const getOrderOutputSchema = z.object({
  organizationId: z.string(),
  orderId: z.string(),
  orderDate: z.string(),
  status: z.string(),
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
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

const getSalesSummaryInputSchema = z
  .object({
    groupBy: z.enum(SUMMARY_GROUP_BY).default("month"),
    status: z.enum(["fulfilled", "pending", "cancelled", "all"]).default("fulfilled"),
    startDate: z.string().regex(DATE_REGEX).optional(),
    endDate: z.string().regex(DATE_REGEX).optional(),
    limit: z.number().int().min(1).max(25).default(12),
  })
  .strict();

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

const createOrderInputSchema = z
  .object({
    customerId: z.string().trim().min(1).max(64),
    orderDate: z.string().regex(DATE_REGEX).optional(),
    status: z.enum(["pending", "fulfilled"]).default("pending"),
    items: z
      .array(
        z
          .object({
            productId: z.string().trim().min(1).max(64),
            quantity: z.number().int().min(1).max(10000),
          })
          .strict()
      )
      .min(1)
      .max(25),
  })
  .strict();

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

const emptyInputSchema = z.object({}).strict();

const listMyCompaniesOutputSchema = z.object({
  activeOrganizationId: z.string(),
  note: z.string(),
  companies: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      role: z.string(),
      tier: z.enum(["shared", "dedicated"]),
      isCurrentTokenCompany: z.boolean(),
    })
  ),
});

const companySettingsOutputSchema = z.object({
  organizationId: z.string(),
  currency: z.enum(CURRENCY_CODES),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  highValueOrderThreshold: z.number(),
  cacheSource: z.enum(["kv_cache", "database"]),
});

const updateCompanySettingsInputSchema = z
  .object({
    currency: z.enum(CURRENCY_CODES).optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    highValueOrderThreshold: z.number().min(0).max(100000000).optional(),
  })
  .strict();

const inviteMemberInputSchema = z
  .object({
    email: z.string().trim().email().max(160),
    role: z.enum(["member", "admin"]).default("member"),
  })
  .strict();

const inviteMemberOutputSchema = z.object({
  organizationId: z.string(),
  invitationId: z.string(),
  email: z.string(),
  role: z.string(),
  expiresAt: z.string(),
  acceptUrlPath: z.string(),
});

const removeMemberInputSchema = z
  .object({
    email: z.string().trim().email().max(160),
  })
  .strict();

const removeMemberOutputSchema = z.object({
  organizationId: z.string(),
  removedEmail: z.string(),
});

interface CachedCompanySettings {
  currency: (typeof CURRENCY_CODES)[number];
  fiscalYearStartMonth: number;
  highValueOrderThreshold: number;
}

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

async function ensureOrgHasSalesData(ctx: TenantContext): Promise<void> {
  const connStr = resolveTenantConnectionString(env, ctx);
  await copyDemoSalesToOrg(connStr, ctx.orgId);
}

async function readCompanySettingsFromDb(
  ctx: TenantContext
): Promise<CachedCompanySettings> {
  return forTenant(env, ctx, async (client) => {
    const existing = await client.query<{
      currency: string;
      fiscal_year_start_month: number;
      high_value_order_threshold: number;
    }>(GET_COMPANY_SETTINGS_SQL, [ctx.orgId]);

    if (existing.rows[0]) {
      const row = existing.rows[0];
      return {
        currency: row.currency as CachedCompanySettings["currency"],
        fiscalYearStartMonth: row.fiscal_year_start_month,
        highValueOrderThreshold: row.high_value_order_threshold,
      };
    }

    const inserted = await client.query<{
      currency: string;
      fiscal_year_start_month: number;
      high_value_order_threshold: number;
    }>(UPSERT_COMPANY_SETTINGS_SQL, [ctx.orgId, "PKR", 7, 50000]);

    const row = inserted.rows[0]!;
    return {
      currency: row.currency as CachedCompanySettings["currency"],
      fiscalYearStartMonth: row.fiscal_year_start_month,
      highValueOrderThreshold: row.high_value_order_threshold,
    };
  });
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

export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  // Tenant-scoped resource: returns only the verified token's company profile & settings.
  server.registerResource(
    "company_profile",
    "stockroom://company/profile",
    {
      title: "Current Company Profile & Settings",
      description:
        "Verified company metadata and settings for the connected tenant token.",
      mimeType: "application/json",
    },
    async () => {
      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);
      const settings = await readCompanySettingsFromDb(ctx);
      const companies = await listUserCompanies(env.AUTH_DB, ctx.userId);
      const current = companies.find((c) => c.id === ctx.orgId);

      const payload = {
        organizationId: ctx.orgId,
        name: current?.name ?? ctx.orgId,
        role: ctx.role,
        tier: ctx.tier,
        settings,
      };

      return {
        contents: [
          {
            uri: "stockroom://company/profile",
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect the tables, columns, primary keys, and foreign keys of Stockroom's Neon Postgres database for your company's tenant tier. Never takes a company or user ID.",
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
      const ctx = requireTenantContext();
      const targetTables = includeStaging
        ? [
            { schema: "public", table: "categories" },
            { schema: "public", table: "customers" },
            { schema: "public", table: "products" },
            { schema: "public", table: "orders" },
            { schema: "public", table: "order_items" },
            { schema: "public", table: "company_settings" },
            { schema: "staging", table: "flat_sales" },
          ]
        : [
            { schema: "public", table: "categories" },
            { schema: "public", table: "customers" },
            { schema: "public", table: "products" },
            { schema: "public", table: "orders" },
            { schema: "public", table: "order_items" },
            { schema: "public", table: "company_settings" },
          ];

      const result = await forTenant(env, ctx, async (client) => {
        const tableNames = [
          "categories",
          "customers",
          "products",
          "orders",
          "order_items",
          "company_settings",
        ];
        const [columnsRes, pkRes, fkRes] = await Promise.all([
          client.query<{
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
            [tableNames]
          ),
          client.query<{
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
            [tableNames]
          ),
          client.query<{
            table_schema: string;
            table_name: string;
            constraint_name: string;
            column_name: string;
            ref_table: string;
            ref_column: string;
          }>(
            `SELECT tc.table_schema, tc.table_name, tc.constraint_name,
                    kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_column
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
            [tableNames]
          ),
        ]);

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
            if (!entry.columns.includes(row.column_name)) entry.columns.push(row.column_name);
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
        "Multi-tenant isolation: shared companies use Neon shared tables + FORCE ROW LEVEL SECURITY; enterprise companies route through a dedicated Hyperdrive config and Neon database.",
        "Tenant context { orgId, userId, role, tier } is resolved live from D1 per request using the verified OAuth token only.",
        "KV caches company settings under tenantKey(ctx, 'settings') = org:<orgId>:settings.",
      ];

      return {
        content: [
          {
            type: "text",
            text: result
              .map(
                (t) =>
                  `${t.schema}.${t.table} (PK: ${t.primaryKey.join(", ")}) — ${t.columns.map((c) => c.name).join(", ")}`
              )
              .join("\n"),
          },
        ],
        structuredContent: { tables: result, designNotes },
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten fixed, parameterized business questions scoped to your connected company.",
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
      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);
      const spec = BUSINESS_SQL[question];

      const rows = await forTenant(env, ctx, async (client) => {
        const params: unknown[] = spec.usesLimit ? [ctx.orgId, limit] : [ctx.orgId];
        const res = await client.query<Record<string, unknown>>(spec.sql, params);
        return res.rows;
      });

      return {
        content: [
          {
            type: "text",
            text:
              rows.length === 0
                ? `No rows returned for "${question}".`
                : `${question} (${rows.length} row(s)):\n${JSON.stringify(rows, null, 2)}`,
          },
        ],
        structuredContent: {
          question,
          organizationId: ctx.orgId,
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
        "Compare staging.flat_sales against the normalized 3NF tables for your connected company.",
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
      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      const output = await forTenant(env, ctx, async (client) => {
        if (comparison === "customer_cities") {
          const [flat, norm] = await Promise.all([
            client.query<Record<string, unknown>>(COMPARE_SQL.customer_cities_flat, [ctx.orgId]),
            client.query<Record<string, unknown>>(COMPARE_SQL.customer_cities_norm, [ctx.orgId]),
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
            client.query<Record<string, unknown>>(COMPARE_SQL.product_prices_flat, [ctx.orgId]),
            client.query<Record<string, unknown>>(COMPARE_SQL.product_prices_norm, [ctx.orgId]),
          ]);
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "products.catalog_price holds current price while order_items.unit_price preserves historical invoice prices.",
          };
        }
        if (comparison === "total_revenue") {
          const [flat, norm] = await Promise.all([
            client.query<Record<string, unknown>>(COMPARE_SQL.total_revenue_flat, [ctx.orgId]),
            client.query<Record<string, unknown>>(COMPARE_SQL.total_revenue_norm, [ctx.orgId]),
          ]);
          return {
            flatResult: flat.rows,
            normalizedResult: norm.rows,
            anomalyExplanation:
              "1NF multi-product cells combine products in staging.flat_sales; normalized order_items resolves per-product revenue cleanly.",
          };
        }

        const [flat, norm] = await Promise.all([
          client.query<Record<string, unknown>>(COMPARE_SQL.order_line_count_flat, [ctx.orgId]),
          client.query<Record<string, unknown>>(COMPARE_SQL.order_line_count_norm, [ctx.orgId]),
        ]);
        return {
          flatResult: flat.rows,
          normalizedResult: norm.rows,
          anomalyExplanation:
            "Every multi-product cell in staging.flat_sales expands into atomic rows in order_items.",
        };
      });

      return {
        content: [
          {
            type: "text",
            text: `${comparison}: Flat=${JSON.stringify(output.flatResult)} Normalized=${JSON.stringify(output.normalizedResult)}`,
          },
        ],
        structuredContent: {
          comparison,
          organizationId: ctx.orgId,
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
        "List orders for your connected company with optional filters and cursor pagination.",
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
            "Invalid pagination cursor. Omit cursor to start from the first page."
          );
        }
      }

      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      const pageRows = await forTenant(env, ctx, async (client) => {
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
          ctx.orgId,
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

      return {
        content: [
          {
            type: "text",
            text:
              orders.length === 0
                ? "No orders matched those filters."
                : `Showing ${orders.length} order(s) for company ${ctx.orgId}${hasMore ? " (more available via nextCursor)" : ""}:\n` +
                  orders
                    .map(
                      (o) =>
                        `- ${o.orderId} (${o.orderDate}, ${o.status}): ${o.customerName} — ${o.itemCount} item(s), total ${o.orderTotal}`
                    )
                    .join("\n"),
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          orders,
          hasMore,
          nextCursor,
        },
      };
    }
  );

  server.registerTool(
    "get_order",
    {
      title: "Get Order by ID",
      description:
        "Retrieve one order and its line items by orderId within your connected company. Returns the same 'Not found' message if an order does not exist or belongs to another company.",
      inputSchema: getOrderInputSchema,
      outputSchema: getOrderOutputSchema,
      annotations: {
        title: "Get Order by ID",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ orderId }) => {
      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      const found = await forTenant(env, ctx, async (client) => {
        const orderRes = await client.query<{
          order_id: string;
          order_date: string;
          status: string;
          customer_id: string;
          customer_name: string;
          customer_city: string;
        }>(GET_ORDER_SQL, [ctx.orgId, orderId]);

        const order = orderRes.rows[0];
        if (!order) return null;

        const itemsRes = await client.query<{
          product_id: string;
          sku: string;
          product_name: string;
          quantity: number;
          unit_price: number;
          line_total: number;
        }>(GET_ORDER_ITEMS_SQL, [ctx.orgId, orderId]);

        return { order, items: itemsRes.rows };
      });

      if (!found) {
        return recoverableError(`Not found: order "${orderId}" was not found.`);
      }

      const items = found.items.map((i) => ({
        productId: i.product_id,
        sku: i.sku,
        productName: i.product_name,
        quantity: i.quantity,
        unitPrice: i.unit_price,
        lineTotal: i.line_total,
      }));
      const orderTotal =
        Math.round(items.reduce((acc, item) => acc + item.lineTotal, 0) * 100) / 100;

      return {
        content: [
          {
            type: "text",
            text: `Order ${found.order.order_id} (${found.order.order_date}, ${found.order.status}) — ${found.order.customer_name}, total ${orderTotal}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          orderId: found.order.order_id,
          orderDate: found.order.order_date,
          status: found.order.status,
          customerId: found.order.customer_id,
          customerName: found.order.customer_name,
          customerCity: found.order.customer_city,
          items,
          orderTotal,
        },
      };
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize your connected company's revenue, order counts, and units sold grouped by month, product, or customer.",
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

      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      const { totals, groups } = await forTenant(env, ctx, async (client) => {
        const [totalsRes, groupsRes] = await Promise.all([
          client.query<{ order_count: number; units_sold: number; revenue: number }>(
            SUMMARY_TOTALS_SQL,
            [ctx.orgId, status, startDate ?? null, endDate ?? null]
          ),
          client.query<Record<string, unknown>>(SUMMARY_BY_GROUP_SQL[groupBy], [
            ctx.orgId,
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

      return {
        content: [
          {
            type: "text",
            text: `Summary by ${groupBy} (${status}): ${totals.orderCount} orders, ${totals.unitsSold} units, revenue ${totals.revenue}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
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
        "Create a new order for a customer belonging to your connected company in a single database transaction.",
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
      const seen = new Set<string>();
      for (const item of items) {
        if (seen.has(item.productId)) {
          return recoverableError(`Duplicate productId "${item.productId}" in items.`);
        }
        seen.add(item.productId);
      }

      const resolvedDate = orderDate ?? new Date().toISOString().slice(0, 10);
      const parsedDate = new Date(`${resolvedDate}T00:00:00Z`);
      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== resolvedDate
      ) {
        return recoverableError(`Invalid calendar date "${resolvedDate}". Use YYYY-MM-DD.`);
      }

      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      try {
        const result = await forTenant(env, ctx, async (client) =>
          createOrderInTx(client, ctx.orgId, {
            customerId,
            orderDate: resolvedDate,
            status,
            items,
          })
        );
        if ("error" in result) {
          return recoverableError(result.error);
        }

        return {
          content: [
            {
              type: "text",
              text: `Created order ${result.orderId} for ${result.customerName} (${result.orderDate}, ${result.status}). Total: ${result.orderTotal}.`,
            },
          ],
          structuredContent: { ...result },
        };
      } catch (err) {
        return recoverableError(sanitizeDbError(err).message);
      }
    }
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all companies the signed-in user belongs to and highlight the company active for this connection. To work in a different company, reconnect and select that company during OAuth consent.",
      inputSchema: emptyInputSchema,
      outputSchema: listMyCompaniesOutputSchema,
      annotations: {
        title: "List My Companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      const rows = await listUserCompanies(env.AUTH_DB, ctx.userId);
      const companies = rows.map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        role: c.role,
        tier: c.tier,
        isCurrentTokenCompany: c.id === ctx.orgId,
      }));
      const note =
        "This connection token speaks for one company only. To work in another company, reconnect this MCP server and choose that company during sign-in consent.";

      return {
        content: [
          {
            type: "text",
            text:
              companies
                .map(
                  (c) =>
                    `- ${c.name} (${c.id}) [${c.role}, ${c.tier}]${c.isCurrentTokenCompany ? " <- CURRENT" : ""}`
                )
                .join("\n") + `\n\n${note}`,
          },
        ],
        structuredContent: {
          activeOrganizationId: ctx.orgId,
          note,
          companies,
        },
      };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read your connected company's currency, fiscal year start month, and high-value order threshold (cached in Workers KV per company and stored in Neon with RLS).",
      inputSchema: emptyInputSchema,
      outputSchema: companySettingsOutputSchema,
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      const kvKey = tenantKey(ctx, "settings");
      const cached = await env.SETTINGS_KV.get<CachedCompanySettings>(kvKey, "json");
      if (cached) {
        return {
          content: [
            {
              type: "text",
              text: `Settings for ${ctx.orgId} (KV cache): currency=${cached.currency}, fiscalYearStartMonth=${cached.fiscalYearStartMonth}, highValueOrderThreshold=${cached.highValueOrderThreshold}.`,
            },
          ],
          structuredContent: {
            organizationId: ctx.orgId,
            ...cached,
            cacheSource: "kv_cache" as const,
          },
        };
      }

      const fresh = await readCompanySettingsFromDb(ctx);
      await env.SETTINGS_KV.put(kvKey, JSON.stringify(fresh), { expirationTtl: 300 });

      return {
        content: [
          {
            type: "text",
            text: `Settings for ${ctx.orgId} (database): currency=${fresh.currency}, fiscalYearStartMonth=${fresh.fiscalYearStartMonth}, highValueOrderThreshold=${fresh.highValueOrderThreshold}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          ...fresh,
          cacheSource: "database" as const,
        },
      };
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings (Admin Only)",
      description:
        "Update currency, fiscalYearStartMonth, or highValueOrderThreshold for your connected company. Requires admin role; clears the company's KV cache entry.",
      inputSchema: updateCompanySettingsInputSchema,
      outputSchema: companySettingsOutputSchema,
      annotations: {
        title: "Update Company Settings (Admin Only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStartMonth, highValueOrderThreshold }) => {
      const ctx = requireTenantContext();
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may update company settings (current role: "${ctx.role}").`
        );
      }

      if (
        currency === undefined &&
        fiscalYearStartMonth === undefined &&
        highValueOrderThreshold === undefined
      ) {
        return recoverableError(
          "Provide at least one setting to update: currency, fiscalYearStartMonth, or highValueOrderThreshold."
        );
      }

      const current = await readCompanySettingsFromDb(ctx);
      const next: CachedCompanySettings = {
        currency: currency ?? current.currency,
        fiscalYearStartMonth: fiscalYearStartMonth ?? current.fiscalYearStartMonth,
        highValueOrderThreshold:
          highValueOrderThreshold ?? current.highValueOrderThreshold,
      };

      const saved = await forTenant(env, ctx, async (client) => {
        const res = await client.query<{
          currency: string;
          fiscal_year_start_month: number;
          high_value_order_threshold: number;
        }>(UPSERT_COMPANY_SETTINGS_SQL, [
          ctx.orgId,
          next.currency,
          next.fiscalYearStartMonth,
          next.highValueOrderThreshold,
        ]);
        const row = res.rows[0]!;
        return {
          currency: row.currency as CachedCompanySettings["currency"],
          fiscalYearStartMonth: row.fiscal_year_start_month,
          highValueOrderThreshold: row.high_value_order_threshold,
        };
      });

      await env.SETTINGS_KV.delete(tenantKey(ctx, "settings"));

      return {
        content: [
          {
            type: "text",
            text: `Updated settings for ${ctx.orgId}: currency=${saved.currency}, fiscalYearStartMonth=${saved.fiscalYearStartMonth}, highValueOrderThreshold=${saved.highValueOrderThreshold}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          ...saved,
          cacheSource: "database" as const,
        },
      };
    }
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Member (Admin Only)",
      description:
        "Create a pending organization invitation for an email address in your connected company. Requires admin role. No email is sent; the invitee accepts on /accept-invite with a matching verified email.",
      inputSchema: inviteMemberInputSchema,
      outputSchema: inviteMemberOutputSchema,
      annotations: {
        title: "Invite Member (Admin Only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const ctx = requireTenantContext();
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may invite members (current role: "${ctx.role}").`
        );
      }

      const created = await createCompanyInvitation(env.AUTH_DB, {
        orgId: ctx.orgId,
        inviterId: ctx.userId,
        email,
        role,
      });

      if (!created.ok) {
        return recoverableError(created.error);
      }

      return {
        content: [
          {
            type: "text",
            text: `Created invitation ${created.invitationId} for ${created.email} (${created.role}). Have them sign in with a verified matching email at /accept-invite before ${created.expiresAt}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          invitationId: created.invitationId,
          email: created.email,
          role: created.role,
          expiresAt: created.expiresAt,
          acceptUrlPath: "/accept-invite",
        },
      };
    }
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Member (Admin Only)",
      description:
        "Remove a member by email from your connected company. Requires admin role; the removed user immediately loses MCP access on their next request.",
      inputSchema: removeMemberInputSchema,
      outputSchema: removeMemberOutputSchema,
      annotations: {
        title: "Remove Member (Admin Only)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const ctx = requireTenantContext();
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may remove members (current role: "${ctx.role}").`
        );
      }

      const removed = await removeCompanyMember(env.AUTH_DB, {
        orgId: ctx.orgId,
        actingUserId: ctx.userId,
        email,
      });

      if (!removed.ok) {
        return recoverableError(removed.error);
      }

      return {
        content: [
          {
            type: "text",
            text: `Removed ${removed.email} from company ${ctx.orgId}. Their access is revoked immediately on the next request.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          removedEmail: removed.email,
        },
      };
    }
  );

  return server;
}
