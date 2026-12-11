# Step 05: Relational Databases and Normal Forms with Neon

Live MCP URL: `https://learn-mcp-step-05.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-05` is deployed on Cloudflare Workers at `/mcp` connected to its Neon `step-05` branch via `DATABASE_URL` secret, numbered migrations (`001`–`004`) pass cleanly, `describe_schema`, `answer_business_question`, and `compare_designs` answer scoped to the signed-in user's company, and screenshots (`claude.png`, `chatgpt.png`) are committed.

## Files in This Step

- `package.json` — Adds `pg@8.23.1` (`node-postgres`) + `@types/pg`, plus `db:migrate` and `db:seed` scripts alongside Better Auth + D1 dependencies.
- `wrangler.jsonc` — Configures Worker `learn-mcp-step-05` (`compatibility_date: "2026-12-11"`), dedicated D1 (`learn-mcp-step-05-auth`), and `BETTER_AUTH_URL` (removes `NOTES` KV binding).
- `db/migrations/001_staging_flat_sales.sql` — Loads a year of flat sales spreadsheet rows into `staging.flat_sales` with intentional anomalies.
- `db/migrations/002_1nf_sales.sql` — Normalizes repeating product groups into atomic rows in `sales_1nf.order_lines`.
- `db/migrations/003_2nf_sales.sql` — Removes partial dependencies on composite keys (`sales_2nf.orders`, `sales_2nf.products`, `sales_2nf.order_items`).
- `db/migrations/004_3nf_sales.sql` — Creates the 3NF tables (`categories`, `customers`, `products`, `orders`, `order_items`) with `(org_id, ...)` composite PKs/FKs and `CHECK`/`UNIQUE` constraints.
- `scripts/migrate.ts` & `scripts/seed-org.ts` — Applies numbered SQL migrations once in order (`schema_migrations`) and copies demo data into any company ID.
- `src/db.ts` — Connects to Neon with `pg.Client` (attaching an `error` listener to every client) and provides `copyDemoSalesToOrg`.
- `src/server.ts` — Exposes three read-only, fixed-SQL, tenant-scoped tools: `describe_schema`, `answer_business_question`, and `compare_designs`.
- `src/index.ts`, `src/auth.ts`, `src/auth-pages.ts`, `src/cimd-fetch.ts` — Better Auth OAuth + D1 + live membership verification protecting `/mcp`.

## Normalization Walkthrough: Spreadsheet → 1NF → 2NF → 3NF

### 0. The Flat Spreadsheet (`staging.flat_sales`) & Its Three Anomalies
Each row repeats customer name/email/city and product name/category/tax rate/price:
- **Update anomaly:** Updating Karachi Foods' city on one row leaves older rows saying `"Karachi"` while another row says `"Karachi South"`.
- **Insert anomaly:** You cannot add a new product or category until at least one customer places an order for it.
- **Delete anomaly:** Deleting a customer's only order (`ord_1008` for Multan Wholesale) would erase their product/customer details if they had only one row.

### 1. First Normal Form (`002_1nf_sales.sql`)
- **Rule:** Every cell holds one atomic value; no repeating groups.
- **What broke it:** `product_codes` and `product_names` on `ord_1005` (`"SKU-RICE5, SKU-OIL10"`) and `ord_1014` (`"SKU-TEA1, SKU-SUGAR5"`).
- **Fix:** Split comma-separated lists into atomic rows in `sales_1nf.order_lines`.

### 2. Second Normal Form (`003_2nf_sales.sql`)
- **Rule:** Every non-key column must depend on the **whole** composite primary key `(org_id, order_id, product_id)`, not just part of it.
- **What broke it:** `order_date`, `order_status`, and `customer_*` depended only on `(org_id, order_id)`; `product_name`, `category_name`, and `category_tax_rate` depended only on `(org_id, product_id)`.
- **Fix:** Moved order-level fields to `sales_2nf.orders`, product-level fields to `sales_2nf.products`, and line-item quantity/price to `sales_2nf.order_items`.

### 3. Third Normal Form (`004_3nf_sales.sql`)
- **Rule:** No non-key column may depend on another non-key column (no transitive dependencies).
- **What broke it:** In `sales_2nf.orders`, `customer_name`, `customer_email`, and `customer_city` depended on `customer_id`; in `sales_2nf.products`, `category_tax_rate` depended on `category_name`.
- **Fix:** Extracted `customers` and `categories` tables. Every table includes `org_id` in its primary key and every foreign key includes `org_id`, preventing cross-tenant references.
- **Copy kept on purpose:** `order_items.unit_price` stays on each order line (breaking strict 3NF intentionally) because historical invoice prices must not change when `products.catalog_price` is updated later (e.g., `SKU-RICE5` rising from `18.50` to `21.00`).

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
    categories ||--o{ products : "has (org_id, category_id)"
    customers ||--o{ orders : "places (org_id, customer_id)"
    orders ||--|{ order_items : "contains (org_id, order_id)"
    products ||--o{ order_items : "appears in (org_id, product_id)"

    categories {
        text org_id PK
        text category_id PK
        text name UK
        numeric tax_rate
    }
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku UK
        text name
        numeric catalog_price
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        text product_id PK,FK
        integer quantity
        numeric unit_price
    }
```

## Setup & Commands (Run Inside `step-05-relational-databases/`)

```powershell
# 1. Put your Neon branch connection string in .dev.vars (DATABASE_URL=...)
npm run db:migrate                  # Runs 001..004 migrations in order
npm run db:seed -- <your_org_id>    # Optional manual copy (also auto-seeds on first query)
npm run typecheck                   # wrangler types && tsc
npm test                            # Runs Workers + live Neon tests
npx wrangler secret put DATABASE_URL
npm run deploy
```

## Five Test Prompts for Claude & ChatGPT

1. `"Explain how our Stockroom sales database is structured and why the tables are split the way they are."` *(calls `describe_schema`)*
2. `"What was our monthly fulfilled revenue this year?"` *(calls `answer_business_question` with `monthly_revenue`)*
3. `"Who bought the most from us, and which products brought in the highest revenue?"` *(calls `best_customers` and `top_products`)*
4. `"Did historical order totals change when rice prices went up?"` *(calls `price_changes_preserved`)*
5. `"Why did the old spreadsheet give Karachi Foods two different cities?"` *(calls `compare_designs` with `customer_cities`)*

## Client Verification

- **Live Deploy:** `https://learn-mcp-step-05.adulmannan22.workers.dev/mcp` (Neon `step-05` migrations `001`–`004` applied, Better Auth D1 active, `vitest run` passed 2/2).
- **Claude (`claude.ai`):** Connected to the `/mcp` endpoint ([claude-mcp.png](./claude-mcp.png)) and verified schema explanation + revenue query in chat ([claude-chat.png](./claude-chat.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified database schema & sales query responses ([chatgpt-chat1.png](./chatgpt-chat1.png), [chatgpt-chat2.png](./chatgpt-chat2.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own (without AI or looking at code) before opening the Answers block: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

1. I learned how to create and manage relational database tables.
2. I understood how database normalization reduces duplicate data.
3. I learned how AI assistants use MCP tools to safely access database information.
