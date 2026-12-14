# Step 08: Search by Meaning with pgvector: Answers That Cite or Abstain

Live MCP URL: `https://learn-mcp-step-08.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-08` is deployed on Cloudflare Workers with Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions), pgvector + HNSW indexes in Neon under `FORCE ROW LEVEL SECURITY`, exposes `search_sales_policy`, `find_products`, and `add_policy_document`, passes `npm run eval:retrieval` and `npm test`, and includes Milestone 2 project defence link + `claude.png` and `chatgpt.png`.

## What Was Built

- **pgvector Schema & HNSW Index (`db/migrations/008_pgvector_policies.sql`, `009_pgvector_hnsw_index.sql`):**
  - Enabled Neon's `vector` extension (`vector(1024)` matching `@cf/baai/bge-m3`) on both `learn_mcp_step_08_shared` and `learn_mcp_step_08_enterprise`.
  - Created `policy_documents` and `policy_passages` with `(org_id, document_id, line_number)` composite keys, `TRUNCATE` guards, and `FORCE ROW LEVEL SECURITY` (`USING` & `WITH CHECK` on `app.tenant_id`).
  - Added `description`, `description_embedding vector(1024)`, and `SKU-COLD20` ("20L Insulated Vaccine Carrier") to `products`.
  - Added HNSW indexes (`idx_policy_passages_embedding_hnsw`, `idx_products_description_hnsw`) and full-text `GIN` index (`idx_policy_passages_search_tsv`).
- **Embeddings & Deterministic Test Embedder (`src/embeddings.ts`):**
  - Uses Cloudflare Workers AI `@cf/baai/bge-m3` (`env.AI`) in production and validates every vector strictly equals `1024` finite numbers.
  - Uses deterministic `test-bge-m3-1024` in CI/Vitest (`remoteBindings: false`, `EMBED_MODE=test`) so tests run cleanly without network or API keys.
- **Three Semantic Search & Governance Tools (`src/server.ts`):**
  - `search_sales_policy` — embeds the user's question, searches only the verified company's `policy_passages` inside `forTenant()`, cites `sourceName` + `lineNumber`, and returns `abstained: true` below threshold (`0.42`).
  - `find_products` — hybrid semantic vector search + exact `SKU-...` matching on `products` descriptions.
  - `add_policy_document` — admin-only tool that splits new policy text into numbered lines (up to 40 rules / 8,000 chars), embeds them with `@cf/baai/bge-m3`, and atomically replaces the company's document passages.

## Retrieval Evaluation (`evals/retrieval.json`)

- **Threshold:** `policyThreshold = 0.42`, `productThreshold = 0.32`
- **Found in top 3:** `10/10` (5/5 `standard` 10%-discount company + 5/5 `enterprise` 5%-discount company)
- **Correct abstentions:** `2/2` (`std-abstain`, `ent-abstain`)
- **Hybrid product search:** `3/3` (`SKU-COLD20` semantic cold-chain hit + `SKU-TEA1`, `SKU-RICE5` exact-code matches)

## EXPLAIN & Cost Estimate

- **Why Sequential Scan Wins at Small Table Size:** At <1,000 passages per company, `EXPLAIN` selects a `Seq Scan` filtered by `org_id` (~1–5 ms) because scanning a few pages in memory is faster and 100% exact compared to traversing an HNSW graph. HNSW starts outperforming exact scans as tables grow into tens of thousands of passages across tenants.
- **Storage & Workers AI Cost per 1,000 Passages:**
  - `1,000 × 1,024 × 4 bytes` ≈ `4 MB` raw vector storage (plus ~4–6 MB for HNSW graph + passage text/indexes ≈ `10 MB`).
  - At ~40 tokens/passage (~40,000 tokens total for 1,000 passages), `@cf/baai/bge-m3` on Workers AI fits well inside Cloudflare's daily 10,000 free Neurons allowance (or ~$0.01–$0.02/M tokens beyond free tier).

## Prompts to Test in Claude & ChatGPT

1. **Company 1 (Claude) vs Company 2 (ChatGPT) — same question, different policy limits:**
   ```text
   Can I give a 15% discount to a new customer? Please cite the exact policy document and line number.
   ```
   *(Company 1 cites `discounts.md line 1` -> **10% max**; Company 2 cites `discounts.md line 1` -> **5% max**.)*
2. **Off-topic abstention check (include in screenshot alongside cited answer):**
   ```text
   Can sales reps expense international airline lounge passes on travel receipts?
   ```
3. **Product search by meaning (`find_products`):**
   ```text
   Do we sell something for keeping vaccines cold?
   ```

## Client Verification

- **Live Deploy:** `https://learn-mcp-step-08.adulmannan22.workers.dev/mcp` (Workers AI `@cf/baai/bge-m3` 1,024 dims, pgvector + HNSW on Neon under `FORCE ROW LEVEL SECURITY`, `eval:retrieval` 10/10 hits + 2/2 abstentions + 3/3 hybrid product matches, `vitest run` 5/5 passing).
- **Claude (`claude.ai`, User 1 / Company 1):** Connected via OAuth ([claude-mcp.png](./claude-mcp.png)) and verified cited policy rule, off-topic abstention, and semantic product search (`SKU-COLD20`) in chat ([claude-chat.png](./claude-chat.png)).
- **ChatGPT (User 2 / Company 2):** Connected as a custom MCP server ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified company-specific policy citation, abstention, and product lookup in chat ([chatgpt-chat1.png](./chatgpt-chat1.png), [chatgpt-chat2.png](./chatgpt-chat2.png), [chatgpt-chat3.png](./chatgpt-chat3.png)).

## Milestone 2 Project Defence

Project defence video: https://youtu.be/3CRqcj7vN9g

## Practice Questions

<!-- Answer all 10 questions from README.md on your own before checking Answers: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

1. I successfully implemented semantic search using PostgreSQL pgvector and deployed it to Cloudflare.
2. I verified tenant isolation, hybrid search, and retrieval accuracy through automated tests and evaluations.
3. I learned how vector embeddings, database migrations, and AI-powered retrieval work together in a multi-tenant MCP system.
