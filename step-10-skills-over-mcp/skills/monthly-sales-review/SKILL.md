---
name: monthly-sales-review
description: Guide a complete Stockroom monthly sales review using Neon analytics tools, interactive widgets, and company policy/playbook checks. Use when a user asks for a monthly sales review, revenue breakdown, performance report, or executive sales summary.
---

# Monthly Sales Review Playbook

Follow this procedure when preparing a monthly sales review for the connected Stockroom company.

## Step 1: Confirm company context & playbook
1. Confirm the active company from `stockroom://company/profile` (or `list_my_companies` if the user asks which tenant is connected). Never ask the user for an organization ID.
2. Load `skill://company-playbook/SKILL.md` (when present) and call `get_company_settings` to see the company's reporting currency, fiscal year start month, high-value threshold, targets, and sign-off steps.

## Step 2: Gather quantitative metrics (`SalesChart`)
1. Call `get_sales_summary` with `groupBy: "month"` and `status: "fulfilled"` to render the interactive sales chart and establish the monthly trend.
2. Call `get_sales_summary` with `groupBy: "product"` or `groupBy: "customer"` when the user asks for top drivers or concentration risk.

## Step 3: Inspect order activity (`OrdersTable`)
1. Call `list_orders` (for example `limit: 10`) to show recent fulfilled and pending orders in the interactive orders table.
2. If any pending, cancelled, or high-value order stands out above `highValueOrderThreshold`, call `get_order` on that specific `orderId` to inspect line items and preserved unit prices.

## Step 4: Verify policy compliance (if discounts or exceptions appear)
- If unusual pricing or approval questions arise, call `search_sales_policy` with the user's policy question and cite exact `sourceName:lineNumber` passages. If no policy passage meets the threshold, state that no matching policy was found rather than guessing.

## Step 5: Write the narrative summary
Present a concise review in three short parts:
1. **Performance vs. Target:** Summarize revenue, order counts, fulfilled share, and currency directly from tool results (no mental arithmetic).
2. **Operational Highlights & Risks:** Cite exact `orderId`s, SKUs, or policy lines for pending backlogs or top accounts.
3. **Recommended Next Actions:** Give 2–3 specific steps aligned with the company playbook's sign-off rules. Only call `open_order_form` if the user explicitly asks to place a new order.

See `references/WIDGET_GUIDE.md` for widget selection details and text-fallback behaviour.
