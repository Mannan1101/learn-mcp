# Stockroom Widget Selection Guide

Choose the interactive MCP App tool matching the user's intent, while relying on each tool's text + `structuredContent` fallback on clients without MCP Apps rendering:

| User intent | Tool | Widget URI |
| --- | --- | --- |
| Trends, revenue by month/product/customer, KPIs | `get_sales_summary` | `ui://stockroom/sales-chart.html` |
| Browsing, filtering, or inspecting individual orders | `list_orders` | `ui://stockroom/orders-table.html` |
| Creating a new sales order | `open_order_form` | `ui://stockroom/order-form.html` |

All widget callbacks (`callServerTool`) execute through the same OAuth-protected `/mcp` endpoint and PostgreSQL `FORCE ROW LEVEL SECURITY` transaction as direct tool calls.
