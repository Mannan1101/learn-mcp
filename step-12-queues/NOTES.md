# Step 12 Notes — Background Work with Queues

- **Deployed MCP URL:** `https://learn-mcp-step-12.abdul-mannan110.workers.dev/mcp`
- **Worker:** `learn-mcp-step-12`
- **Auth DB (D1):** `learn-mcp-step-12-auth`
- **Neon Branch DBs:** `learn_mcp_step-12_shared`, `learn_mcp_step-12_enterprise`
- **Queues:** `learn-mcp-step-12-order-imports` (producer + consumer) and `learn-mcp-step-12-order-imports-dlq` (dead-letter queue consumer)

## What Was Built
1. **Queue Producer & CSV Validation (`src/queues.ts`, `src/server.ts`):**
   - `bulk_import_orders`: accepts CSV text (`customer_id,sku,quantity,order_date,status`, capped at 100 KB / 500 rows), validates the header and size, inserts an `imports` row in Neon for the caller's verified company, splits rows into 50-row messages stamped with `createTenantEnvelope(ctx)`, sends them to `learn-mcp-step-12-order-imports`, and immediately returns `{ importId, status: "queued", totalRows, batchCount }`.
   - Note on **File Uploads (`ext-file-uploads`)**: While CSV travels in tool arguments it stays capped at 100 KB / 500 rows to protect model context. Once MCP's File Uploads extension lands across clients, `bulk_import_orders` can switch to returning a pre-signed Cloudflare R2 upload URL scoped under an `org:<orgId>:` key and queueing directly from R2 without passing CSV bytes through chat context.
2. **Idempotent Consumer, Authority Re-Check & DLQ (`db/migrations/012_imports.sql`, `src/index.ts`, `src/queues.ts`):**
   - `orders` has a partial unique index `(org_id, import_id, import_row_number) WHERE import_id IS NOT NULL`. Valid rows insert via `ON CONFLICT DO NOTHING RETURNING order_id`, and `order_items` only insert when a new `order_id` returns — so duplicate/retried batch deliveries never create duplicate orders or double-count progress.
   - Before writing any batch, the consumer validates `assertTenantEnvelope`, re-checks D1 membership and role via `resolveTenantContext`, and verifies `imports.import_id` belongs to that company. If the caller was removed mid-import, the consumer marks the import `refused` and stops writing remaining batches.
   - Row-level validation/lookup errors (bad customer, unknown SKU, invalid quantity, impossible date like `2026-02-31`) record clear reasons in `import_row_errors` and ack the message; only transient DB/network errors trigger `msg.retry()`.
   - A consumer bound to `learn-mcp-step-12-order-imports-dlq` records any un-imported rows from dead-lettered messages into `import_row_errors` and marks the import `completed_with_errors` so no import stays queued forever.
3. **Caller-Scoped Status Tool (`get_import_status`):**
   - Queries `imports` scoped to `org_id = $1 AND created_by_user_id = $2` and summarizes `rowsDone`, `rowsFailed`, refusal reasons, and up to 15 sample failed rows.

## Sample CSV & Test Prompts for Claude & ChatGPT
*(Replace `<CUSTOMER_ID>` with a valid company customer ID from `list_orders` or `open_order_form`, e.g. `cust_kf`.)*

```csv
customer_id,sku,quantity,order_date,status
cust_kf,SKU-RICE5,3,2026-12-10,fulfilled
cust_kf,SKU-TEA1,5,2026-12-11,pending
cust_unknown,SKU-RICE5,2,2026-12-12,pending
cust_kf,SKU-RICE5,4,2026-02-31,pending
```

1. **Start background bulk import:**
   `Use bulk_import_orders to import this CSV and give me the importId:` *(paste the CSV above)*
2. **Poll status & inspect failures:**
   `Check get_import_status for that importId until it finishes, and tell me how many orders imported and why any rows failed.`
3. **Inspect Queues in Cloudflare Dashboard:**
   - Open Cloudflare Dashboard -> **Workers & Pages** -> **Queues** to view `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` metrics, backlog, and delivery logs.

## Verification
- `npm run check:queries`: all 52 business SQL queries include explicit `org_id` scoping.
- `npm run build:widgets` & `npm run typecheck`: passed cleanly.
- `npm test`: passed (`Test Files 5 passed (5)`, `Tests 13 passed (13)` — CSV parser + 50-row batch chunking, duplicate batch idempotency, DLQ completion, runtime membership removal refusal, forged cross-company queue envelope rejection, plus Durable Objects, skills, widgets, and tenant-helpers).

## Client Verification
- **Claude (`claude.ai`):** Connected to `https://learn-mcp-step-12.abdul-mannan110.workers.dev/mcp` via OAuth ([claude_mcp.png](./claude_mcp.png)) and verified queued CSV import (`bulk_import_orders`) and per-row failure reporting via `get_import_status` ([claude_chat1.png](./claude_chat1.png), [claude_chat2.png](./claude_chat2.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt_mcp.png](./chatgpt_mcp.png)) and verified background bulk CSV import and status polling ([chatgpt_chat1.png](./chatgpt_chat1.png), [chatgpt_chat2.png](./chatgpt_chat2.png), [chatgpt_chat3.png](./chatgpt_chat3.png)).

## Reflection
1. **What I learned:** I learned how Cloudflare Queues process order imports asynchronously using producers and consumers.
2. **What was hard and how I got past it:** I understood how idempotency and retries prevent duplicate orders and handle temporary failures.
3. **What I will learn next on my own:** I learned how Dead Letter Queues (DLQ) and tenant security make order imports more reliable and secure.
