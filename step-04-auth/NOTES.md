# Step 04: Adding Authorization with Better Auth and D1

Live MCP URL: `https://learn-mcp-step-04.adulmannan22.workers.dev/mcp`

**Done when:** `learn-mcp-step-04` is deployed on Cloudflare Workers behind Better Auth OAuth + D1, scopes every KV note key by `org:<orgId>:user:<userId>:note:<noteId>`, enforces admin-only `list_company_members` in D1 on every request, passes all cross-user/role/CIMD tests, and works in Claude and ChatGPT with OAuth sign-in (plus screenshots and Milestone 1 defence video link committed).

**Project Defence Video (Milestone 1):** `<PASTE UNLISTED YOUTUBE / LOOM / DRIVE LINK HERE>`

## Files in This Step

- `package.json` — Adds `better-auth@1.7.30`, `@better-auth/mcp@1.7.30`, `@better-auth/cimd@1.7.30`, and `auth@1.7.30` (CLI).
- `wrangler.jsonc` — Configures `learn-mcp-step-04` (`compatibility_date: "2026-12-11"`), dedicated KV (`NOTES`), dedicated D1 (`AUTH_DB`), and `BETTER_AUTH_URL`.
- `.dev.vars.example` — Template for local secrets (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`); `.dev.vars` stays git-ignored and production `BETTER_AUTH_SECRET` lives in Wrangler secrets.
- `migrations/0001_better_auth.sql` — Schema generated via `npx auth generate` covering users, sessions, JWKS, organizations/members, and OAuth clients/tokens/consents; applied to both local and remote D1.
- `src/cimd-fetch.ts` — Workers-safe Client ID Metadata Document fetcher that enforces HTTPS + public-routable hostnames, refuses redirects (`301`, `302`, `303`, `307`, `308`), and passes `304 Not Modified` through for `If-None-Match` cache revalidation.
- `src/auth.ts` — Configures Better Auth with native Cloudflare D1, `jwt()`, `organization()`, `mcp()`, `cimd()`, automatic personal-company creation (`admin` role) on first sign-up, and `orgId` access-token claims.
- `src/auth-cli.ts` — Node-only Better Auth entry used by `npx auth generate` for schema generation.
- `src/auth-pages.ts` — Serves `/login` (sign-in / sign-up) and `/consent` (workspace selector + OAuth scope consent).
- `src/server.ts` — Scopes every KV note key to `org:<orgId>:user:<userId>:note:<noteId>` from verified caller context and adds admin-only `list_company_members`.
- `src/index.ts` — Routes `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, `/.well-known/oauth-protected-resource/mcp`, `/api/auth/*`, `/login`, `/consent`, and `/mcp` protected by `requireMcpAuth` + per-request D1 membership/role verification.
- `test/server.test.ts` — Tests unauthenticated `401` + discovery metadata, full PKCE OAuth flow, cross-user KV isolation, admin vs member `403`, live D1 role demotion, invalid tokens, and CIMD redirect/`304` rules.

## Auth & Security Decisions

- **CIMD preferred + DCR fallback:** Configured `@better-auth/cimd` (`metadataProfile: "mcp-2026-07-28"`) so clients like ChatGPT (`https://chatgpt.com/oauth/client.json`) identify via Client ID Metadata Documents, while keeping `allowDynamicClientRegistration: true` + `allowUnauthenticatedClientRegistration: true` so clients using RFC 7591 DCR (e.g. Claude / MCP Inspector) also connect cleanly.
- **No `oauthProvider()` duplicate:** `@better-auth/mcp` (`mcp()`) already wraps Better Auth's OAuth 2.1 provider and serves `/.well-known/oauth-protected-resource/mcp`, paired with `jwt()` for asymmetric signing/JWKS and `organization()` for companies and roles.
- **Server-derived identity & live role check:** `orgId` and `userId` come strictly from the verified JWT (`aud: "<baseUrl>/mcp"`, `iss`, `exp`), never from tool arguments, and `member.role` is re-queried from D1 on every `/mcp` request so role changes take effect immediately.
- **CIMD fetcher hardening:** `src/cimd-fetch.ts` sets `redirect: "manual"`, rejects `301`/`302`/`303`/`307`/`308` and non-HTTPS or private/loopback targets, and allows `304 Not Modified` so cached metadata revalidates safely.

## Verification

- **Type-check (`npm run typecheck`):** Passed (`wrangler types && tsc`, zero errors).
- **Workers Runtime Tests (`npm test`):** Passed 4/4 tests via Vitest + `@cloudflare/vitest-plugin`.
- **D1 Migrations:** Applied `0001_better_auth.sql` to both local and remote `learn-mcp-step-04-auth`.
- **Live Deploy:** `https://learn-mcp-step-04.adulmannan22.workers.dev/mcp` (verified `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, unauthenticated `401` + `WWW-Authenticate`, and `/login`).
- **Claude (`claude.ai`):** Connected via OAuth (`Sign-in required`, [claude-mcp.png](./claude-mcp.png)) and verified creating/listing notes and calling admin-only `list_company_members` as the signed-in user ([claude.png](./claude.png)).
- **ChatGPT:** Connected via OAuth (`step-04`, [chatgpt-mcp.png](./chatgpt-mcp.png)) and verified creating/listing own notes and retrieving company members in chat ([chatgpt.png](./chatgpt.png)).

## Practice Questions

<!-- Answer all 10 questions from README.md on your own (without AI or looking at code) before opening the Answers block: -->
Practice: <FILL IN YOUR ANSWERS, e.g. 1 B, 2 D, ...>

## Reflection

- **What I learned:** I learned how Better Auth OAuth, CIMD, and D1 work together to provide secure authentication for MCP clients.
- **What I built and isolated:** I implemented organization-based data isolation using token-derived `orgId` and `userId`, ensuring users can only access their own notes.
- **What I will carry forward:** I learned the importance of testing authentication, authorization, role-based access, and data isolation through automated tests before deployment.
