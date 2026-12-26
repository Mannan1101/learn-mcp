import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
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
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  embedTexts,
  formatPgVector,
} from "./embeddings";
import {
  embedAndStoreCompanyKnowledge,
  resolveExpectedEmbedModel,
  splitPolicyIntoPassages,
  type PolicyProfile,
} from "./policies-seed";
import {
  ORDERS_TABLE_HTML,
  ORDER_FORM_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
} from "./generated/widgets";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_SQL,
  COMPARE_SQL,
  CREATE_ORDER_CHECK_CUSTOMER_SQL,
  CREATE_ORDER_CHECK_DRAFT_SQL,
  CREATE_ORDER_CHECK_PRODUCTS_SQL,
  CREATE_ORDER_INSERT_ITEM_SQL,
  CREATE_ORDER_INSERT_ORDER_SQL,
  CURRENCY_CODES,
  DELETE_POLICY_PASSAGES_SQL,
  DESIGN_COMPARISONS,
  FIND_PRODUCTS_HYBRID_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_ORDER_ITEMS_SQL,
  GET_ORDER_SQL,
  GET_SALES_REPORT_STATUS_SQL,
  GET_USER_IMPORT_STATUS_SQL,
  INIT_SALES_REPORT_SQL,
  INSERT_IMPORT_SQL,
  INSERT_POLICY_PASSAGE_SQL,
  LIST_FORM_CUSTOMERS_SQL,
  LIST_FORM_PRODUCTS_SQL,
  LIST_IMPORT_ROW_ERRORS_SQL,
  LIST_ORDERS_SQL,
  ORDER_STATUSES,
  SEARCH_SALES_POLICY_SQL,
  SUMMARY_BY_GROUP_SQL,
  SUMMARY_GROUP_BY,
  SUMMARY_TOTALS_SQL,
  TOOL_BUSINESS_QUERIES,
  UPSERT_COMPANY_SETTINGS_SQL,
  UPSERT_POLICY_DOCUMENT_SQL,
} from "./queries";
import {
  BATCH_ROW_SIZE,
  ORDER_IMPORT_QUEUE_NAME,
  canImportOrders,
  chunkOrderRows,
  parseOrderCsv,
  type OrderImportMessage,
} from "./queues";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  mapDbStatusToMcpTaskStatus,
  resolveReportDateRange,
} from "./report-workflow";
import {
  cancelOwnedTask,
  formatMcpTask,
  updateOwnedTaskInput,
  type SalesReportRow,
} from "./tasks";
import {
  COMPANY_PLAYBOOK_URI,
  buildCompanyPlaybookSkillEntry,
  createSkillsExtension,
  readCompanyPlaybook,
  upsertCompanyPlaybook,
} from "./skills";
import {
  createTenantEnvelope,
  isCompanyAdmin,
  requireTenantContext,
  tenantKey,
  type TenantContext,
} from "./tenant";
import {
  EVENT_DEFINITIONS,
  enqueueCommittedOutboxEvents,
  listCompanyRecentEvents,
  pollUserEvents,
  recordOrderEventsInOutboxTx,
  subscribeUserToEvents,
} from "./events";
import {
  RATE_LIMIT_MAX_WRITES,
  getUserStateStub,
  type DraftOrder,
  type StockroomEventType,
} from "./user-state";

export { BUSINESS_QUESTIONS, DESIGN_COMPARISONS, TOOL_BUSINESS_QUERIES };

const SERVER_INFO = {
  name: "learn-mcp-step-15",
  version: "0.1.0",
} as const;

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DOC_ID_REGEX = /^[a-z0-9][a-z0-9_-]{1,62}$/;

const describeSchemaInputSchema = z
  .object({
    includeStaging: z.boolean().default(true),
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
    question: z.enum(BUSINESS_QUESTIONS),
    limit: z.number().int().min(1).max(50).default(12),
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
    comparison: z.enum(DESIGN_COMPARISONS),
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
    status: z.enum(ORDER_STATUSES).optional(),
    customerId: z.string().trim().min(1).max(64).optional(),
    productId: z.string().trim().min(1).max(64).optional(),
    startDate: z.string().regex(DATE_REGEX).optional(),
    endDate: z.string().regex(DATE_REGEX).optional(),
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
    orderId: z.string().trim().min(1).max(64),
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

const openOrderFormOutputSchema = z.object({
  organizationId: z.string(),
  customers: z.array(
    z.object({
      customerId: z.string(),
      name: z.string(),
      city: z.string(),
    })
  ),
  products: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      catalogPrice: z.number(),
    })
  ),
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

const updateCompanyPlaybookInputSchema = z
  .object({
    salesTarget: z.string().trim().min(3).max(300).optional(),
    productTerms: z.string().trim().min(3).max(400).optional(),
    signOffSteps: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.salesTarget !== undefined ||
      v.productTerms !== undefined ||
      v.signOffSteps !== undefined,
    { message: "Provide at least one field: salesTarget, productTerms, or signOffSteps." }
  );

const companyPlaybookOutputSchema = z.object({
  organizationId: z.string(),
  salesTarget: z.string(),
  productTerms: z.string(),
  signOffSteps: z.string(),
  updatedAt: z.string().nullable(),
  skillUri: z.string(),
  skillDigest: z.string(),
});

const addToDraftInputSchema = z
  .object({
    customerId: z.string().trim().min(1).max(64).optional(),
    orderDate: z.string().regex(DATE_REGEX).optional(),
    status: z.enum(["pending", "fulfilled"]).optional(),
    items: z
      .array(
        z
          .object({
            productId: z.string().trim().min(1).max(64),
            quantity: z.number().int().min(1).max(10000),
          })
          .strict()
      )
      .max(25)
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.customerId !== undefined ||
      v.orderDate !== undefined ||
      v.status !== undefined ||
      (v.items !== undefined && v.items.length > 0),
    { message: "Provide customerId, orderDate, status, or at least one item." }
  );

const draftStateOutputSchema = z.object({
  organizationId: z.string(),
  userId: z.string(),
  objectName: z.string(),
  hasDraft: z.boolean(),
  draft: z
    .object({
      draftId: z.string(),
      customerId: z.string().nullable(),
      orderDate: z.string().nullable(),
      status: z.enum(["pending", "fulfilled"]),
      items: z.array(
        z.object({
          productId: z.string(),
          quantity: z.number().int(),
        })
      ),
      createdAt: z.string(),
      updatedAt: z.string(),
    })
    .nullable(),
  rateLimit: z.object({
    used: z.number().int(),
    limit: z.number().int(),
    remaining: z.number().int(),
    resetAt: z.string(),
  }),
});

const clearDraftOutputSchema = z.object({
  organizationId: z.string(),
  userId: z.string(),
  objectName: z.string(),
  cleared: z.boolean(),
});

const submitDraftInputSchema = z
  .object({
    orderDate: z.string().regex(DATE_REGEX).optional(),
    status: z.enum(["pending", "fulfilled"]).optional(),
  })
  .strict();

const bulkImportOrdersInputSchema = z
  .object({
    csv: z
      .string()
      .trim()
      .min(10, "CSV text is required with header + at least one data row.")
      .max(100_000, "CSV text exceeds the 100 KB tool-text limit."),
  })
  .strict();

const bulkImportOrdersOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  status: z.literal("queued"),
  totalRows: z.number().int(),
  batchCount: z.number().int(),
  queueName: z.string(),
});

const getImportStatusInputSchema = z
  .object({
    importId: z.string().trim().min(4).max(64),
  })
  .strict();

const getImportStatusOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  status: z.enum([
    "queued",
    "processing",
    "completed",
    "completed_with_errors",
    "refused",
  ]),
  finished: z.boolean(),
  totalRows: z.number().int(),
  rowsDone: z.number().int(),
  rowsFailed: z.number().int(),
  refusalReason: z.string().nullable(),
  failuresShown: z.number().int(),
  failuresTruncated: z.boolean(),
  failures: z.array(
    z.object({
      rowNumber: z.number().int(),
      rawSummary: z.string(),
      reason: z.string(),
    })
  ),
});

const startSalesReportInputSchema = z
  .object({
    reportYear: z.number().int().min(2000).max(2100).optional(),
    startDate: z.string().regex(DATE_REGEX, "Use YYYY-MM-DD format.").optional(),
    endDate: z.string().regex(DATE_REGEX, "Use YYYY-MM-DD format.").optional(),
  })
  .strict();

const startSalesReportOutputSchema = z.object({
  organizationId: z.string(),
  runId: z.string(),
  reportYear: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  status: z.string(),
  workflowName: z.string(),
});

const generateSalesReportInputSchema = startSalesReportInputSchema;

const generateSalesReportOutputSchema = z.object({
  organizationId: z.string(),
  taskId: z.string(),
  runId: z.string(),
  reportYear: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  taskStatus: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  dbStatus: z.string(),
  currentStep: z.string(),
  progressPct: z.number().int(),
  statusMessage: z.string(),
  requiresConfirmation: z.boolean(),
  workflowName: z.string(),
  task: z.record(z.string(), z.unknown()),
});

const confirmReportTaskInputSchema = z
  .object({
    taskId: z.string().trim().min(4).max(80),
    confirmed: z.boolean(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

const confirmReportTaskOutputSchema = z.object({
  organizationId: z.string(),
  taskId: z.string(),
  taskStatus: z.string(),
  dbStatus: z.string(),
  progressPct: z.number().int(),
  statusMessage: z.string(),
});

const cancelReportTaskInputSchema = z
  .object({
    taskId: z.string().trim().min(4).max(80),
  })
  .strict();

const cancelReportTaskOutputSchema = z.object({
  organizationId: z.string(),
  taskId: z.string(),
  taskStatus: z.string(),
  dbStatus: z.string(),
  statusMessage: z.string(),
});

const getReportStatusInputSchema = z
  .object({
    runId: z.string().trim().min(4).max(64),
  })
  .strict();

const getReportStatusOutputSchema = z.object({
  organizationId: z.string(),
  runId: z.string(),
  taskId: z.string(),
  reportYear: z.number().int(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  status: z.enum([
    "running",
    "input_required",
    "awaiting_approval",
    "published",
    "refused",
    "failed",
    "cancelled",
  ]),
  taskStatus: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  currentStep: z.string(),
  progressPct: z.number().int(),
  statusMessage: z.string().nullable(),
  workflowRuntimeStatus: z.string().nullable(),
  pagesProcessed: z.number().int(),
  totalOrders: z.number().int(),
  totalUnits: z.number().int(),
  totalRevenue: z.number(),
  approvedByUserId: z.string().nullable(),
  failureReason: z.string().nullable(),
  summary: z.record(z.string(), z.unknown()).nullable(),
});

const approveReportInputSchema = z
  .object({
    runId: z.string().trim().min(4).max(64),
    approved: z.boolean().default(true),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

const subscribeToEventsInputSchema = z
  .object({
    eventTypes: z
      .array(z.enum(["order.created", "sales.threshold_reached"]))
      .min(1)
      .max(2)
      .default(["order.created", "sales.threshold_reached"]),
    modes: z
      .array(z.enum(["poll", "push", "webhook"]))
      .min(1)
      .max(3)
      .default(["poll"]),
    webhookUrl: z.string().trim().url().max(500).optional(),
    monthlyThreshold: z.number().positive().max(100_000_000).optional(),
  })
  .strict();

const subscribeToEventsOutputSchema = z.object({
  organizationId: z.string(),
  userId: z.string(),
  eventTypes: z.array(z.string()),
  modes: z.array(z.string()),
  webhookUrl: z.string().nullable(),
  monthlyThreshold: z.number().nullable(),
  catalog: z.record(z.string(), z.unknown()),
});

const listRecentEventsInputSchema = z
  .object({
    eventType: z.enum(["order.created", "sales.threshold_reached"]).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    ackThroughEventId: z.string().trim().min(4).max(120).optional(),
  })
  .strict();

const listRecentEventsOutputSchema = z.object({
  organizationId: z.string(),
  count: z.number().int(),
  pendingPollCount: z.number().int(),
  events: z.array(
    z.object({
      eventId: z.string(),
      eventType: z.string(),
      organizationId: z.string(),
      createdAt: z.string(),
      publishedAt: z.string().nullable(),
      deliveryAttempts: z.number().int(),
      lastError: z.string().nullable(),
      payload: z.record(z.string(), z.unknown()),
    })
  ),
  pendingSubscriberEvents: z.array(z.record(z.string(), z.unknown())),
  suggestedNextAction: z.string().nullable(),
});

const configureSalesThresholdInputSchema = z
  .object({
    threshold: z
      .number()
      .positive()
      .max(100_000_000)
      .describe("Monthly sales threshold amount (in company currency) that triggers sales.threshold_reached once per month."),
  })
  .strict();

const configureSalesThresholdOutputSchema = z.object({
  organizationId: z.string(),
  threshold: z.number(),
  currency: z.string(),
});

const reactToSalesEventInputSchema = z
  .object({
    month: z
      .string()
      .regex(/^\d{4}-\d{2}$/, "Use YYYY-MM format (e.g. 2026-12).")
      .optional(),
  })
  .strict();

const reactToSalesEventOutputSchema = z.object({
  organizationId: z.string(),
  triggeredFromEventId: z.string().nullable(),
  taskId: z.string(),
  reportYear: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  message: z.string(),
});

const approveReportOutputSchema = z.object({
  organizationId: z.string(),
  runId: z.string(),
  approved: z.boolean(),
  approverUserId: z.string(),
  eventType: z.string(),
});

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

const searchSalesPolicyInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2, "Provide a policy question or topic of at least 2 characters.")
      .max(400)
      .describe("Natural-language policy question (e.g. 'can I give a 15% discount to a new customer?')."),
    maxResults: z.number().int().min(1).max(3).default(3),
  })
  .strict();

const searchSalesPolicyOutputSchema = z.object({
  organizationId: z.string(),
  query: z.string(),
  threshold: z.number(),
  abstained: z.boolean(),
  message: z.string(),
  passages: z.array(
    z.object({
      documentId: z.string(),
      documentTitle: z.string(),
      sourceName: z.string(),
      lineNumber: z.number().int(),
      passageId: z.string(),
      content: z.string(),
      similarity: z.number(),
    })
  ),
});

const findProductsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(300)
      .describe("Product search by meaning or SKU code (e.g. 'something for keeping vaccines cold' or 'SKU-TEA1')."),
    limit: z.number().int().min(1).max(10).default(5),
  })
  .strict();

const findProductsOutputSchema = z.object({
  organizationId: z.string(),
  query: z.string(),
  abstained: z.boolean(),
  products: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      category: z.string(),
      description: z.string(),
      catalogPrice: z.number(),
      similarity: z.number(),
      matchType: z.enum(["semantic", "exact_code"]),
    })
  ),
});

const addPolicyDocumentInputSchema = z
  .object({
    documentId: z
      .string()
      .trim()
      .regex(
        DOC_ID_REGEX,
        "documentId must be 2-63 lowercase letters, numbers, '-' or '_'."
      ),
    title: z.string().trim().min(2).max(120),
    content: z
      .string()
      .trim()
      .min(10, "Document content must be at least 10 characters.")
      .max(8000, "Document too large: limit content to 8,000 characters and 40 lines."),
  })
  .strict();

const addPolicyDocumentOutputSchema = z.object({
  organizationId: z.string(),
  documentId: z.string(),
  title: z.string(),
  sourceName: z.string(),
  passagesStored: z.number().int(),
  embedModel: z.string(),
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

function extractSkuTokens(query: string): string[] {
  const matches = query.toUpperCase().match(/\bSKU-[A-Z0-9-]+\b/g);
  return matches ? [...new Set(matches)] : [];
}

function getEmbedMode(): string | undefined {
  return (env as unknown as Record<string, string | undefined>).EMBED_MODE;
}

async function embedWithWorkerEnv(texts: string[]) {
  const mode = getEmbedMode();
  return embedTexts(texts, { mode, ai: env.AI });
}

async function determineCompanyPolicyProfile(
  ctx: TenantContext
): Promise<PolicyProfile> {
  if (ctx.tier === "dedicated") return "enterprise";
  const row = await env.AUTH_DB.prepare(
    `SELECT COUNT(*) AS prior_orgs
     FROM "organization"
     WHERE "createdAt" < (SELECT "createdAt" FROM "organization" WHERE "id" = ?)`
  )
    .bind(ctx.orgId)
    .first<{ prior_orgs: number }>();
  return (row?.prior_orgs ?? 0) % 2 === 1 ? "enterprise" : "standard";
}

async function ensureOrgHasSalesData(ctx: TenantContext): Promise<void> {
  const connStr = resolveTenantConnectionString(env, ctx);
  await copyDemoSalesToOrg(connStr, ctx.orgId);
}

/**
 * Ensures the signed-in company has sales data, product descriptions, AND
 * policy passages embedded with the active model (`@cf/baai/bge-m3` in prod or
 * `test-bge-m3-1024` in test/CI).
 */
async function ensureOrgKnowledgeReady(ctx: TenantContext): Promise<void> {
  await ensureOrgHasSalesData(ctx);
  const expectedModel = resolveExpectedEmbedModel(getEmbedMode());

  const needsEmbed = await forTenant(env, ctx, async (client) => {
    const docCheck = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM policy_documents
       WHERE org_id = $1 AND embed_model = $2`,
      [ctx.orgId, expectedModel]
    );
    const prodCheck = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM products
       WHERE org_id = $1 AND description <> '' AND description_embed_model <> $2`,
      [ctx.orgId, expectedModel]
    );
    return (docCheck.rows[0]?.cnt ?? 0) === 0 || (prodCheck.rows[0]?.cnt ?? 0) > 0;
  });

  if (!needsEmbed) return;

  const profile = await determineCompanyPolicyProfile(ctx);
  await forTenant(env, ctx, (client) =>
    embedAndStoreCompanyKnowledge(client, ctx.orgId, profile, embedWithWorkerEnv)
  );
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

async function enforceWriteRateLimit(ctx: TenantContext) {
  const { objectName, stub } = getUserStateStub(env, ctx);
  const decision = await stub.checkAndConsumeWriteLimit();
  if (!decision.allowed) {
    return recoverableError(
      `Rate limit exceeded for ${objectName}: maximum ${RATE_LIMIT_MAX_WRITES} write-tool calls per minute per user. Wait ${decision.retryAfterSeconds} second(s) until ${decision.resetAt} before calling write tools again — retrying sooner will fail.`
    );
  }
  return null;
}

function formatDraftSummary(draft: DraftOrder | null, objectName: string): string {
  if (!draft) {
    return `No active draft order in Durable Object ${objectName}. Use add_to_draft to start one.`;
  }
  const itemText =
    draft.items.length === 0
      ? "no line items yet"
      : draft.items.map((i) => `${i.productId} x${i.quantity}`).join(", ");
  return `Draft ${draft.draftId} (${objectName}): customer=${draft.customerId ?? "unset"}, status=${draft.status}, date=${draft.orderDate ?? "default today"}, items=[${itemText}].`;
}

async function createOrderInTx(
  client: Client,
  orgId: string,
  input: {
    customerId: string;
    orderDate: string;
    status: "pending" | "fulfilled";
    items: Array<{ productId: string; quantity: number }>;
    draftId?: string;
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
      outboxEvents: Array<{
        eventId: string;
        eventType: StockroomEventType;
        occurredAt: string;
        payload: Record<string, unknown>;
      }>;
    }
> {
  if (input.draftId) {
    const existingRes = await client.query<{ order_id: string }>(
      CREATE_ORDER_CHECK_DRAFT_SQL,
      [orgId, input.draftId]
    );
    const existingOrderId = existingRes.rows[0]?.order_id;
    if (existingOrderId) {
      const [hdrRes, itemsRes] = await Promise.all([
        client.query<{
          order_id: string;
          order_date: string;
          status: string;
          customer_id: string;
          customer_name: string;
        }>(GET_ORDER_SQL, [orgId, existingOrderId]),
        client.query<{
          product_id: string;
          sku: string;
          product_name: string;
          quantity: number;
          unit_price: number;
          line_total: number;
        }>(GET_ORDER_ITEMS_SQL, [orgId, existingOrderId]),
      ]);
      const hdr = hdrRes.rows[0];
      if (hdr) {
        const items = itemsRes.rows.map((r) => ({
          productId: r.product_id,
          sku: r.sku,
          productName: r.product_name,
          quantity: r.quantity,
          unitPrice: r.unit_price,
          lineTotal: r.line_total,
        }));
        const orderTotal =
          Math.round(items.reduce((s, r) => s + r.lineTotal, 0) * 100) / 100;
        return {
          organizationId: orgId,
          orderId: hdr.order_id,
          customerId: hdr.customer_id,
          customerName: hdr.customer_name,
          orderDate: hdr.order_date,
          status: hdr.status,
          items,
          orderTotal,
          outboxEvents: [],
        };
      }
    }
  }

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
    input.draftId ?? null,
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

  const outboxEvents = await recordOrderEventsInOutboxTx(client, orgId, {
    orderId,
    customerName: customer.name,
    orderDate: input.orderDate,
    orderTotal,
    itemCount: createdItems.length,
  });

  return {
    organizationId: orgId,
    orderId,
    customerId: customer.customer_id,
    customerName: customer.name,
    orderDate: input.orderDate,
    status: input.status,
    items: createdItems,
    orderTotal,
    outboxEvents,
  };
}

export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  createSkillsExtension(env).attach(server);

  const widgetCsp = {
    connectDomains: [] as string[],
    resourceDomains: [] as string[],
  };

  registerAppResource(
    server,
    "Stockroom Orders Table",
    "ui://stockroom/orders-table.html",
    {
      description:
        "Interactive Stockroom orders table with status filter, cursor pagination, and row inspection.",
      _meta: { ui: { csp: widgetCsp } },
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom/orders-table.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
          _meta: { ui: { csp: widgetCsp } },
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    "ui://stockroom/sales-chart.html",
    {
      description:
        "Interactive Stockroom KPI summary and horizontal bar chart grouped by month, product, or customer.",
      _meta: { ui: { csp: widgetCsp } },
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom/sales-chart.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
          _meta: { ui: { csp: widgetCsp } },
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Order Form",
    "ui://stockroom/order-form.html",
    {
      description:
        "Interactive Stockroom new order form allowing the user to pick a customer, add product lines, and submit an order.",
      _meta: { ui: { csp: widgetCsp } },
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom/order-form.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
          _meta: { ui: { csp: widgetCsp } },
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Report Task Status",
    "ui://stockroom/task-status.html",
    {
      description:
        "Interactive MCP Task status panel showing sales report progress, multi-year confirmation buttons, cancellation, and admin approval actions.",
      _meta: { ui: { csp: widgetCsp } },
    },
    async () => ({
      contents: [
        {
          uri: "ui://stockroom/task-status.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
          _meta: { ui: { csp: widgetCsp } },
        },
      ],
    })
  );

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

      return {
        contents: [
          {
            uri: "stockroom://company/profile",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                organizationId: ctx.orgId,
                name: current?.name ?? ctx.orgId,
                role: ctx.role,
                tier: ctx.tier,
                settings,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Company Sales Policy",
      description:
        "Search your signed-in company's sales policies (discounts, returns, credit terms) by meaning using pgvector cosine distance. Always cite documentId and lineNumber for every rule you state. When abstained is true, tell the user clearly that the company's policies do not cover the question instead of guessing.",
      inputSchema: searchSalesPolicyInputSchema,
      outputSchema: searchSalesPolicyOutputSchema,
      annotations: {
        title: "Search Company Sales Policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, maxResults }) => {
      const ctx = requireTenantContext();
      await ensureOrgKnowledgeReady(ctx);

      const { vectors } = await embedWithWorkerEnv([query]);
      const queryVec = formatPgVector(vectors[0]!);

      const candidates = await forTenant(env, ctx, async (client) => {
        const res = await client.query<{
          document_id: string;
          document_title: string;
          source_name: string;
          line_number: number;
          passage_id: string;
          content: string;
          similarity: number;
        }>(SEARCH_SALES_POLICY_SQL, [ctx.orgId, queryVec, maxResults]);
        return res.rows;
      });

      const threshold = POLICY_SIMILARITY_THRESHOLD;
      const matched = candidates
        .filter((r) => r.similarity >= threshold)
        .map((r) => ({
          documentId: r.document_id,
          documentTitle: r.document_title,
          sourceName: r.source_name,
          lineNumber: r.line_number,
          passageId: r.passage_id,
          content: r.content,
          similarity: r.similarity,
        }));

      if (matched.length === 0) {
        const msg =
          "Abstained: your company's sales policies do not cover this question. Tell the customer plainly that no policy rule covers it rather than guessing.";
        return {
          content: [{ type: "text", text: msg }],
          structuredContent: {
            organizationId: ctx.orgId,
            query,
            threshold,
            abstained: true,
            message: msg,
            passages: [],
          },
        };
      }

      const citedSummary = matched
        .map(
          (p) =>
            `[${p.sourceName} line ${p.lineNumber} | sim=${p.similarity}] ${p.content}`
        )
        .join("\n");

      const msg =
        "Cite the source document and line number for every fact you report from these passages.";

      return {
        content: [{ type: "text", text: `${citedSummary}\n\n${msg}` }],
        structuredContent: {
          organizationId: ctx.orgId,
          query,
          threshold,
          abstained: false,
          message: msg,
          passages: matched,
        },
      };
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning or SKU",
      description:
        "Search your company's product catalog by semantic meaning (using product descriptions embedded with bge-m3) alongside exact SKU matching. Cite SKU codes and catalog descriptions returned.",
      inputSchema: findProductsInputSchema,
      outputSchema: findProductsOutputSchema,
      annotations: {
        title: "Find Products by Meaning or SKU",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      const ctx = requireTenantContext();
      await ensureOrgKnowledgeReady(ctx);

      const { vectors } = await embedWithWorkerEnv([query]);
      const queryVec = formatPgVector(vectors[0]!);
      const skuTokens = extractSkuTokens(query);

      const rows = await forTenant(env, ctx, async (client) => {
        const res = await client.query<{
          product_id: string;
          sku: string;
          name: string;
          category: string;
          description: string;
          catalog_price: number;
          similarity: number;
          match_type: "semantic" | "exact_code";
        }>(FIND_PRODUCTS_HYBRID_SQL, [ctx.orgId, queryVec, skuTokens, limit]);
        return res.rows;
      });

      const matches = rows
        .filter((r) => r.similarity >= PRODUCT_SIMILARITY_THRESHOLD)
        .map((r) => ({
          productId: r.product_id,
          sku: r.sku,
          name: r.name,
          category: r.category,
          description: r.description,
          catalogPrice: r.catalog_price,
          similarity: r.similarity,
          matchType: r.match_type,
        }));

      if (matches.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No matching products found in your company catalog for that query.",
            },
          ],
          structuredContent: {
            organizationId: ctx.orgId,
            query,
            abstained: true,
            products: [],
          },
        };
      }

      const text = matches
        .map(
          (p) =>
            `- ${p.sku} (${p.name}, ${p.category}, price ${p.catalogPrice}, ${p.matchType} sim=${p.similarity}): ${p.description}`
        )
        .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          organizationId: ctx.orgId,
          query,
          abstained: false,
          products: matches,
        },
      };
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or Replace Policy Document (Admin Only)",
      description:
        "Split a company policy document into numbered lines, embed each line with Workers AI bge-m3, and atomically replace that document's passages for your company. Admin only.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: addPolicyDocumentOutputSchema,
      annotations: {
        title: "Add or Replace Policy Document (Admin Only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may add or replace policy documents (current role: "${ctx.role}").`
        );
      }

      const passages = splitPolicyIntoPassages(content);
      if (passages.length === 0) {
        return recoverableError("Document contains no non-empty rule lines.");
      }
      if (passages.length > 40) {
        return recoverableError(
          `Document too large: ${passages.length} lines exceeds the 40-line limit per policy document.`
        );
      }

      const { vectors, model: embedModel } = await embedWithWorkerEnv(
        passages.map((p) => p.content)
      );
      const sourceName = `${documentId}.md`;

      await forTenant(env, ctx, async (client) => {
        await client.query(UPSERT_POLICY_DOCUMENT_SQL, [
          ctx.orgId,
          documentId,
          title,
          sourceName,
          embedModel,
        ]);
        await client.query(DELETE_POLICY_PASSAGES_SQL, [ctx.orgId, documentId]);

        for (let i = 0; i < passages.length; i++) {
          const p = passages[i]!;
          await client.query(INSERT_POLICY_PASSAGE_SQL, [
            ctx.orgId,
            documentId,
            p.lineNumber,
            `${documentId}:L${p.lineNumber}`,
            p.content,
            formatPgVector(vectors[i]!),
          ]);
        }
      });

      return {
        content: [
          {
            type: "text",
            text: `Saved ${passages.length} rule passage(s) for "${sourceName}" (model=${embedModel}).`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          documentId,
          title,
          sourceName,
          passagesStored: passages.length,
          embedModel,
        },
      };
    }
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect the tables, columns, primary keys, and foreign keys of Stockroom's Neon Postgres database (including pgvector policy_documents and policy_passages).",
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
            { schema: "public", table: "policy_documents" },
            { schema: "public", table: "policy_passages" },
            { schema: "staging", table: "flat_sales" },
          ]
        : [
            { schema: "public", table: "categories" },
            { schema: "public", table: "customers" },
            { schema: "public", table: "products" },
            { schema: "public", table: "orders" },
            { schema: "public", table: "order_items" },
            { schema: "public", table: "company_settings" },
            { schema: "public", table: "policy_documents" },
            { schema: "public", table: "policy_passages" },
          ];

      const result = await forTenant(env, ctx, async (client) => {
        const tableNames = [
          "categories",
          "customers",
          "products",
          "orders",
          "order_items",
          "company_settings",
          "policy_documents",
          "policy_passages",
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
        "pgvector lives in Neon alongside relational sales tables under identical FORCE ROW LEVEL SECURITY.",
        "policy_passages uses vector(1024) matching @cf/baai/bge-m3 and composite PK (org_id, document_id, line_number).",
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

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders (Interactive Table)",
      description:
        "List orders for your connected company (max 25 per page, newest first via cursor pagination) and render the OrdersTable widget. Use get_order for line-item detail on one orderId.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      _meta: {
        ui: {
          resourceUri: "ui://stockroom/orders-table.html",
        },
      },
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
        "Retrieve one order and its line items by orderId within your connected company.",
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

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary (Chart)",
      description:
        "Compute revenue (in company reporting currency), order counts, and units sold grouped by month, product, or customer (max 25 groups) and render the SalesChart widget.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      _meta: {
        ui: {
          resourceUri: "ui://stockroom/sales-chart.html",
        },
      },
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

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open New Order Form",
      description:
        "Open the interactive OrderForm widget pre-populated with your connected company's customers and catalog products. Confirm customer, SKUs, and quantities with the user before submitting create_order.",
      inputSchema: emptyInputSchema,
      outputSchema: openOrderFormOutputSchema,
      _meta: {
        ui: {
          resourceUri: "ui://stockroom/order-form.html",
        },
      },
      annotations: {
        title: "Open New Order Form",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      await ensureOrgHasSalesData(ctx);

      const { customers, products } = await forTenant(env, ctx, async (client) => {
        const [custRes, prodRes] = await Promise.all([
          client.query<{ customer_id: string; name: string; city: string }>(
            LIST_FORM_CUSTOMERS_SQL,
            [ctx.orgId]
          ),
          client.query<{
            product_id: string;
            sku: string;
            name: string;
            catalog_price: number;
          }>(LIST_FORM_PRODUCTS_SQL, [ctx.orgId]),
        ]);
        return {
          customers: custRes.rows.map((c) => ({
            customerId: c.customer_id,
            name: c.name,
            city: c.city,
          })),
          products: prodRes.rows.map((p) => ({
            productId: p.product_id,
            sku: p.sku,
            name: p.name,
            catalogPrice: p.catalog_price,
          })),
        };
      });

      return {
        content: [
          {
            type: "text",
            text: `Order form ready for ${ctx.orgId}: ${customers.length} customer(s), ${products.length} product(s). Call create_order to submit directly.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          customers,
          products,
        },
      };
    }
  );

  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create one sales order in a single database transaction (1-25 unique products, unit prices taken server-side from catalog_price). Confirm customer, products, and quantities with the user before running.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      _meta: {
        ui: {
          resourceUri: "ui://stockroom/order-form.html",
        },
      },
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
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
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

        const { outboxEvents, ...orderResult } = result;
        await enqueueCommittedOutboxEvents(
          env,
          createTenantEnvelope(ctx),
          outboxEvents
        ).catch((err) => {
          console.error("Failed to enqueue outbox events after commit:", err);
        });

        return {
          content: [
            {
              type: "text",
              text: `Created order ${orderResult.orderId} for ${orderResult.customerName} (${orderResult.orderDate}, ${orderResult.status}). Total: ${orderResult.orderTotal}.`,
            },
          ],
          structuredContent: { ...orderResult },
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
        "List all companies the signed-in user belongs to and highlight the company active for this connection.",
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
        "This connection token speaks for one company only. To work in another company, reconnect and choose it during consent.";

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
        "Read your connected company's currency, fiscal year start month, and high-value order threshold.",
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
        "Update currency, fiscalYearStartMonth, or highValueOrderThreshold for your connected company. Admin only.",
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
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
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
        return recoverableError("Provide at least one setting to update.");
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
        "Create a pending organization invitation for an email address in your connected company. Admin only.",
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
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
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
            text: `Created invitation ${created.invitationId} for ${created.email} (${created.role}).`,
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
        "Remove a member by email from your connected company. Admin only.",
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
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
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
            text: `Removed ${removed.email} from company ${ctx.orgId}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          removedEmail: removed.email,
        },
      };
    }
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook (Admin Only)",
      description:
        "Update your connected company's sales targets (<=300 chars), product terms (<=400 chars), and sign-off steps (<=500 chars) stored as quoted data inside company-playbook. Admin only; updates the skill file digest so clients re-approve changes.",
      inputSchema: updateCompanyPlaybookInputSchema,
      outputSchema: companyPlaybookOutputSchema,
      annotations: {
        title: "Update Company Playbook (Admin Only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ salesTarget, productTerms, signOffSteps }) => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may update the company playbook (current role: "${ctx.role}").`
        );
      }

      const current = await readCompanyPlaybook(env, ctx);
      const saved = await upsertCompanyPlaybook(env, ctx, {
        salesTarget: salesTarget ?? current.salesTarget,
        productTerms: productTerms ?? current.productTerms,
        signOffSteps: signOffSteps ?? current.signOffSteps,
      });
      const { skill } = await buildCompanyPlaybookSkillEntry(saved);
      const digest = Array.isArray(skill.resources)
        ? (skill.resources.find((r) => r.uri === COMPANY_PLAYBOOK_URI)?.digest ??
          skill.resources[0]?.digest ??
          "")
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Updated company playbook for ${ctx.orgId} (${COMPANY_PLAYBOOK_URI}, digest ${digest}).`,
          },
        ],
        structuredContent: {
          organizationId: saved.organizationId,
          salesTarget: saved.salesTarget,
          productTerms: saved.productTerms,
          signOffSteps: saved.signOffSteps,
          updatedAt: saved.updatedAt,
          skillUri: COMPANY_PLAYBOOK_URI,
          skillDigest: digest,
        },
      };
    }
  );

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to Draft Order",
      description:
        "Save or append customer, order date, status, or product quantities to your strongly consistent per-user draft order in a Durable Object (expires after 24 hours of inactivity; subject to the 20/min write limit).",
      inputSchema: addToDraftInputSchema,
      outputSchema: draftStateOutputSchema,
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items }) => {
      if (orderDate !== undefined) {
        const parsedDate = new Date(`${orderDate}T00:00:00Z`);
        if (
          Number.isNaN(parsedDate.getTime()) ||
          parsedDate.toISOString().slice(0, 10) !== orderDate
        ) {
          return recoverableError(`Invalid calendar date "${orderDate}". Use YYYY-MM-DD.`);
        }
      }

      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;

      const { objectName, stub } = getUserStateStub(env, ctx);
      try {
        const draft = await stub.addToDraft({
          customerId,
          orderDate,
          status,
          items,
        });
        const rateLimit = await stub.getRateLimitStatus();

        return {
          content: [
            {
              type: "text",
              text: `${formatDraftSummary(draft, objectName)} (${rateLimit.remaining}/${rateLimit.limit} write calls left this minute).`,
            },
          ],
          structuredContent: {
            organizationId: ctx.orgId,
            userId: ctx.userId,
            objectName,
            hasDraft: true,
            draft,
            rateLimit: {
              used: rateLimit.used,
              limit: rateLimit.limit,
              remaining: rateLimit.remaining,
              resetAt: rateLimit.resetAt,
            },
          },
        };
      } catch (err) {
        return recoverableError(
          err instanceof Error ? err.message : "Failed to update draft order."
        );
      }
    }
  );

  server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Inspect the signed-in user's current draft order and per-minute write rate-limit status stored in their Durable Object.",
      inputSchema: emptyInputSchema,
      outputSchema: draftStateOutputSchema,
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      const { objectName, stub } = getUserStateStub(env, ctx);
      const [draft, rateLimit] = await Promise.all([
        stub.viewDraft(),
        stub.getRateLimitStatus(),
      ]);

      return {
        content: [
          {
            type: "text",
            text: `${formatDraftSummary(draft, objectName)} Rate limit: ${rateLimit.used}/${rateLimit.limit} used this minute.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          userId: ctx.userId,
          objectName,
          hasDraft: draft !== null,
          draft,
          rateLimit: {
            used: rateLimit.used,
            limit: rateLimit.limit,
            remaining: rateLimit.remaining,
            resetAt: rateLimit.resetAt,
          },
        },
      };
    }
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard the signed-in user's current draft order from their Durable Object without touching Neon.",
      inputSchema: emptyInputSchema,
      outputSchema: clearDraftOutputSchema,
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;

      const { objectName, stub } = getUserStateStub(env, ctx);
      const { cleared } = await stub.clearDraft();

      return {
        content: [
          {
            type: "text",
            text: cleared
              ? `Cleared draft order in ${objectName}.`
              : `No draft order existed in ${objectName}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          userId: ctx.userId,
          objectName,
          cleared,
        },
      };
    }
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate the signed-in user's draft order in their Durable Object, commit it to Neon inside a single transaction (idempotent by draftId), and clear the draft only after Neon succeeds.",
      inputSchema: submitDraftInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ orderDate, status }) => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;

      const { objectName, stub } = getUserStateStub(env, ctx);
      const draft = await stub.viewDraft();
      if (!draft) {
        return recoverableError(
          `No active draft order found in ${objectName}. Add items with add_to_draft before calling submit_draft.`
        );
      }
      if (!draft.customerId) {
        return recoverableError(
          `Draft ${draft.draftId} is missing a customerId. Call add_to_draft with customerId before calling submit_draft.`
        );
      }
      if (draft.items.length === 0) {
        return recoverableError(
          `Draft ${draft.draftId} has no items. Call add_to_draft with at least one productId and quantity before calling submit_draft.`
        );
      }

      const resolvedDate =
        orderDate ?? draft.orderDate ?? new Date().toISOString().slice(0, 10);
      const parsedDate = new Date(`${resolvedDate}T00:00:00Z`);
      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== resolvedDate
      ) {
        return recoverableError(
          `Invalid calendar date "${resolvedDate}". Use YYYY-MM-DD.`
        );
      }

      const resolvedStatus = status ?? draft.status;
      await ensureOrgHasSalesData(ctx);

      try {
        const result = await forTenant(env, ctx, async (client) =>
          createOrderInTx(client, ctx.orgId, {
            customerId: draft.customerId!,
            orderDate: resolvedDate,
            status: resolvedStatus,
            items: draft.items,
            draftId: draft.draftId,
          })
        );
        if ("error" in result) {
          return recoverableError(result.error);
        }

        // Only clear the draft after Neon commits successfully.
        await stub.clearDraft();

        const { outboxEvents, ...orderResult } = result;
        await enqueueCommittedOutboxEvents(
          env,
          createTenantEnvelope(ctx),
          outboxEvents
        ).catch((err) => {
          console.error("Failed to enqueue outbox events after draft submit:", err);
        });

        return {
          content: [
            {
              type: "text",
              text: `Submitted draft ${draft.draftId} as order ${orderResult.orderId} for ${orderResult.customerName} (${orderResult.orderDate}, ${orderResult.status}). Total: ${orderResult.orderTotal}.`,
            },
          ],
          structuredContent: { ...orderResult },
        };
      } catch (err) {
        return recoverableError(sanitizeDbError(err).message);
      }
    }
  );

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders from CSV (Queued)",
      description:
        "Validate CSV orders (columns: customer_id,sku,quantity,order_date,status; max 500 rows / 100 KB), record a background import in Neon, enqueue 50-row batches on Cloudflare Queues, and return the importId immediately.",
      inputSchema: bulkImportOrdersInputSchema,
      outputSchema: bulkImportOrdersOutputSchema,
      annotations: {
        title: "Bulk Import Orders from CSV (Queued)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;

      if (!canImportOrders(ctx)) {
        return recoverableError(
          `Forbidden (403): role "${ctx.role}" is not permitted to import orders.`
        );
      }

      const parsed = parseOrderCsv(csv);
      if ("error" in parsed) {
        return recoverableError(parsed.error);
      }

      await ensureOrgHasSalesData(ctx);
      const importId = `imp_${crypto.randomUUID().slice(0, 8)}`;
      const batches = chunkOrderRows(parsed.rows, BATCH_ROW_SIZE);
      const envelope = createTenantEnvelope(ctx);

      await forTenant(env, ctx, async (client) => {
        await client.query(INSERT_IMPORT_SQL, [
          ctx.orgId,
          importId,
          ctx.userId,
          parsed.rows.length,
        ]);
      });

      const messages: Array<{ body: OrderImportMessage }> = batches.map(
        (rows, idx) => ({
          body: {
            importId,
            batchIndex: idx,
            totalBatches: batches.length,
            envelope,
            rows,
          },
        })
      );

      // sendBatch accepts up to 100 messages at a time.
      for (let i = 0; i < messages.length; i += 100) {
        await env.ORDER_IMPORTS_QUEUE.sendBatch(messages.slice(i, i + 100));
      }

      return {
        content: [
          {
            type: "text",
            text: `Queued bulk import ${importId} for company ${ctx.orgId}: ${parsed.rows.length} row(s) across ${batches.length} batch(es). Poll get_import_status with importId="${importId}".`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          importId,
          status: "queued" as const,
          totalRows: parsed.rows.length,
          batchCount: batches.length,
          queueName: ORDER_IMPORT_QUEUE_NAME,
        },
      };
    }
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Bulk Import Status",
      description:
        "Check progress, completed order count, and failed row reasons for one of your own queued CSV imports in your connected company.",
      inputSchema: getImportStatusInputSchema,
      outputSchema: getImportStatusOutputSchema,
      annotations: {
        title: "Get Bulk Import Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      const ctx = requireTenantContext();
      const failureLimit = 15;

      const data = await forTenant(env, ctx, async (client) => {
        const impRes = await client.query<{
          status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
          total_rows: number;
          rows_done: number;
          rows_failed: number;
          refusal_reason: string | null;
        }>(GET_USER_IMPORT_STATUS_SQL, [ctx.orgId, ctx.userId, importId]);
        const row = impRes.rows[0];
        if (!row) return null;

        const errRes = await client.query<{
          row_number: number;
          raw_summary: string;
          reason: string;
        }>(LIST_IMPORT_ROW_ERRORS_SQL, [ctx.orgId, importId, failureLimit + 1]);

        return { row, errRows: errRes.rows };
      });

      if (!data) {
        return recoverableError(
          `Not found: import "${importId}" was not found for your user in company ${ctx.orgId}.`
        );
      }

      const { row, errRows } = data;
      const failuresTruncated = errRows.length > failureLimit;
      const failures = (failuresTruncated ? errRows.slice(0, failureLimit) : errRows).map(
        (f) => ({
          rowNumber: f.row_number,
          rawSummary: f.raw_summary,
          reason: f.reason,
        })
      );
      const finished =
        row.status === "completed" ||
        row.status === "completed_with_errors" ||
        row.status === "refused";

      const summaryLine =
        `Import ${importId} (${row.status}): ${row.rows_done}/${row.total_rows} imported, ${row.rows_failed} failed.` +
        (row.refusal_reason ? ` Refused: ${row.refusal_reason}` : "");

      const failDetails =
        failures.length > 0
          ? "\nFailed rows:\n" +
            failures
              .map((f) => `- Row ${f.rowNumber} (${f.rawSummary}): ${f.reason}`)
              .join("\n") +
            (failuresTruncated ? "\n...more failures omitted to keep response concise." : "")
          : "";

      return {
        content: [
          {
            type: "text",
            text: `${summaryLine}${failDetails}`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          importId,
          status: row.status,
          finished,
          totalRows: row.total_rows,
          rowsDone: row.rows_done,
          rowsFailed: row.rows_failed,
          refusalReason: row.refusal_reason,
          failuresShown: failures.length,
          failuresTruncated,
          failures,
        },
      };
    }
  );

  async function launchSalesReportWorkflow(
    ctx: TenantContext,
    input: { reportYear?: number; startDate?: string; endDate?: string }
  ) {
    const rateErr = await enforceWriteRateLimit(ctx);
    if (rateErr) return { errorResult: rateErr as ReturnType<typeof recoverableError> };

    const year =
      input.reportYear ??
      (input.endDate ? Number(input.endDate.slice(0, 4)) : new Date().getUTCFullYear());
    const range = resolveReportDateRange(year, input.startDate, input.endDate);
    if (!Number.isFinite(range.spanDays) || range.spanDays < 1) {
      return {
        errorResult: recoverableError(
          `Invalid date range: startDate (${range.startDate}) must be on or before endDate (${range.endDate}).`
        ),
      };
    }

    const runId = `rpt_${crypto.randomUUID().slice(0, 8)}`;
    const envelope = createTenantEnvelope(ctx);
    const initialMsg = range.requiresConfirmation
      ? `Task initialized for ${range.spanDays}-day range (${range.startDate} to ${range.endDate}). Multi-year confirmation will be requested via input_required.`
      : `Task initialized for ${range.startDate} to ${range.endDate} (10%).`;

    await ensureOrgHasSalesData(ctx);
    const insertedRow = await forTenant(env, ctx, async (client) => {
      await client.query(INIT_SALES_REPORT_SQL, [
        ctx.orgId,
        runId,
        ctx.userId,
        year,
        range.startDate,
        range.endDate,
        10,
        initialMsg,
      ]);
      const res = await client.query<SalesReportRow>(GET_SALES_REPORT_STATUS_SQL, [
        ctx.orgId,
        runId,
      ]);
      return res.rows[0]!;
    });

    await env.SALES_REPORT_WORKFLOW.create({
      id: runId,
      params: {
        runId,
        reportYear: year,
        startDate: range.startDate,
        endDate: range.endDate,
        envelope,
      },
    });

    return {
      runId,
      year,
      range,
      initialMsg,
      row: insertedRow,
    };
  }

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report (MCP Task)",
      description:
        "Start a long-running sales report MCP Task backed by GenerateSalesReportWorkflow. Supports custom date ranges (startDate..endDate); ranges exceeding 1 year (>366 days) pause in input_required until confirmed via tasks/update or confirm_report_task. Renders an interactive TaskStatus widget.",
      inputSchema: generateSalesReportInputSchema,
      outputSchema: generateSalesReportOutputSchema,
      annotations: {
        title: "Generate Sales Report (MCP Task)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://stockroom/task-status.html" },
        "io.modelcontextprotocol/tasks": { taskSupport: "optional" },
      },
    },
    async ({ reportYear, startDate, endDate }) => {
      const ctx = requireTenantContext();
      const launch = await launchSalesReportWorkflow(ctx, {
        reportYear,
        startDate,
        endDate,
      });
      if ("errorResult" in launch && launch.errorResult) {
        return launch.errorResult;
      }

      const task = formatMcpTask(launch.row);
      const confirmationNote = launch.range.requiresConfirmation
        ? ` Note: this ${launch.range.spanDays}-day range exceeds 1 year and will enter input_required for confirmation.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Created sales report task ${launch.runId} (${launch.range.startDate} to ${launch.range.endDate}) for company ${ctx.orgId}. Poll tasks/get or get_report_status with taskId="${launch.runId}".${confirmationNote}`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          taskId: launch.runId,
          runId: launch.runId,
          reportYear: launch.year,
          startDate: launch.range.startDate,
          endDate: launch.range.endDate,
          taskStatus: task.status,
          dbStatus: launch.row.status,
          currentStep: launch.row.current_step,
          progressPct: launch.row.progress_pct,
          statusMessage: launch.initialMsg,
          requiresConfirmation: launch.range.requiresConfirmation,
          workflowName: "learn-mcp-step-15-sales-report",
          task,
        },
        _meta: {
          "io.modelcontextprotocol/related-task": { taskId: launch.runId },
        },
      };
    }
  );

  server.registerTool(
    "confirm_report_task",
    {
      title: "Confirm Multi-Year Sales Report Task",
      description:
        "Fallback / widget action equivalent to MCP tasks/update for confirming or declining a sales report task paused in input_required (>1-year range). Must be called by the user who initiated the task.",
      inputSchema: confirmReportTaskInputSchema,
      outputSchema: confirmReportTaskOutputSchema,
      annotations: {
        title: "Confirm Multi-Year Sales Report Task",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ taskId, confirmed, note }) => {
      const ctx = requireTenantContext();
      const outcome = await updateOwnedTaskInput(env, ctx, {
        taskId,
        confirmed,
        note,
      });
      if (!outcome.ok) {
        return recoverableError(outcome.message);
      }

      return {
        content: [
          {
            type: "text",
            text: `Task ${taskId} updated: taskStatus=${outcome.task.status}, dbStatus=${outcome.row.status}. ${outcome.task.statusMessage ?? ""}`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          taskId,
          taskStatus: outcome.task.status,
          dbStatus: outcome.row.status,
          progressPct: outcome.row.progress_pct,
          statusMessage: outcome.task.statusMessage ?? "",
        },
      };
    }
  );

  server.registerTool(
    "cancel_report_task",
    {
      title: "Cancel Sales Report Task",
      description:
        "Fallback / widget action equivalent to MCP tasks/cancel. Verifies company ownership, terminates the underlying Workflow run, and marks the task cancelled.",
      inputSchema: cancelReportTaskInputSchema,
      outputSchema: cancelReportTaskOutputSchema,
      annotations: {
        title: "Cancel Sales Report Task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ taskId }) => {
      const ctx = requireTenantContext();
      const outcome = await cancelOwnedTask(env, ctx, { taskId });
      if (!outcome.ok) {
        return recoverableError(outcome.message);
      }

      return {
        content: [
          {
            type: "text",
            text: `Cancelled sales report task ${taskId}: ${outcome.task.statusMessage ?? "terminated"}.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          taskId,
          taskStatus: outcome.task.status,
          dbStatus: outcome.row.status,
          statusMessage: outcome.task.statusMessage ?? "",
        },
      };
    }
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start Annual Sales Report Workflow",
      description:
        "Plain fallback tool to start a durable sales report Workflow for your connected company (for clients without MCP Tasks). Returns the runId immediately.",
      inputSchema: startSalesReportInputSchema,
      outputSchema: startSalesReportOutputSchema,
      annotations: {
        title: "Start Annual Sales Report Workflow",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportYear, startDate, endDate }) => {
      const ctx = requireTenantContext();
      const launch = await launchSalesReportWorkflow(ctx, {
        reportYear,
        startDate,
        endDate,
      });
      if ("errorResult" in launch && launch.errorResult) {
        return launch.errorResult;
      }

      return {
        content: [
          {
            type: "text",
            text: `Started sales report Workflow ${launch.runId} for ${launch.range.startDate}..${launch.range.endDate} (company ${ctx.orgId}). Use get_report_status with runId="${launch.runId}" to track progress and approve_report once it reaches awaiting_approval.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          runId: launch.runId,
          reportYear: launch.year,
          startDate: launch.range.startDate,
          endDate: launch.range.endDate,
          status: "running",
          workflowName: "learn-mcp-step-15-sales-report",
        },
      };
    }
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get Sales Report Workflow Status",
      description:
        "Check the current step, status, progress percentage, and concise summary of a sales report Workflow run belonging to your connected company.",
      inputSchema: getReportStatusInputSchema,
      outputSchema: getReportStatusOutputSchema,
      annotations: {
        title: "Get Sales Report Workflow Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      const ctx = requireTenantContext();
      const row = await forTenant(env, ctx, async (client) => {
        const res = await client.query<SalesReportRow>(
          GET_SALES_REPORT_STATUS_SQL,
          [ctx.orgId, runId]
        );
        return res.rows[0] ?? null;
      });

      if (!row) {
        return recoverableError(
          `Not found: sales report run "${runId}" was not found for company ${ctx.orgId}.`
        );
      }

      let workflowRuntimeStatus: string | null = null;
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
        const st = await instance.status();
        workflowRuntimeStatus = st.status;
      } catch {
        workflowRuntimeStatus = null;
      }

      const taskStatus = mapDbStatusToMcpTaskStatus(row.status);
      const textSummary =
        `Report ${runId} (${row.report_year}): status=${row.status} (${taskStatus}), step=${row.current_step}, progress=${row.progress_pct}%, orders=${row.total_orders}, units=${row.total_units}, revenue=${row.total_revenue}.` +
        (row.status === "input_required"
          ? " Confirm via tasks/update or confirm_report_task."
          : "") +
        (row.status === "awaiting_approval"
          ? " Ready for a company admin to call approve_report."
          : "") +
        (row.failure_reason ? ` Reason: ${row.failure_reason}` : "");

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: {
          organizationId: ctx.orgId,
          runId,
          taskId: runId,
          reportYear: row.report_year,
          startDate: row.start_date,
          endDate: row.end_date,
          status: row.status as
            | "running"
            | "input_required"
            | "awaiting_approval"
            | "published"
            | "refused"
            | "failed"
            | "cancelled",
          taskStatus,
          currentStep: row.current_step,
          progressPct: row.progress_pct,
          statusMessage: row.status_message,
          workflowRuntimeStatus,
          pagesProcessed: row.pages_processed,
          totalOrders: row.total_orders,
          totalUnits: row.total_units,
          totalRevenue: row.total_revenue,
          approvedByUserId: row.approved_by_user_id,
          failureReason: row.failure_reason,
          summary: row.summary_json as Record<string, unknown> | null,
        },
      };
    }
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve Sales Report (Admin Only)",
      description:
        "Send a manager approval event to a sales report Workflow waiting in awaiting_approval for your connected company. Admin only; runtime authority is re-checked right before publishing.",
      inputSchema: approveReportInputSchema,
      outputSchema: approveReportOutputSchema,
      annotations: {
        title: "Approve Sales Report (Admin Only)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ runId, approved, note }) => {
      const ctx = requireTenantContext();
      const rateErr = await enforceWriteRateLimit(ctx);
      if (rateErr) return rateErr;

      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may approve or decline sales reports (current role: "${ctx.role}").`
        );
      }

      const existing = await forTenant(env, ctx, async (client) => {
        const res = await client.query<{ status: string }>(
          GET_SALES_REPORT_STATUS_SQL,
          [ctx.orgId, runId]
        );
        return res.rows[0] ?? null;
      });

      if (!existing) {
        return recoverableError(
          `Not found: sales report run "${runId}" does not exist for company ${ctx.orgId}.`
        );
      }

      if (existing.status === "published" || existing.status === "refused") {
        return recoverableError(
          `Report ${runId} is already in terminal state "${existing.status}". Start a new run if needed.`
        );
      }

      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
        await instance.sendEvent({
          type: REPORT_APPROVAL_EVENT_TYPE,
          payload: {
            approved,
            approverUserId: ctx.userId,
            note,
          },
        });
      } catch (err) {
        return recoverableError(
          err instanceof Error
            ? `Failed to deliver approval event to Workflow ${runId}: ${err.message}`
            : "Failed to deliver approval event."
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `Sent ${approved ? "approval" : "rejection"} event to report ${runId}. Poll get_report_status to confirm publication.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          runId,
          approved,
          approverUserId: ctx.userId,
          eventType: REPORT_APPROVAL_EVENT_TYPE,
        },
      };
    }
  );

  server.registerTool(
    "subscribe_to_events",
    {
      title: "Subscribe to MCP Business Events",
      description:
        "Subscribe the signed-in user (scoped strictly to their company) to order.created and sales.threshold_reached events in their UserState Durable Object via poll, push, or SSRF-guarded HTTPS webhook.",
      inputSchema: subscribeToEventsInputSchema,
      outputSchema: subscribeToEventsOutputSchema,
      annotations: {
        title: "Subscribe to MCP Business Events",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ eventTypes, modes, webhookUrl, monthlyThreshold }) => {
      const ctx = requireTenantContext();
      const res = await subscribeUserToEvents(env, ctx, {
        eventTypes,
        modes,
        webhookUrl: webhookUrl ?? null,
        monthlyThreshold: monthlyThreshold ?? null,
      });
      if (!res.ok) {
        return recoverableError(res.message);
      }

      return {
        content: [
          {
            type: "text",
            text: `Subscribed to ${(eventTypes ?? []).join(", ")} for company ${ctx.orgId} (modes: ${(modes ?? []).join(", ")}). Use list_recent_events or events/poll to inspect delivered events.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          userId: ctx.userId,
          eventTypes: res.subscription.eventTypes as string[],
          modes: res.subscription.modes as string[],
          webhookUrl: (res.subscription.webhookUrl as string | null) ?? null,
          monthlyThreshold:
            (res.subscription.monthlyThreshold as number | null) ?? null,
          catalog: EVENT_DEFINITIONS,
        },
      };
    }
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List Recent Business Events (Fallback)",
      description:
        "Plain-tool fallback for MCP Events (io.modelcontextprotocol/events). Lists recent committed events from your company's transactional outbox plus any queued events delivered to your UserState Durable Object.",
      inputSchema: listRecentEventsInputSchema,
      outputSchema: listRecentEventsOutputSchema,
      annotations: {
        title: "List Recent Business Events (Fallback)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ eventType, limit, ackThroughEventId }) => {
      const ctx = requireTenantContext();
      const [outboxRes, polledRes] = await Promise.all([
        listCompanyRecentEvents(env, ctx, { eventType, limit }),
        pollUserEvents(env, ctx, { ackThroughEventId }),
      ]);
      if (!outboxRes.ok) {
        return recoverableError(outboxRes.message);
      }

      const pendingEvents = polledRes.ok ? polledRes.events : [];
      const thresholdEvt = outboxRes.events.find(
        (e) => e.eventType === "sales.threshold_reached"
      );
      const suggestedNextAction = thresholdEvt
        ? `Threshold crossed (${String(thresholdEvt.payload.month ?? "")}): call react_to_sales_event or get_sales_summary to inspect this month's performance.`
        : null;

      const summaryText =
        outboxRes.events.length === 0
          ? `No events recorded yet for company ${ctx.orgId}. Create an order to trigger order.created or sales.threshold_reached.`
          : outboxRes.events
              .slice(0, 10)
              .map(
                (e) =>
                  `- [${e.eventType}] ${e.eventId} (${e.publishedAt ? "published" : "outbox_pending"}): ${JSON.stringify(e.payload)}`
              )
              .join("\n") +
            (suggestedNextAction ? `\n\nSuggested next step: ${suggestedNextAction}` : "");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          organizationId: ctx.orgId,
          count: outboxRes.events.length,
          pendingPollCount: pendingEvents.length,
          events: outboxRes.events,
          pendingSubscriberEvents: pendingEvents as unknown as Record<string, unknown>[],
          suggestedNextAction,
        },
      };
    }
  );

  server.registerTool(
    "configure_sales_threshold",
    {
      title: "Configure Monthly Sales Alert Threshold (Admin)",
      description:
        "Configure the company's monthly sales threshold (stored in company_settings) that triggers a sales.threshold_reached event once per month when crossed.",
      inputSchema: configureSalesThresholdInputSchema,
      outputSchema: configureSalesThresholdOutputSchema,
      annotations: {
        title: "Configure Monthly Sales Alert Threshold (Admin)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ threshold }) => {
      const ctx = requireTenantContext();
      if (!isCompanyAdmin(ctx)) {
        return recoverableError(
          `Forbidden (403): only company admins may update the sales threshold (current role: "${ctx.role}").`
        );
      }

      const existing = await forTenant(env, ctx, async (client) => {
        const res = await client.query<{
          currency: (typeof CURRENCY_CODES)[number];
          fiscal_year_start_month: number;
        }>(GET_COMPANY_SETTINGS_SQL, [ctx.orgId]);
        return res.rows[0] ?? null;
      });

      const currency = existing?.currency ?? "PKR";
      const fiscalMonth = existing?.fiscal_year_start_month ?? 1;

      await forTenant(env, ctx, async (client) => {
        await client.query(UPSERT_COMPANY_SETTINGS_SQL, [
          ctx.orgId,
          currency,
          fiscalMonth,
          threshold,
        ]);
      });

      await env.SETTINGS_KV.put(
        tenantKey(ctx, "settings"),
        JSON.stringify({
          currency,
          fiscalYearStartMonth: fiscalMonth,
          highValueOrderThreshold: threshold,
        })
      );

      return {
        content: [
          {
            type: "text",
            text: `Configured monthly sales alert threshold for company ${ctx.orgId} to ${currency} ${threshold}. The next order crossing this total for a month will emit sales.threshold_reached once.`,
          },
        ],
        structuredContent: {
          organizationId: ctx.orgId,
          threshold,
          currency,
        },
      };
    }
  );

  server.registerTool(
    "react_to_sales_event",
    {
      title: "Start Report Task from Sales Threshold Event",
      description:
        "Example event-driven workflow: inspects your company's latest sales.threshold_reached event and automatically launches a generate_sales_report task for that month (rendering TaskStatus widget).",
      inputSchema: reactToSalesEventInputSchema,
      outputSchema: reactToSalesEventOutputSchema,
      _meta: {
        ui: { resourceUri: "ui://stockroom/task-status.html" },
      },
      annotations: {
        title: "Start Report Task from Sales Threshold Event",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ month }) => {
      const ctx = requireTenantContext();
      const recent = await listCompanyRecentEvents(env, ctx, {
        eventType: "sales.threshold_reached",
        limit: 5,
      });

      const matchedEvent = recent.ok
        ? (recent.events.find((e) => !month || e.payload.month === month) ??
          recent.events[0] ??
          null)
        : null;

      const resolvedMonth =
        month ??
        (typeof matchedEvent?.payload.month === "string"
          ? matchedEvent.payload.month
          : new Date().toISOString().slice(0, 7));

      const year = Number(resolvedMonth.slice(0, 4));
      const mon = Number(resolvedMonth.slice(5, 7));
      const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
      const startDate = `${resolvedMonth}-01`;
      const endDate = `${resolvedMonth}-${String(lastDay).padStart(2, "0")}`;

      const launch = await launchSalesReportWorkflow(ctx, {
        reportYear: year,
        startDate,
        endDate,
      });
      if ("errorResult" in launch && launch.errorResult) {
        return launch.errorResult;
      }

      const msg = matchedEvent
        ? `Started report task ${launch.runId} for ${resolvedMonth} in reaction to event ${matchedEvent.eventId} (threshold crossed).`
        : `Started report task ${launch.runId} for ${resolvedMonth}.`;

      return {
        content: [{ type: "text", text: msg }],
        structuredContent: {
          organizationId: ctx.orgId,
          triggeredFromEventId: matchedEvent?.eventId ?? null,
          taskId: launch.runId,
          reportYear: year,
          startDate,
          endDate,
          message: msg,
        },
      };
    }
  );

  return server;
}
