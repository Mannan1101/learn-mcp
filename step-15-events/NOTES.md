# Step 15 Notes — Events

- **Worker URL:** https://learn-mcp-step-15.abdul-mannan110.workers.dev/mcp
- **Queues:** `learn-mcp-step-15-domain-events` (`DOMAIN_EVENTS_QUEUE`) & `learn-mcp-step-15-domain-events-dlq` (plus `learn-mcp-step-15-order-imports`)
- **Events Extension (`io.modelcontextprotocol/events`):**
  - `order.created` (carries `orderId`, `customerName`, `orderTotal`, `orderDate`, `itemCount` — never full personal details or payment notes; `customerName` is untrusted business data)
  - `sales.threshold_reached` (carries `month`, `monthlyTotal`, `threshold`, `triggeringOrderId`, `suggestedAction` pointing to `generate_sales_report` / `ui://stockroom/sales-chart.html`; fires once per `(company, month, threshold)`)
  - Delivery modes advertised: `poll`, `push`, `webhook` + plain-tool fallbacks (`subscribe_to_events`, `list_recent_events`, `configure_sales_threshold`, `react_to_sales_event`)
- **Client Support Status (MCP Extensions Matrix):** Claude does not yet support `io.modelcontextprotocol/events` push notifications natively, and ChatGPT supports webhook-style callbacks only. The server advertises `io.modelcontextprotocol/events` alongside `events/subscribe`, `events/unsubscribe`, `events/poll`, `events/list`, and provides the plain `list_recent_events` tool so both Claude and ChatGPT work reliably today.
- **Verification:** `npm run check:queries` passed (67 business queries scoped by `org_id`), `npm run typecheck` (`build:widgets` + `wrangler types` + `tsc`) passed, `npm test` passed (8/8 test files, 18/18 tests passed, 0 failed, 0 skipped), deployed live to Cloudflare Workers (`7c534f99-ae5d-405c-be42-5abf368343d0`), and verified `GET /` (200), `/.well-known/oauth-protected-resource/mcp` (200), `/.well-known/oauth-authorization-server` (200), and unauthenticated `POST /mcp` (401).

---

## Durable Object State Trade-off (Per-User `UserState` vs Per-Company DO)

- **Choice made:** Keep subscriptions, delivered event deduplication IDs (`delivered_event_ids`), pending poll queue, and per-subscriber threshold history inside each user's `UserState` Durable Object (`orgId:userId`), paired with a lightweight subscriber user-ID index per company in `SETTINGS_KV` and live D1 membership re-checks before delivery.
- **Trade-off vs a single per-company DO:**
  - *Per-user `UserState` (chosen):* Aligns with Step 11's least-privilege boundary (every user owns isolated per-user storage and can leave/be removed without touching other members' state), requires zero extra DO class migrations on the free plan, and lets each subscriber hold personal webhook/poll state cleanly. Company-wide fan-out looks up `events:subscribers:<orgId>` and verifies each active member in D1 + tenant envelope before calling `stub.deliverEventToSubscriber`.
  - *Single per-company DO (alternative):* Simplifies company-wide fan-out into a single storage read, at the cost of mixing multiple users' webhook credentials, poll cursors, and removal cleanup inside one object.

---

## Cross-client Testing

### Claude

![Claude MCP connector](claude_mcp.png)

![Claude events prompt 1](claude_prompt1.png)

![Claude events prompt 2](claude_prompt2.png)

### ChatGPT

![ChatGPT MCP connector](chatgpt_mcp.png)

![ChatGPT events prompt 1](chatgpt_prompt1.png)

![ChatGPT events prompt 2.0](chatgpt_prompt2.0.png)

![ChatGPT events prompt 2.1](chatgpt_prompt2.1.png)

![ChatGPT events prompt 3.0](chatgpt_prompt3.0.png)

![ChatGPT events prompt 3.1](chatgpt_promt3.1.png)

---

## Reflection

1. **What I learned:** I learned how to subscribe to MCP events in poll mode, configure sales thresholds, create orders, inspect published events, and trigger sales report tasks using Claude and ChatGPT.
2. **What was hard and how I got past it:** Finding valid customer and product IDs was challenging. I solved this by checking the order form and verifying the available IDs before creating orders.
3. **What I will learn next on my own:** I will learn how to monitor pending events, acknowledge poll events, and manage event-driven sales report tasks.
