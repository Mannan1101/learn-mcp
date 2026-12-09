# Step 01: Hello World — Remote MCP Server on Cloudflare Workers

Live MCP URL: `https://learn-mcp-step-01.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-01` is deployed on Cloudflare Workers at `/mcp`, passes all stateless concurrency tests, and successfully executes `greet` and `get_time` in both Claude and ChatGPT (with `claude.png` and `chatgpt.png` committed).

## Files in This Step

- `package.json` — Defines the `learn-mcp-step-01` package, scripts (`dev`, `test`, `deploy`, `typecheck`), runtime dependencies (`agents`, `@modelcontextprotocol/server`, `zod`), and dev tooling (`typescript` 7, `wrangler`, `vitest`, `@cloudflare/vitest-plugin`).
- `tsconfig.json` — Configures strict TypeScript 7 type-checking (`noEmit: true`, `moduleResolution: "bundler"`, `isolatedModules: true`) against `./worker-configuration.d.ts` and `@types/node`.
- `wrangler.jsonc` — Configures the `learn-mcp-step-01` Cloudflare Worker entry (`src/index.ts`) and `compatibility_date` (`2026-12-08` UTC, where Node.js compatibility is enabled by default).
- `.dev.vars.example` — Documents that Step 01 requires no secrets yet (never commit `.dev.vars`).
- `src/server.ts` — Exports `createServer()`, which builds a fresh `McpServer` per request and registers the `greet` and `get_time` tools with Zod 4 input/output schemas and MCP annotations.
- `src/index.ts` — Creates the stateless `createMcpHandler(createServer)` once at module scope and routes `/mcp` requests to it, returning `404` for other paths.
- `vitest.config.ts` — Configures Vitest to run tests inside the Cloudflare Workers runtime via `@cloudflare/vitest-plugin`.
- `test/server.test.ts` — Verifies routing, `tools/list`, `greet`, `get_time` (UTC, IANA timezones, and invalid-timezone error recovery), `server/discover`, legacy stateless fallback, and 20 concurrent `greet` calls with no cross-request mixing.

## Why `createServer()` Runs Per Request

`createMcpHandler(createServer)` is created once at module level because it holds no request state. On every incoming `/mcp` request, it calls `createServer()` to construct a new `McpServer` instance and connects it to a single-request transport.

If `new McpServer(...)` were created once at module level instead:
1. In Cloudflare Workers, multiple concurrent requests share the same isolate.
2. `McpServer` binds to a transport for the duration of a request; sharing one `McpServer` across concurrent requests either triggers a rejection (`The factory returned an instance that is still serving another request`) or risks interleaving/leaking request context and transport state between callers.

## How to Run, Test, and Deploy

Run all commands inside `step-01-hello-world/`:

```powershell
cd step-01-hello-world
npm install
npm run typecheck    # Runs wrangler types && tsc (TypeScript 7)
npm test             # Runs 8 Vitest tests inside the Workers runtime
npm run dev          # Starts local server at http://127.0.0.1:8787/mcp
```

### Inspect Locally with MCP Inspector

In a second terminal (while `npm run dev` is running):

```powershell
npx @modelcontextprotocol/inspector
```

In the MCP Inspector UI:
1. Choose **Streamable HTTP** as the transport.
2. Enter `http://127.0.0.1:8787/mcp` as the URL and connect.
3. Open **Tools** → **List Tools**, then run `greet` (e.g., `name: "Ayesha"`) and `get_time` (e.g., `timezone: "Asia/Karachi"`).

### Deploy to Cloudflare

```powershell
npx wrangler login
npm run deploy
```

Copy the deployed `https://learn-mcp-step-01.<your-subdomain>.workers.dev` URL printed by Wrangler, append `/mcp`, and paste it at the top of this file.

## Verification and Client Testing

- **Type-check (`npm run typecheck`):** Passed (`wrangler types && tsc` with TypeScript 7, zero errors).
- **Workers Runtime Tests (`npm test`):** Passed 8/8 tests via Vitest + `@cloudflare/vitest-plugin`, including 20 concurrent `greet` calls with no cross-request mixing.
- **Cloudflare Deployment:** Live at `https://learn-mcp-step-01.adulmannan22.workers.dev/mcp` (verified via live `tools/list`, `greet`, and `get_time` HTTP calls).
- **Claude (`claude.ai`):** Connected as custom connector `Adulmannan22 MCP` with read-only tools `get_time` and `greet` ([claude-mcp.png](./claude-mcp.png)), and verified calling both `greet` and `get_time` in chat ([claude.png](./claude.png)).
- **ChatGPT:** Connected as custom MCP plugin `step-01` ([chatgpt-mcp.png](./chatgpt-mcp.png)), and verified calling both `greet` and `get_time` in chat ([chatgpt.png](./chatgpt.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own (without AI or looking at code) before opening the Answers block, then record your one-line answers below: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

- **What I learned:** I learned how to build and deploy an MCP server and connect it with Claude and ChatGPT.
- **What was hard and how I got past it:** Setting up the MCP server and connecting it to both AI tools was difficult, but I solved the problems step by step.
- **What I will learn next on your own:** I will learn how to create more MCP tools and build useful AI-powered applications.
