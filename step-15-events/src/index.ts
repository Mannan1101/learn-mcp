import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import {
  acceptInvitationForVerifiedUser,
  createAuth,
  listPendingInvitationsForEmail,
  listUserCompanies,
  resolveBaseUrl,
} from "./auth";
import {
  renderAcceptInvitePage,
  renderConsentPage,
  renderLoginPage,
} from "./auth-pages";
import {
  DOMAIN_EVENTS_DLQ_NAME,
  DOMAIN_EVENTS_QUEUE_NAME,
  maybeHandleEventJsonRpc,
  processDomainEventsBatch,
  type OutboxQueueMessage,
} from "./events";
import {
  processOrderImportBatch,
  type OrderImportMessage,
} from "./queues";
import { createServer } from "./server";
import {
  enrichInitializeResponseWithTasks,
  maybeHandleTaskJsonRpc,
} from "./tasks";
import { resolveTenantContext, runWithTenantContext } from "./tenant";

export { UserState } from "./user-state";
export { GenerateSalesReportWorkflow } from "./report-workflow";

const mcpHandler = createMcpHandler(() => createServer());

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

async function getSignedInSession(
  auth: ReturnType<typeof createAuth>,
  request: Request
) {
  return auth.api.getSession({ headers: request.headers });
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

    if (url.pathname === "/api/auth/oauth2/authorize" && request.method === "GET") {
      const sessionData = await getSignedInSession(auth, request);
      if (sessionData?.user?.id) {
        const companies = await listUserCompanies(env.AUTH_DB, sessionData.user.id);
        const prompts = (url.searchParams.get("prompt") ?? "")
          .split(/\s+/)
          .filter(Boolean);
        if (
          companies.length > 1 &&
          !prompts.includes("consent") &&
          !url.searchParams.has("sig")
        ) {
          const updatedUrl = new URL(request.url);
          updatedUrl.searchParams.set(
            "prompt",
            [...prompts, "consent"].join(" ")
          );
          return auth.handler(new Request(updatedUrl.toString(), request));
        }
      }
      return auth.handler(request);
    }

    if (url.pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    if (url.pathname === "/api/mcp/my-companies" && request.method === "GET") {
      const sessionData = await getSignedInSession(auth, request);
      if (!sessionData?.user?.id) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const companies = await listUserCompanies(env.AUTH_DB, sessionData.user.id);
      const activeOrgId =
        (sessionData.session as Record<string, unknown>)?.activeOrganizationId ??
        companies[0]?.id ??
        "";
      return Response.json({ companies, activeOrganizationId: activeOrgId });
    }

    if (url.pathname === "/api/mcp/select-company" && request.method === "POST") {
      const sessionData = await getSignedInSession(auth, request);
      if (!sessionData?.user?.id || !sessionData.session?.id) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        organizationId?: string;
      };
      const targetOrgId = body.organizationId?.trim() ?? "";
      const member = await env.AUTH_DB.prepare(
        'SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1'
      )
        .bind(targetOrgId, sessionData.user.id)
        .first<{ id: string }>();
      if (!member) {
        return Response.json(
          { error: "Forbidden: you do not belong to that company." },
          { status: 403 }
        );
      }
      await env.AUTH_DB.prepare(
        'UPDATE "session" SET "activeOrganizationId" = ?, "updatedAt" = ? WHERE "id" = ?'
      )
        .bind(targetOrgId, Date.now(), sessionData.session.id)
        .run();
      return Response.json({ ok: true, activeOrganizationId: targetOrgId });
    }

    if (url.pathname === "/api/mcp/invitations" && request.method === "GET") {
      const sessionData = await getSignedInSession(auth, request);
      if (!sessionData?.user?.id) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const invitations = await listPendingInvitationsForEmail(
        env.AUTH_DB,
        sessionData.user.email
      );
      return Response.json({
        email: sessionData.user.email,
        emailVerified: Boolean(sessionData.user.emailVerified),
        invitations,
      });
    }

    if (url.pathname === "/api/mcp/accept-invite" && request.method === "POST") {
      const sessionData = await getSignedInSession(auth, request);
      if (!sessionData?.user?.id) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        invitationId?: string;
      };
      const invId = body.invitationId?.trim() ?? "";
      if (!invId) {
        return Response.json({ error: "invitationId is required." }, { status: 400 });
      }
      const result = await acceptInvitationForVerifiedUser(
        env.AUTH_DB,
        {
          id: sessionData.user.id,
          email: sessionData.user.email,
          emailVerified: Boolean(sessionData.user.emailVerified),
        },
        invId
      );
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status });
      }
      return Response.json(result);
    }

    if (url.pathname === "/login") {
      return renderLoginPage();
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url);
    }

    if (url.pathname === "/accept-invite") {
      return renderAcceptInvitePage();
    }

    if (url.pathname === "/") {
      return new Response(
        "Stockroom MCP Server (Step 15 — Events). Connect an MCP client to /mcp.",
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

          const tenantCtx = await resolveTenantContext(
            env.AUTH_DB,
            userId,
            orgId
          );
          if (!tenantCtx) {
            return forbiddenJsonRpc(
              "Forbidden: caller is no longer an active member of the token's company."
            );
          }

          const taskResponse = await runWithTenantContext(tenantCtx, () =>
            maybeHandleTaskJsonRpc(authedRequest, env, tenantCtx)
          );
          if (taskResponse) {
            return taskResponse;
          }

          const eventResponse = await runWithTenantContext(tenantCtx, () =>
            maybeHandleEventJsonRpc(authedRequest, env, tenantCtx)
          );
          if (eventResponse) {
            return eventResponse;
          }

          const mcpResponse = await runWithTenantContext(tenantCtx, () =>
            mcpHandler(authedRequest, env, ctx)
          );
          return enrichInitializeResponseWithTasks(mcpResponse);
        },
        { resource: `${baseUrl}/mcp` }
      );

      return withDiscoveryCors(await protectedMcp(request));
    }

    return new Response("Not found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<OrderImportMessage | OutboxQueueMessage>,
    env: Env
  ): Promise<void> {
    if (
      batch.queue === DOMAIN_EVENTS_QUEUE_NAME ||
      batch.queue === DOMAIN_EVENTS_DLQ_NAME
    ) {
      await processDomainEventsBatch(
        batch as MessageBatch<OutboxQueueMessage>,
        env
      );
      return;
    }
    await processOrderImportBatch(
      batch as MessageBatch<OrderImportMessage>,
      env
    );
  },
};
