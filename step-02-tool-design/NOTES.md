# Step 02: Designing Good Tools — Stockroom Notes Server

Live MCP URL: `https://learn-mcp-step-02.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-02` is deployed on Cloudflare Workers at `/mcp` with KV storage (`NOTES`), passes all runtime and error-recovery tests, and selects the right notes tool in Claude and ChatGPT (with `claude.png` and `chatgpt.png` committed).

## Files in This Step

- `package.json` — Defines `learn-mcp-step-02` with `agents@0.35.1`, `@modelcontextprotocol/server@2.4.0`, `zod@4.6.7`, `typescript@7.0.2`, `wrangler@4.172.0`, `vitest@4.1.12`, and `@cloudflare/vitest-plugin@1.11.0`.
- `wrangler.jsonc` — Configures Worker `learn-mcp-step-02` (`compatibility_date: "2026-12-09"`) and binds the Workers KV namespace `NOTES`.
- `tsconfig.json` — Strict TypeScript 7 type-checking (`noEmit: true`) with `./worker-configuration.d.ts` and `node` types.
- `.dev.vars.example` — Notes that Step 02 requires no secrets yet.
- `src/index.ts` — Creates `createMcpHandler(createServer)` once at module scope and routes `/mcp` requests to it.
- `src/server.ts` — Implements `list_notes`, `get_note`, `create_note`, and `delete_note` backed by Workers KV (`env.NOTES`), with Zod 4 input/output schemas, MCP annotations, structured output, untrusted-data framing, and recoverable errors.
- `src/bad-tool-example.ts` — Deliberately flawed `do_note` example (not registered on the live server) for comparison.
- `TOOL_DESIGN_COMPARISON.md` — Side-by-side explanation of why the well-designed notes toolset outperforms `do_note`.
- `vitest.config.ts` & `test/server.test.ts` — Verifies all 4 tools, KV persistence, pagination, annotations, recoverable errors, untrusted-data framing, and 10 concurrent creates.

## Key Design Decisions

- **Workers KV (`NOTES`) instead of Worker memory:** Cloudflare runs multiple Worker isolates across edge locations. Any `Map` in module memory disappears between isolates or restarts, whereas Workers KV is readable from every copy of the Worker (with eventual consistency up to ~60s across regions, which fits notes).
- **Annotations (`readOnlyHint`, `destructiveHint`):** `list_notes` and `get_note` set `readOnlyHint: true` so hosts like Claude and ChatGPT can auto-approve reads, while `delete_note` sets `destructiveHint: true, readOnlyHint: false` so the host prompts for confirmation before permanent deletion.
- **Recoverable errors & untrusted data:** Missing IDs return `isError: true` with a hint to call `list_notes`, and `get_note` labels returned text as untrusted customer record data rather than instructions.

## Five Realistic Test Prompts for Claude and ChatGPT

Try these in Claude and ChatGPT without naming any tool:

1. `"Save a follow-up note for Karachi Foods: called Ali today, and he wants the updated wholesale price list by Friday."` *(should call `create_note`)*
2. `"What account notes do we have saved so far?"` *(should call `list_notes`)*
3. `"Show me the full details of that Karachi Foods note."` *(should call `get_note` with the ID from `list_notes`)*
4. `"Record a pricing note for Lahore Traders: requested a 5% volume discount on cartons."` *(should call `create_note` with category `pricing`)*
5. `"Delete the Lahore Traders note I just added."` *(should ask confirmation via `destructiveHint: true` and call `delete_note`)*

*(If a client does not pick a tool on demand, put the user's exact verbs and nouns at the start of the tool's name and first sentence of its description—e.g. "save/record account note" for `create_note`, "show/browse saved notes" for `list_notes`.)*

## Verification

- **Type-check (`npm run typecheck`):** Passed (`wrangler types && tsc`, zero errors).
- **Workers Runtime Tests (`npm test`):** Passed 6/6 tests via Vitest + `@cloudflare/vitest-plugin`.
- **Cloudflare Deployment:** Live at `https://learn-mcp-step-02.adulmannan22.workers.dev/mcp` (verified `tools/list`, `create_note`, `get_note`, and `delete_note` against live KV).
- **Claude (`claude.ai`):** Connected as custom connector `Adulmannan22 MCP` showing read-only tools (`get_note, list_notes`) and write/delete tools (`create_note, delete_note`) ([claude-mcp.png](./claude-mcp.png)), and verified saving and listing notes in chat ([claude.png](./claude.png)).
- **ChatGPT:** Connected as custom MCP plugin `step-02` ([chatgpt-mcp.png](./chatgpt-mcp.png)), and verified saving and listing notes in chat ([chatgpt.png](./chatgpt.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own (without AI or looking at code) before opening the Answers block: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

- **What I learned:** I learned how to design MCP tools with clear descriptions, proper input validation, and safety annotations.
- **What I built and tested:** I implemented KV-backed CRUD operations and successfully tested pagination, error handling, and concurrent requests.
- **Deployment and verification:** I deployed the MCP server to Cloudflare Workers and verified its tools using both Claude and ChatGPT.
