# Tenancy Decision Record & Architecture (`step-07-multi-tenancy`)

## 1. Isolation Models Compared

| Dimension | 1. Shared Schema + Forced RLS (Pool) | 2. Schema per Tenant (Bridge) | 3. Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Data isolation boundary** | Postgres `FORCE ROW LEVEL SECURITY` (`app.tenant_id` set per transaction) + `org_id` in every PK/FK | Separate Postgres schema (`org_<id>.orders`) per company | Separate Neon database (`learn_mcp_step_07_enterprise`) + dedicated Hyperdrive config (`ENTERPRISE_HYPERDRIVE`) |
| **Cost & pooling efficiency** | Lowest cost; one shared connection pool (`HYPERDRIVE`) serves hundreds of SMBs | Medium cost; shared server pool, high catalog table count at scale | Higher cost; separate Hyperdrive config + dedicated database per enterprise tenant |
| **Schema migrations** | Single migration pass per DB | Must loop DDL across every tenant schema (`N` schemas); slow lock risk | Automated `npm run db:migrate:all` iterates all registered tenant DBs in one run |
| **Noisy neighbours** | Shared compute & I/O; mitigated via query limits and thresholds | Still shares single database compute/WAL | Stronger isolation per database/branch |
| **Backups & compliance** | Shared snapshots; logical restore by `org_id` | Complex per-schema restore | Easy per-company restore/export and compliance separation |

## 2. Recommendation & Design Choice

Stockroom serves many small distributors on a shared plan and enterprise retailers requiring strict physical separation:
- **Default (`shared` tier):** Shared Neon database (`learn_mcp_step_07_shared`) reached through `HYPERDRIVE`, guarded by `NOBYPASSRLS` role `stockroom_app`, `forTenant()` per-transaction `set_config('app.tenant_id', $1, true)`, `FORCE ROW LEVEL SECURITY`, and explicit `WHERE org_id = $1` in every query.
- **Enterprise (`dedicated` tier):** Dedicated Neon database (`learn_mcp_step_07_enterprise`) reached through `ENTERPRISE_HYPERDRIVE`, routed automatically from D1's `tenants` table (`org_id`, `tier`, `db_binding`). All tools stay completely unaware of which tier or database handles the request, and `npm run db:migrate:all` applies `001`–`007` across every database in lockstep.

## 3. Inventory of Company Data Surfaces & Tenant Context

| Surface | Where It Lives | How Tenant Context Reaches It |
| --- | --- | --- |
| **MCP Tools** (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order`) | Cloudflare Worker -> Neon | `resolveTenantContext(env.AUTH_DB, userId, orgId)` reads verified token `sub` & `orgId`, re-checks `"member"` + `"tenants"` in D1 on every request, runs inside `forTenant(env, ctx, fn)`. |
| **Company Tools** (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`) | D1 `"member"` / `"invitation"` + Neon `company_settings` + KV `SETTINGS_KV` | Scoped to `ctx.orgId` & `ctx.userId` from token only; admin mutations require `role IN ('admin','owner')`; zero tools accept `org_id` or `user_id` arguments. |
| **MCP Resource** (`stockroom://company/profile`) | D1 + Neon `company_settings` | Reads `requireTenantContext()` exclusively; returns only the signed-in token's active company. |
| **Workers KV Cache** (`SETTINGS_KV`) | Cloudflare KV | Every key built via `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`; invalidated immediately on `update_company_settings`. |
| **Future Durable Objects & Background Work** (`src/tenant.ts`) | Steps 11–15 | `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`), `tenantOrgObjectName(ctx)` (`org:<orgId>:<name>`), and `TenantEnvelope` (`{ orgId, userId, requestId }`). |

## 4. Invitation Verification Limit (No Email Provider)

This server has no outbound SMTP/email provider:
- `invite_member` records a pending row in D1 `"invitation"` for `(orgId, email, role)`.
- `POST /api/mcp/accept-invite` (and `/accept-invite`) **refuses** unauthenticated requests (`401`), **refuses** users whose `emailVerified` flag is false (`403`), and **refuses** email mismatches (`403`) — preventing anyone from hijacking an invitation via link alone. Without SMTP verification links, new email+password accounts require server-side verification (or enterprise OIDC SSO) before accepting invitations.

## 5. Multi-Company Consent Flow (Zero-Loop Design)

During OAuth `/consent`, the user picks a company from `/api/mcp/my-companies`, which calls `POST /api/mcp/select-company` to persist `"session"."activeOrganizationId"` in D1, then directly posts `/api/auth/oauth2/consent` to redirect straight to the client callback (never looping back through `/api/auth/oauth2/authorize`). `customAccessTokenClaims` reads the selected `"session"."activeOrganizationId"` (verified against `"member"`) when signing the access token.

## 6. Cross-Tenant Proof (`test/tenancy/`)

- Automated Vitest suites in `test/tenancy/tenant-helpers.test.ts` and `test/tenancy/isolation.test.ts` run under `npm test` against both **Company A (`shared` -> `HYPERDRIVE`)** and **Company B (`dedicated` -> `ENTERPRISE_HYPERDRIVE`)**, verifying:
  - Guessed cross-tenant order ID (`get_order`), customer ID (`create_order`), resource URI (`stockroom://company/profile`), and direct KV keys never leak data across tenants.
  - Queries run without `WHERE org_id` are still blocked by `FORCE ROW LEVEL SECURITY` (`stockroom_app`), while `npm run check:queries` blocks missing SQL `org_id` filters statically.
  - Member vs admin enforcement (`403`), immediate revocation after `remove_member` / demotion even with a live JWT, rejection of tool arguments injecting `org_id`/`user_id`, strict invitation email verification checks, and multi-company `/consent` token switching.
