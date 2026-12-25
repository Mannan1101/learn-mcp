# Step 13 Notes — Durable Jobs with Cloudflare Workflows

- **Deployed MCP URL:** `https://learn-mcp-step-13.abdul-mannan110.workers.dev/mcp`
- **Worker:** `learn-mcp-step-13`
- **Workflow Binding:** `SALES_REPORT_WORKFLOW` -> `GenerateSalesReportWorkflow` (`learn-mcp-step-13-sales-report`)
- **Auth DB (D1):** `learn-mcp-step-13-auth`
- **Neon Branch DBs:** `learn_mcp_step-13_shared`, `learn_mcp_step-13_enterprise`

## What Was Built
1. **Durable Annual Sales Report Workflow (`src/report-workflow.ts`, exported in `src/index.ts`):**
   - `verify-starter-and-init-report`: checks D1 membership and idempotently initializes `(org_id, run_id)` in `sales_reports` (`ON CONFLICT DO NOTHING`).
   - `aggregate-year-sales-in-pages`: pages through fulfilled orders in Neon (`ORDER BY order_date ASC, order_id ASC`, 50 orders per page) inside `forTenant(...)`, computing monthly revenue, top products, and top customers.
   - `save-awaiting-approval-report`: idempotently upserts summary metrics and JSON into `sales_reports` keyed by `(org_id, run_id)` so retries never duplicate reports.
   - `settle-before-approval` (`step.sleep` 1s) + `wait-for-manager-approval` (`step.waitForEvent("report-approval", timeout: "24 hours")`): pauses durably with zero Worker CPU cost until an admin approves.
   - `verify-authority-and-publish`: right before setting `status = 'published'`, re-checks D1 that BOTH the run starter is still an active member and the approver is still an admin; if either lost authority, marks the report `refused` without publishing.
2. **Three MCP Tools (`src/server.ts`, `db/migrations/013_sales_reports.sql`):**
   - `start_sales_report`: records the pending run in Neon, triggers `SALES_REPORT_WORKFLOW.create({ id: runId, params: { ..., envelope } })`, and immediately returns `{ runId, status: "running" }`.
   - `get_report_status`: reads `sales_reports` strictly for `ctx.orgId` (under `FORCE ROW LEVEL SECURITY`) plus runtime status from `SALES_REPORT_WORKFLOW.get(runId).status()`, returning concise summary data instead of raw order pages.
   - `approve_report`: admin-only tool (`isCompanyAdmin(ctx)`) that validates ownership of `runId` and calls `instance.sendEvent({ type: "report-approval", payload })`.

## Prompts to Test in Claude & ChatGPT
1. **Start year-end report:**
   `Start an annual Stockroom sales report for 2026 using start_sales_report and tell me the runId.`
2. **Check status until ready for approval:**
   `Check get_report_status for that runId until it pauses in awaiting_approval and show me the summary.`
3. **Approve and verify publication:**
   `Approve that report run using approve_report, then check get_report_status to confirm it is published.`
4. **Watch runs in Cloudflare Dashboard:**
   - Open Cloudflare Dashboard -> **Workers & Pages** -> **Workflows** -> **`learn-mcp-step-13-sales-report`** -> **Instances** to inspect completed steps, `waitForEvent` pauses, and logs.

## Verification
- `npm run check:queries`: all 58 business SQL queries include explicit `org_id` scoping.
- `npm run build:widgets` & `npm run typecheck`: passed cleanly.
- `npm test`: passed (`Test Files 6 passed (6)`, `Tests 14 passed (14)` — durable sales report lifecycle + step replay idempotency, manager `step.waitForEvent` approval gate, approver demotion runtime refusal, cross-company isolation, plus Queues, Durable Objects, skills, widgets, and tenant-helpers).

## Client Verification
- **Claude (`claude.ai`):** Connected to `https://learn-mcp-step-13.abdul-mannan110.workers.dev/mcp` via OAuth ([claude_mcp.png](./claude_mcp.png)) and ran the full 2026 annual sales report Workflow (`start_sales_report` -> `get_report_status` -> `approve_report` -> `published`, 21 orders, 738 units, PKR 13,287 revenue) ([claude_prompt1.png](./claude_prompt1.png), [claude_prompt2.png](./claude_prompt2.png), [claude_prompt3.png](./claude_prompt3.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt_mcp.png](./chatgpt_mcp.png)) and verified matching 2026 annual report generation, approval, and publication ([chatgpt_prompt1.png](./chatgpt_prompt1.png), [chatgpt_prompt2.png](./chatgpt_prompt2.png), [chatgpt_prompt3.png](./chatgpt_prompt3.png), [chatgpt_prompt3.1.png](./chatgpt_prompt3.1.png)).

## Reflection
1. **What I learned:** I successfully connected the Step 13 MCP server with Claude and ChatGPT.
2. **What was hard and how I got past it:** I started, monitored, approved, and published the 2026 annual sales report in both platforms.
3. **What I will learn next on my own:** Both platforms generated matching results: 21 orders, 738 units, and PKR 13,287 revenue.
