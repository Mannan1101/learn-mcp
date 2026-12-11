import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface CallerContext {
  userId: string;
  orgId: string;
  role: string;
}

const DEFAULT_SCOPES = ["openid", "profile", "email", "offline_access"];

function slugifyOrgName(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "workspace"}-${crypto.randomUUID().slice(0, 6)}`;
}

async function resolveDefaultOrgForUser(
  db: D1Database,
  userId: string
): Promise<string | undefined> {
  const row = await db
    .prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1'
    )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId;
}

export async function resolveMembershipRole(
  db: D1Database,
  orgId: string,
  userId: string
): Promise<string | null> {
  const row = await db
    .prepare(
      'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1'
    )
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

export function resolveBaseUrl(env: Env, request?: Request): string {
  if (request) {
    const reqUrl = new URL(request.url);
    if (
      reqUrl.hostname === "localhost" ||
      reqUrl.hostname === "127.0.0.1"
    ) {
      return reqUrl.origin;
    }
  }
  return env.BETTER_AUTH_URL.replace(/\/+$/, "");
}

export function createAuth(env: Env, request?: Request) {
  const baseURL = resolveBaseUrl(env, request);
  const mcpResource = `${baseURL}/mcp`;

  return betterAuth({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Create a personal company with admin role on every user's first sign-up.
          after: async (user) => {
            const existingOrg = await resolveDefaultOrgForUser(
              env.AUTH_DB,
              user.id
            );
            if (existingOrg) return;

            const orgId = `org_${crypto.randomUUID().slice(0, 12)}`;
            const memberId = `mem_${crypto.randomUUID().slice(0, 12)}`;
            const displayName = user.name?.trim() || user.email.split("@")[0] || "Personal";
            const orgName = `${displayName}'s Company`;
            const slug = slugifyOrgName(displayName);
            const now = Date.now();

            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
              ).bind(orgId, orgName, slug, now),
              env.AUTH_DB.prepare(
                'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
              ).bind(memberId, orgId, user.id, "admin", now),
            ]);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const activeOrg = (session as Record<string, unknown>)
              .activeOrganizationId;
            if (typeof activeOrg === "string" && activeOrg.length > 0) {
              return { data: session };
            }

            const defaultOrg = await resolveDefaultOrgForUser(
              env.AUTH_DB,
              session.userId
            );
            if (!defaultOrg) {
              return { data: session };
            }

            return {
              data: {
                ...session,
                activeOrganizationId: defaultOrg,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: mcpResource,
        // Keep DCR enabled as the fallback allowed by the 2026-07-28 spec;
        // CIMD is preferred and advertised via cimd() below.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: DEFAULT_SCOPES,
        postLogin: {
          page: "/consent",
          shouldRedirect: async () => false,
          consentReferenceId: async ({ user, session }) => {
            const activeOrg = (
              session as Record<string, unknown> | undefined
            )?.activeOrganizationId;
            if (typeof activeOrg === "string" && activeOrg.length > 0) {
              return activeOrg;
            }
            if (user?.id) {
              return resolveDefaultOrgForUser(env.AUTH_DB, user.id);
            }
            return undefined;
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          let orgId = referenceId;
          if (!orgId && user?.id) {
            orgId = await resolveDefaultOrgForUser(env.AUTH_DB, user.id);
          }
          return orgId ? { orgId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
