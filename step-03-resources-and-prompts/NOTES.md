# Step 03: Resources and Prompts — Stockroom Notes Server

Live MCP URL: `https://learn-mcp-step-03.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-03` is deployed on Cloudflare Workers at `/mcp` with its dedicated KV namespace (`NOTES`), exposes each note as a `note://{id}` resource and offers the `summarize_notes` prompt alongside the four tools, passes all runtime tests, and is verified in Claude, ChatGPT, and/or MCP Inspector (with `claude.png` and `chatgpt.png` committed).

## Files in This Step

- `package.json` — Defines `learn-mcp-step-03` with `agents@0.35.1`, `@modelcontextprotocol/server@2.4.0`, `zod@4.6.7`, `typescript@7.0.2`, `wrangler@4.172.0`, `vitest@4.1.12`, and `@cloudflare/vitest-plugin@1.11.0`.
- `wrangler.jsonc` — Configures Worker `learn-mcp-step-03` (`compatibility_date: "2026-12-09"`) and binds its dedicated KV namespace `learn-mcp-step-03-notes` as `NOTES`.
- `tsconfig.json` — Strict TypeScript 7 type-checking (`noEmit: true`) with `./worker-configuration.d.ts` and `node` types.
- `.dev.vars.example` — Notes that Step 03 requires no secrets yet.
- `src/index.ts` — Creates `createMcpHandler` once at module scope, wiring `mcpHandler.notify.resourcesChanged()` into `createServer(...)` and routing `/mcp` requests.
- `src/server.ts` — Exposes tools (`list_notes`, `get_note`, `create_note`, `delete_note`), resource template (`note://{id}` with `list`, `complete`, and `read`), and prompt (`summarize_notes` with optional `tag` argument).
- `vitest.config.ts` & `test/server.test.ts` — Verifies `server/discover` capabilities (`resources.listChanged: true`), `resources/templates/list`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`, `subscriptions/listen`, notify callback hooks, recoverable errors, and concurrent writes.

## The Three MCP Primitives & Who Controls Each

| Primitive | Controlled By | Purpose in Step 03 |
| --- | --- | --- |
| **Tools** (`list_notes`, `get_note`, `create_note`, `delete_note`) | **Model** | Model decides when to search, read, create, or delete notes based on conversation intent. |
| **Resources** (`note://{id}`) | **Host App / User** | Fixed-address read-only data a user or host explicitly browses and attaches to a chat. |
| **Prompts** (`summarize_notes`) | **User** | Named message template with optional `tag` argument that a person picks (e.g., from a slash menu). |

## Feature Review: Tool, Resource, or Prompt?

- **Keep as Tools:** `create_note` and `delete_note` mutate KV state, so they must stay tools (`delete_note` marked `destructiveHint: true`). `list_notes` and `get_note` also stay tools so the model can still read notes autonomously in clients that do not expose resources in their UI yet.
- **Expose as Resource (`note://{id}`):** Individual account notes have a stable URI (`note://note_...`) that reps can attach on purpose to ground a chat.
- **Expose as Prompt (`summarize_notes`):** Weekly note summary is a repeatable user-triggered workflow; kept minimal here because in Step 10 reusable procedures move to **Skills over MCP**.

## Why MCP Prompts Are Rarely Used Today vs. Skills Over MCP (Step 10)

- **Prompts** are user-triggered slash templates: the user must know the prompt exists, pick it manually, and supply its arguments, and client UI support varies widely.
- **Skills over MCP** (Step 10, served as `skill://` resources) are **model-discovered and loaded on demand**: the model sees skill metadata, loads the full skill instructions when a task matches, and follows the workflow automatically across MCP clients without requiring the user to remember a slash command.

## Resource List-Changed Notifications & `subscriptions/listen`

When `create_note` or `delete_note` runs, `src/index.ts` calls `mcpHandler.notify.resourcesChanged()`.

- **Why notifications only reach clients on the same handler:** `createMcpHandler` uses an in-memory `ServerEventBus` scoped to that single Worker isolate/handler instance. A client on another Cloudflare PoP/isolate (or without an open `subscriptions/listen` SSE stream) will not receive the push; it picks up the new list on its next `resources/list` call. For Step 03 this is fine—durable cross-isolate push is covered later with Durable Objects and Events.
- **Note on Workers `npm run dev`:** In Cloudflare's `workerd` runtime, a stream created in one HTTP request cannot be written to from another HTTP request's I/O context (`Cannot perform I/O on behalf of a different request`), so cross-request SSE delivery on `InMemoryServerEventBus` applies on Node/stdio hosts while `workerd` rejects cross-request stream writes safely inside `writeFrame` (and clients refresh via `resources/list`).

### Watching `subscriptions/listen` + Creating a Note (`npm run dev`)

Terminal 1 (open the `subscriptions/listen` stream):
```bash
curl -N -X POST http://127.0.0.1:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Terminal 2 (create a note):
```bash
curl -X POST http://127.0.0.1:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: create_note" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Lahore call","content":"Follow up on carton pricing.","category":"call"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

## Verification & Client Testing

- **Type-check (`npm run typecheck`):** Passed (`wrangler types && tsc`, zero errors).
- **Workers Runtime Tests (`npm test`):** Passed 6/6 tests via Vitest + `@cloudflare/vitest-plugin`.
- **Live Deploy:** `https://learn-mcp-step-03.adulmannan22.workers.dev/mcp` (verified `tools/list`, `resources/templates/list`, `create_note`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`, and `delete_note` live).
- **Claude (`claude.ai`):** Connected as custom connector `Adulmannan22 MCP` ([claude-mcp.png](./claude-mcp.png)) and verified saving and listing notes in chat ([claude.png](./claude.png), IDs `note_42499945`, `note_a529a5af`).
- **ChatGPT:** Connected as custom MCP plugin `step-03` ([chatgpt-mcp.png](./chatgpt-mcp.png)) and verified saving notes in chat ([chatgpt.png](./chatgpt.png), ID `note_333e522f`). ChatGPT custom MCP plugins currently surface tools in chat rather than showing MCP Resources or Prompts directly in the UI.
- **MCP Inspector:** Connected to `https://learn-mcp-step-03.adulmannan22.workers.dev/mcp` and verified the `note://{id}` template (`Stockroom Account Note`) and `resources/read` across all three saved note URIs with untrusted-data framing ([mcp-inspector-claude.png](./mcp-inspector-claude.png), [mcp-inspector-2-claude.png](./mcp-inspector-2-claude.png), [mcp-inspector-chatgpt.png](./mcp-inspector-chatgpt.png), [mcp-inspector2-chatgpt.png](./mcp-inspector2-chatgpt.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own (without AI or looking at code) before opening the Answers block: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

<!-- Replace these three lines with your own words before tagging step-03-done: -->
- **What I learned:** <YOUR OWN WORDS>
- **What was hard and how I got past it:** <YOUR OWN WORDS>
- **What I will learn next on your own:** <YOUR OWN WORDS>
