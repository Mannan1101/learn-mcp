# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

Live MCP URL: `https://learn-mcp-step-06.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-06` is deployed on Cloudflare Workers behind Better Auth + Hyperdrive (`caching-disabled`), connects to Neon (`learn_mcp_step_06`) as the `NOBYPASSRLS` role `stockroom_app`, enforces `FORCE ROW LEVEL SECURITY` on every business table inside `forTenant(ctx, fn)`, exposes `list_orders`, `get_sales_summary`, and `create_order` alongside the Step 05 tools, passes the data matrix + query checks, and has `claude.png` and `chatgpt.png` committed.

## Architecture & What Changed from Step 05

- **Cloudflare Hyperdrive (`HYPERDRIVE` binding):** Pools TCP connections in front of Neon (`cachingDisabled = true`). Query caching MUST stay off because Hyperdrive caches by SQL text and does not key cached responses on Postgres's transaction-local `app.tenant_id` (`set_config`), which could otherwise return one company's cached rows to another company (Lesson 19.9 / 19.10).
- **Separate Worker & Database Environment:** Step 06 runs as Worker `learn-mcp-step-06` with its own D1 (`learn-mcp-step-06-auth`) and dedicated Neon database (`learn_mcp_step_06`) so `step-05-relational-databases` remains completely untouched while graded.
- **Two Database Roles (`db/migrations/005_rls_and_connector_role.sql`):**
  - Owner role (`neondb_owner`): used only by `npm run db:migrate` and `db:seed`. Never used by the deployed Worker.
  - Connector role (`stockroom_app`): created inside a SQL migration with `LOGIN NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT` (never via the Neon console, which adds `neon_superuser` and grants `BYPASSRLS`). Has read/write row grants only, no schema DDL rights, and no `TRUNCATE`.
- **Single Tenant Transaction Helper (`forTenant` in `src/db.ts`):** Every tool call runs inside `BEGIN ... SELECT set_config('app.tenant_id', $1, true) ... COMMIT` using only `caller.orgId` from the verified Better Auth token. Setting `is_local = true` scopes `app.tenant_id` strictly to the current transaction so pooled Hyperdrive connections never leak tenant identity to the next request.
- **Lesson 19.10 Gaps Closed:**
  - `FORCE ROW LEVEL SECURITY` + policy on **all roles** using `NULLIF(current_setting('app.tenant_id', true), '')` so missing/empty tenant fails closed (`0` rows).
  - `copyDemoSalesToOrg` reads the demo snapshot in a `DEMO_ORG_ID` transaction and inserts in the target company's transaction so even forced `WITH CHECK` policies pass cleanly.
  - Identical recoverable `"Not found: customer ... was not found."` error whether an ID does not exist or belongs to another company.
  - `REVOKE TRUNCATE` + `BEFORE TRUNCATE` trigger (`forbid_business_truncate`) on every business table so neither `stockroom_app` nor `neondb_owner` can `TRUNCATE`.
  - Zero `SECURITY DEFINER` functions, non-invoker views, or materialized views; `sanitizeDbError` strips row details and DB URLs from errors/logs.

## New Production Tools (`src/server.ts`)

1. **`list_orders`** *(read-only)* — Keyset cursor pagination (`limit` 1–25, default 10) with optional `status`, `customerId`, `productId`, `startDate`, and `endDate` filters.
2. **`get_sales_summary`** *(read-only)* — Aggregated `orderCount`, `unitsSold`, and `revenue` totals grouped by `month`, `product`, or `customer` with optional date range & status filters.
3. **`create_order`** *(transactional write)* — Strict Zod validation, verifies customer & products within the caller's company, inserts `orders` + `order_items` inside one `forTenant` transaction copying `products.catalog_price` into `order_items.unit_price`, and rolls back completely if any line fails.

## Data Matrix & Planted Bugs: Which Check Catches Which

| Bug Planted | Caught by Data Matrix (Runtime RLS)? | Caught by Query Check (`check:queries` / `test`)? | Why |
| --- | --- | --- | --- |
| **1. Policy has `WITH CHECK (true)`** | **Yes** | No | Tenant B can insert rows stamped with `orgA` under a permissive `WITH CHECK (true)` policy, whereas the real policy throws a Postgres RLS violation (`42501`). |
| **2. Query executes outside `forTenant`** | **Yes** | Partial | Without `set_config('app.tenant_id', ..., true)`, `stockroom_app` fails closed (returns `0` rows instead of the tenant's rows) and never sees cross-tenant data; a buggy `BYPASSRLS` query outside `forTenant` fails isolation checks immediately. |
| **3. SQL query omits `WHERE org_id`** | **No** (hidden by RLS at runtime!) | **Yes** (`npm run check:queries` + Vitest `TOOL_BUSINESS_QUERIES` check) | Because `FORCE ROW LEVEL SECURITY` still filters rows in Postgres, a data matrix cannot detect a missing `org_id` predicate in application SQL. Inspecting every SQL statement ensures defense in depth even if RLS were misconfigured. |

## Verification Prompts for Claude & ChatGPT

1. **Page through orders (`list_orders`):**
   ```text
   Show me our fulfilled orders sorted newest first, 5 per page, and then fetch the next page using the cursor.
   ```
2. **Sales summary (`get_sales_summary`):**
   ```text
   Give me a sales summary grouped by product and also by customer.
   ```
3. **Create a new order in a transaction (`create_order`):**
   ```text
   Create a new pending order for customer cust_kf with 3 units of SKU-RICE5 and 2 units of SKU-OIL10, then list our recent orders to confirm it is saved with today's catalog prices.
   ```

## Client Verification

- **Live Deploy:** `https://learn-mcp-step-06.adulmannan22.workers.dev/mcp` (connected via Hyperdrive `9cd58665fd6f4201b73815d1b7885e76` with caching off to Neon `learn_mcp_step_06`, `vitest run` 2/2 passing, `check:queries` 27/27 passing).
- **Claude (`claude.ai`):** Connected via OAuth ([claude-mcp.png](./claude-mcp.png)) and verified order pagination + order creation in chat ([claude-chat.png](./claude-chat.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified paging orders and creating a new order in chat ([chatgpt-chat.png](./chatgpt-chat.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own before checking the Answers block: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

1. I learned how to use Neon database with Cloudflare Hyperdrive.
2. I understood tenant isolation and Row Level Security (RLS) to protect customer data.
3. I learned how to create orders, manage pagination, test tools, and deploy an MCP server.
