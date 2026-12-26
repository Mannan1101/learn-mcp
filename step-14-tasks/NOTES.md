# Step 14 Notes — Long-Running Work with Tasks

- **Worker URL:** https://learn-mcp-step-14.abdul-mannan110.workers.dev/mcp
- **Workflow Name:** `learn-mcp-step-14-sales-report` (`GenerateSalesReportWorkflow`)
- **MCP Tasks Extension:** `io.modelcontextprotocol/tasks` (`tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`, `tasks/update`) + `ui://stockroom/task-status.html` (`TaskStatus` React widget)
- **Step 13 Fallback Tools:** `start_sales_report`, `get_report_status`, `approve_report` (+ `confirm_report_task` and `cancel_report_task` for hosts without native `tasks/update` / `tasks/cancel`)
- **Verification:** `npm run check:queries` passed (60 business queries scoped by `org_id`), `npm run typecheck` (`build:widgets` + `wrangler types` + `tsc`) passed, `npm test` passed (7/7 test files, 16/16 tests passed, 0 failed, 0 skipped), deployed live to Cloudflare Workers (`b8f0ed2c-8e2a-4426-9652-771bdf1475c0`), and verified `GET /` (200), `/.well-known/oauth-protected-resource/mcp` (200), `/.well-known/oauth-authorization-server` (200), and unauthenticated `POST /mcp` (401).

---

## Practice answers

1. **A `tasks/get` request carries `orgId` in its token; what should happen if the task belongs to another company?**  
   - **Rule:** Check tenant ownership on every task request (`WHERE org_id = $1 AND run_id = $2` under `forTenant(env, ctx)` with RLS) and return the **exact same error** (`-32602`, `Task "<taskId>" not found.`) as a non-existent task ID so callers from another company cannot probe whether a task ID exists.

2. **A task enters `input_required` to ask confirmation before scanning more than one year; who must send the `tasks/update` answer and what check runs when it arrives?**  
   - **Rule:** Only the **same `orgId` AND same `userId`** who initiated the task (`row.created_by_user_id === ctx.userId`) may confirm via `tasks/update`, and right before delivering the `report-confirmation` Workflow event (and again when the Workflow resumes), the server re-checks **live membership in D1** (`resolveTenantContext`). If the user was removed while waiting in `input_required`, the task is terminated and marked `cancelled` instead of continuing.

3. **Why keep Step 13's plain `start_sales_report` and `get_report_status` tools alongside Tasks?**  
   - **Rule:** Client support for the MCP Tasks extension (`io.modelcontextprotocol/tasks`) is still rolling out across hosts (supported in Claude clients via JSON-RPC / Task UI, not yet natively invoked in ChatGPT Plugins). Keeping `start_sales_report`, `get_report_status`, `approve_report`, plus `confirm_report_task` and `cancel_report_task` ensures full portability across both Claude and ChatGPT without client-specific code.

---

## Cross-client Testing

### Claude

![Claude MCP connector](claude_mcp.png)

![Claude multi-year report prompt 1](claude_prompt1.png)

![Claude multi-year report prompt 2](claude_prompt2.png)

![Claude cancelled task flow](claude_prompt_cancelled.png)

### ChatGPT

![ChatGPT MCP connector](chatgpt_mcp.png)

![ChatGPT report prompt 1](chatgpt_prompt1.png)

![ChatGPT report prompt 2](chatgpt_prompt2.png)

![ChatGPT report prompt 2.2](chatgpt_prompt2.2.png)

![ChatGPT report prompt 3](chatgpt_prompt3.png)

![ChatGPT cancelled task prompt 1](chatgpt_prompt_cancelled1.png)

![ChatGPT cancelled task confirmation 2](chatgpt_cancelled2.png)

---

## Reflection

1. **What I learned:** I learned how to manage long-running MCP tasks, confirm multi-year reports, approve and publish reports, and cancel tasks using Claude and ChatGPT.
2. **What was hard and how I got past it:** Understanding task confirmation, approval, and cancellation was challenging, but I completed both workflows step by step and verified their final statuses.
3. **What I will learn next on my own:** I will explore more MCP task management workflows, task persistence, status tracking, and error handling.
