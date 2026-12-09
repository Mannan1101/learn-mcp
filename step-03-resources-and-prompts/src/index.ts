import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler holds no request state and invokes createServer() per request.
const mcpHandler = createMcpHandler(() =>
  createServer(() => {
    mcpHandler.notify.resourcesChanged();
  })
);

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
};
