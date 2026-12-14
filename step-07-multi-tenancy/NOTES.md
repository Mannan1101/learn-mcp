# Step 07: Multi-Tenant MCP Servers and Databases

Live MCP URL: `https://learn-mcp-step-07.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-07` deploys on Cloudflare Workers with Better Auth D1 (`learn-mcp-step-07-auth`), Workers KV (`SETTINGS_KV`), shared-tier Neon Hyperdrive (`HYPERDRIVE` -> `learn_mcp_step_07_shared`) and dedicated enterprise Neon Hyperdrive (`ENTERPRISE_HYPERDRIVE` -> `learn_mcp_step_07_enterprise`), passes `test/tenancy/` + `npm run check:queries`, documents the isolation model in [TENANCY.md](./TENANCY.md), and includes `claude.png` and `chatgpt.png`.

## What Was Built

- **Tenant Context & Helpers (`src/tenant.ts`):** `resolveTenantContext()` reads `{ orgId, userId, role, tier, dbBinding }` live from D1 (`"member"` + `"tenants"`) on every `/mcp` call, failing closed on removal (`403`). Exports `tenantKey()`, `tenantObjectName()`, `tenantOrgObjectName()`, `createTenantEnvelope()`, and `assertTenantEnvelope()`.
- **Tenant Router (`src/db.ts`):** `forTenant(env, ctx, fn)` routes shared companies to `env.HYPERDRIVE` (with `FORCE ROW LEVEL SECURITY`) and dedicated enterprise companies to `env.ENTERPRISE_HYPERDRIVE` (`learn_mcp_step_07_enterprise`), setting `set_config('app.tenant_id', $1, true)` inside each transaction.
- **Unified Tenant Migrations (`npm run db:migrate:all`):** `scripts/migrate.ts` applies numbered migrations `001`–`007` across every registered tenant database in one command.
- **Company, Settings & Membership Tools (`src/server.ts`):**
  - `get_order`, `list_orders`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs`
  - `list_my_companies` (reconnect to switch companies; no switch tool)
  - `get_company_settings` & admin-only `update_company_settings` (Neon RLS + KV cache under `org:<orgId>:settings`)
  - Admin-only `invite_member` & `remove_member` + `/accept-invite` UI enforcing verified-email match
  - Resource `stockroom://company/profile`
- **Tenancy Decision Record:** [TENANCY.md](./TENANCY.md)

## Prompts to Test in Claude & ChatGPT

1. **List & settings isolation (User A vs User B):**
   ```text
   List my companies and show our company settings and 5 most recent orders.
   ```
2. **Admin-only write check (member refused, admin allowed):**
   ```text
   Update our company currency to USD and high-value order threshold to 25000.
   ```
3. **Cross-company refusal check (guessed order ID from the other user's company):**
   ```text
   Look up order <ORDER_ID_FROM_OTHER_COMPANY> using get_order.
   ```
4. **Reconnect as a second company (multi-company consent picker):**
   ```text
   Show which company is currently active via list_my_companies.
   ```

## Client Verification

- **Live Deploy:** `https://learn-mcp-step-07.adulmannan22.workers.dev/mcp` (D1 `learn-mcp-step-07-auth`, KV `SETTINGS_KV`, Hyperdrive shared + dedicated enterprise Neon databases; `vitest run` passed 5/5, `check:queries` passed 31/31).
- **Claude (`claude.ai`, User 1 / Company 1):** Connected via OAuth ([claude-mcp.png](./claude-mcp.png)) and verified own company data/settings/order creation plus refusal on User 2's order ID ([tep-07-multi-tenancyclaude1.png](./tep-07-multi-tenancyclaude1.png), [tep-07-multi-tenancyclaude2.png](./tep-07-multi-tenancyclaude2.png)).
- **ChatGPT (User 2 / Company 2):** Connected via OAuth with a separate account ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified isolated company data + `Not found` cross-company refusal on User 1's order ID ([step-07-multi-tenancy-chatpgt1.png](./step-07-multi-tenancy-chatpgt1.png), [step-07-multi-tenancy-chatgpt2.png](./step-07-multi-tenancy-chatgpt2.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own before checking Answers: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

1. I learned how multi-tenancy works and how to isolate company data securely using shared and dedicated databases.
2. I tested tenant isolation, role-based permissions, OAuth authentication, and cross-company access denial using Claude and ChatGPT.
3. I successfully completed and deployed Step 07 on Cloudflare, gaining practical experience in building and testing secure multi-tenant MCP servers.
