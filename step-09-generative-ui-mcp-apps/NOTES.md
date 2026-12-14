# Step 09 Notes — Generative UI with React and MCP Apps

- **Deployed MCP URL:** `https://learn-mcp-step-09.adulmannan22.workers.dev/mcp`
- **Worker:** `learn-mcp-step-09`
- **Auth DB (D1):** `learn-mcp-step-09-auth`
- **Neon Branch DBs:** `learn_mcp_step-09_shared`, `learn_mcp_step-09_enterprise`

## What was built
1. **Standard Portable MCP Apps Widgets (`widgets/` + `scripts/build-widgets.ts`):**
   - `OrdersTable` (`ui://stockroom/orders-table.html` -> `list_orders`): renders filter pills (`all`, `fulfilled`, `pending`, `cancelled`), cursor pagination (`Next` / `Prev`), and row inspection via `app.callServerTool({ name: "get_order" })`.
   - `SalesChart` (`ui://stockroom/sales-chart.html` -> `get_sales_summary`): displays total orders, units sold, and revenue KPIs plus a horizontal CSS bar chart with a toggle (`month` / `product` / `customer`) that fetches fresh summaries via `app.callServerTool`.
   - `OrderForm` (`ui://stockroom/order-form.html` -> `open_order_form`, `create_order`): company-scoped customer and product selectors, multi-line items, estimated total, and real transactional order creation via `app.callServerTool({ name: "create_order" })` + `app.updateModelContext(...)`.
2. **Portability, Security, and Text Fallbacks:**
   - Built solely with standard `@modelcontextprotocol/ext-apps` (`registerAppTool`, `registerAppResource`, `RESOURCE_MIME_TYPE`, `App`, `applyDocumentTheme`, `applyHostStyleVariables`) and React 19 (`esbuild` single-file IIFE HTML output in `src/generated/widgets.ts`). Zero client-specific APIs (`window.openai`).
   - Strict CSP metadata (`connectDomains: []`, `resourceDomains: []`) with zero external scripts or stylesheets, and plain React JSX text rendering (no `innerHTML` / `dangerouslySetInnerHTML`).
   - Light/dark theme sync via `app.getHostContext()?.theme` and `app.onhostcontextchanged`.
   - Every UI tool also returns human-readable `content` text + typed `structuredContent` so non-UI hosts work cleanly.
   - All widget-initiated tool calls execute through the OAuth-protected `/mcp` handler (`resolveTenantContext` + `forTenant` + PostgreSQL RLS).

## Prompts to test in Claude and ChatGPT
1. **Orders Table (`list_orders` -> `OrdersTable`):**
   `Show me our recent orders in Stockroom.` (Then filter by `fulfilled`, inspect a row, and click Next/Prev.)
2. **Sales Chart (`get_sales_summary` -> `SalesChart`):**
   `Give me a sales revenue breakdown by month for Stockroom.` (Then click `By product` and `By customer` inside the chart.)
3. **Order Form (`open_order_form` -> `OrderForm` -> `create_order`):**
   `Open the new order form so I can create a Stockroom order.` (Pick a customer and product lines, submit, and confirm the created order appears in `Show me our recent orders`.)

## Verification
- `npm run check:queries`: all 38 business SQL queries scoped by `org_id`.
- `npm run build:widgets`: compiled 3 self-contained React HTML bundles (`ORDERS_TABLE_HTML`, `SALES_CHART_HTML`, `ORDER_FORM_HTML`).
- `npm run typecheck`: passed (`wrangler types && tsc`).
- `npm test`: passed (`Test Files 2 passed (2)`, `Tests 6 passed (6)` — widget bundle CSP/portability, MCP `tools/list` + `resources/read` `ui://` checks, and real Neon interactive widget & cross-tenant isolation tests).

## Client Verification
- **Claude (`claude.ai`):** Connected to `https://learn-mcp-step-09.adulmannan22.workers.dev/mcp` via OAuth ([claude-mcp.png](./claude-mcp.png)) and tested the interactive MCP App widgets in chat ([claude-1.png](./claude-1.png), [claude-2.png](./claude-2.png), [claude-3.png](./claude-3.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified widget/tool responses across all workflows ([chatgpt1.png](./chatgpt1.png), [chatgpt2.png](./chatgpt2.png), [chatgpt3.png](./chatgpt3.png)).

## Reflection
1. **What I learned:** Built three React MCP App widgets: OrdersTable, SalesChart, and OrderForm using the MCP Apps SDK.
2. **What was hard and how I got past it:** Successfully passed TypeScript checks, SQL query validation, and all Vitest tests, then deployed the application live on Cloudflare.
3. **What I will learn next on my own:** Tested the MCP connection with Claude and ChatGPT, verified widget functionality, and gained practical experience with Generative UI.
