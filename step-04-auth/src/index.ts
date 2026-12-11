import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, resolveBaseUrl, resolveMembershipRole } from "./auth";
import { renderConsentPage, renderLoginPage } from "./auth-pages";
import { createServer, runWithCallerContext } from "./server";

// Created once at module level; per-request caller identity is passed via AsyncLocalStorage.
const mcpHandler = createMcpHandler(() =>
  createServer(() => {
    mcpHandler.notify.resourcesChanged();
  })
);

function withDiscoveryCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function forbiddenJsonRpc(message: string): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message,
      },
      id: null,
    },
    { status: 403 }
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const auth = createAuth(env, request);
    const baseUrl = resolveBaseUrl(env, request);

    if (
      request.method === "OPTIONS" &&
      (url.pathname === "/mcp" || url.pathname.startsWith("/.well-known/"))
    ) {
      return withDiscoveryCors(new Response(null, { status: 204 }));
    }

    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/oauth-authorization-server/api/auth"
    ) {
      return withDiscoveryCors(
        await oauthProviderAuthServerMetadata(auth)(request)
      );
    }

    if (
      url.pathname === "/.well-known/openid-configuration" ||
      url.pathname === "/.well-known/openid-configuration/api/auth" ||
      url.pathname === "/api/auth/.well-known/openid-configuration"
    ) {
      return withDiscoveryCors(
        await oauthProviderOpenIdConfigMetadata(auth)(request)
      );
    }

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return withDiscoveryCors(await auth.handler(request));
    }

    if (url.pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    if (url.pathname === "/login") {
      return renderLoginPage();
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url);
    }

    if (url.pathname === "/") {
      return new Response(
        "Stockroom MCP Server (Step 04 — Better Auth + D1). Connect an MCP client to /mcp.",
        { headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }

    if (url.pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : null;
          const orgId = typeof claims.orgId === "string" ? claims.orgId : null;

          if (!userId || !orgId) {
            return forbiddenJsonRpc(
              "Access token is missing required user or organization context."
            );
          }

          // Re-verify live membership and role in D1 on every request.
          const role = await resolveMembershipRole(env.AUTH_DB, orgId, userId);
          if (!role) {
            return forbiddenJsonRpc(
              "Forbidden: caller is not an active member of the token's company."
            );
          }

          return runWithCallerContext({ userId, orgId, role }, () =>
            mcpHandler(authedRequest, env, ctx)
          );
        },
        { resource: `${baseUrl}/mcp` }
      );

      return withDiscoveryCors(await protectedMcp(request));
    }

    return new Response("Not found", { status: 404 });
  },
};
