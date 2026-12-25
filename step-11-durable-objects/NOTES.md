# Step 11 Notes — Per-User State with Durable Objects

- **Deployed MCP URL:** `https://learn-mcp-step-11.abdul-mannan110.workers.dev/mcp`
- **Worker:** `learn-mcp-step-11`
- **Auth DB (D1):** `learn-mcp-step-11-auth`
- **Neon Branch DBs:** `learn_mcp_step-11_shared`, `learn_mcp_step-11_enterprise`
- **Durable Object Binding:** `USER_STATE` -> `UserState` (SQLite-backed DO via `new_sqlite_classes`)

## What Was Built
1. **`UserState` Durable Object (`src/user-state.ts`, exported in `src/index.ts`):**
   - Named strictly from the verified tenant & user via `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`), never from tool input. Two users sharing a `userId` in different companies never touch the same DO instance.
   - Keeps `/mcp` completely stateless via `createMcpHandler(() => createServer())`; application draft & rate-limit state lives in the DO behind verified OAuth claims.
2. **Multi-Call Draft Order Flow (`src/server.ts`, `db/migrations/011_draft_idempotency.sql`):**
   - `add_to_draft`: merges customer, date, status, and product lines into `UserState` and schedules a 24-hour alarm (`24 * 60 * 60 * 1000` ms).
   - `view_draft`: returns current draft contents and remaining per-minute write quota (`readOnlyHint: true`).
   - `clear_draft`: discards active draft and deletes its alarm (`destructiveHint: true`).
   - `submit_draft`: validates customer + line items, commits the order transactionally in Neon (idempotent by `draft_id`), and clears the DO draft only after Neon succeeds.
3. **Exact Per-User Write Rate Limit & Alarm Cleanup:**
   - Every write tool (`add_to_draft`, `clear_draft`, `submit_draft`, `create_order`, `update_company_settings`, `add_policy_document`, `update_company_playbook`, `invite_member`, `remove_member`) checks `UserState.checkAndConsumeWriteLimit()` (max 20 write calls / 60s sliding window).
   - Exceeding 20/min returns a clear recoverable error telling the model the exact wait time (`retryAfterSeconds`, `resetAt`) and not to retry sooner.
   - `UserState.alarm()` removes drafts left untouched for 24 hours; when no requests arrive, the DO stays dormant until Cloudflare wakes it for the alarm.

## Prompts to Test in Claude & ChatGPT
1. **Multi-call draft workflow -> `submit_draft`:**
   - Prompt 1: `Look up our Stockroom customers and products, then start a draft order for the first customer with 2 units of SKU-RICE5.`
   - Prompt 2: `Add 3 units of SKU-TEA1 to my draft order and mark it fulfilled.`
   - Prompt 3: `View my draft order and submit it.`
2. **Trigger the 20/min write rate limit:**
   - Prompt: `Call clear_draft 22 times cleanly in rapid succession and report the exact tool responses.` *(Once 20 writes pass in 60 seconds, the next calls return the rate-limit error with retry time.)*
3. **Inspect Durable Objects in Cloudflare Dashboard:**
   - Open Cloudflare Dashboard -> **Workers & Pages** -> **`learn-mcp-step-11`** -> **Settings / Bindings** (`USER_STATE`) and **Durable Objects** tab to view active `UserState` instances & storage metrics.

## Verification
- `npm run check:queries`: all 41 business SQL queries include explicit `org_id` scoping.
- `npm run build:widgets` & `npm run typecheck`: passed cleanly.
- `npm test`: passed (`Test Files 4 passed (4)`, `Tests 11 passed (11)` — Durable Object `org:<orgId>:user:<userId>` isolation, 24h `alarm()` draft expiry, 25-call simultaneous parallel rate limit, multi-call `submit_draft`, plus tenant-helpers, widgets, and skills tests).

## Client Verification
- **Claude (`claude.ai`):** Connected to `https://learn-mcp-step-11.abdul-mannan110.workers.dev/mcp` via OAuth ([claude_mcp.png](./claude_mcp.png)) and verified the multi-call draft order workflow and submission ([claude_prompt1.png](./claude_prompt1.png), [claude_prompt2.png](./claude_prompt2.png), [claude_prompt3.png](./claude_prompt3.png)).
- **ChatGPT:** Connected as a custom MCP server ([chatgpt_mcp.png](./chatgpt_mcp.png)) and verified multi-call draft order creation, updates, fulfillment, and submission ([chatgpt_prompt1.0.png](./chatgpt_prompt1.0.png), [chatgpt_prompt1.1.png](./chatgpt_prompt1.1.png), [chatgpt_prompt2.png](./chatgpt_prompt2.png), [chatgpt_prompt3.png](./chatgpt_prompt3.png)).

## Reflection
1. **What I learned:** I successfully deployed Step 11 using Cloudflare Durable Objects and verified the live MCP server.
2. **What was hard and how I got past it:** I connected both Claude and ChatGPT and tested the complete multi-call draft order workflow, including creating, updating, fulfilling, and submitting orders.
3. **What I will learn next on my own:** I learned how Durable Objects maintain per-user state and how MCP tools support continuous workflows across AI clients.
