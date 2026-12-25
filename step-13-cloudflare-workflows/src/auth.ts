import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import type { DbBindingName, TenantTier } from "./tenant";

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

/**
 * Resolve whichever organization the user selected most recently in their
 * signed-in browser session (verifying active membership in `member`), so
 * switching companies in `/consent` always mints the token for the picked org.
 */
async function resolveSelectedOrgForToken(
  db: D1Database,
  userId: string,
  fallbackOrgId?: string
): Promise<string | undefined> {
  const sessionRow = await db
    .prepare(
      `SELECT s."activeOrganizationId" AS org_id
       FROM "session" s
       JOIN "member" m ON m."organizationId" = s."activeOrganizationId" AND m."userId" = s."userId"
       WHERE s."userId" = ?
         AND s."activeOrganizationId" IS NOT NULL
       ORDER BY s."updatedAt" DESC
       LIMIT 1`
    )
    .bind(userId)
    .first<{ org_id: string }>();

  if (sessionRow?.org_id) {
    return sessionRow.org_id;
  }
  return fallbackOrgId ?? (await resolveDefaultOrgForUser(db, userId));
}

export async function listUserCompanies(
  db: D1Database,
  userId: string
): Promise<
  Array<{
    id: string;
    name: string;
    slug: string;
    role: string;
    tier: TenantTier;
  }>
> {
  const res = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, o."slug" AS slug,
              m."role" AS role, COALESCE(t."tier", 'shared') AS tier
       FROM "member" m
       JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."userId" = ?
       ORDER BY o."createdAt" ASC`
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  return (res.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    role: r.role,
    tier: r.tier === "dedicated" ? "dedicated" : "shared",
  }));
}

export async function setCompanyTenantTier(
  db: D1Database,
  orgId: string,
  tier: TenantTier,
  dbBinding: DbBindingName
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at")
       VALUES (?, ?, ?, ?)
       ON CONFLICT ("org_id") DO UPDATE SET
         "tier" = excluded."tier",
         "db_binding" = excluded."db_binding"`
    )
    .bind(orgId, tier, dbBinding, Date.now())
    .run();
}

export async function createCompanyInvitation(
  db: D1Database,
  input: {
    orgId: string;
    inviterId: string;
    email: string;
    role: "member" | "admin";
  }
): Promise<
  | { ok: true; invitationId: string; email: string; role: string; expiresAt: string }
  | { ok: false; error: string }
> {
  const normalizedEmail = input.email.trim().toLowerCase();

  const existingMember = await db
    .prepare(
      `SELECT m."id" FROM "member" m
       JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND lower(u."email") = ?
       LIMIT 1`
    )
    .bind(input.orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingMember) {
    return {
      ok: false,
      error: `Conflict: "${normalizedEmail}" is already a member of this company.`,
    };
  }

  const invitationId = `inv_${crypto.randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;

  await db
    .prepare(
      `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .bind(
      invitationId,
      input.orgId,
      normalizedEmail,
      input.role,
      expiresAtMs,
      now,
      input.inviterId
    )
    .run();

  return {
    ok: true,
    invitationId,
    email: normalizedEmail,
    role: input.role,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export async function removeCompanyMember(
  db: D1Database,
  input: { orgId: string; actingUserId: string; email: string }
): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT m."id" AS member_id, m."userId" AS user_id, u."email" AS email
       FROM "member" m
       JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND lower(u."email") = ?
       LIMIT 1`
    )
    .bind(input.orgId, normalizedEmail)
    .first<{ member_id: string; user_id: string; email: string }>();

  if (!target) {
    return {
      ok: false,
      error: `Not found: member "${normalizedEmail}" was not found in this company.`,
    };
  }

  if (target.user_id === input.actingUserId) {
    return {
      ok: false,
      error: "Refused: an admin cannot remove themselves while connected.",
    };
  }

  await db
    .prepare('DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?')
    .bind(target.member_id, input.orgId)
    .run();

  await db
    .prepare(
      'UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = ? AND "activeOrganizationId" = ?'
    )
    .bind(target.user_id, input.orgId)
    .run();

  return { ok: true, email: target.email };
}

export async function listPendingInvitationsForEmail(
  db: D1Database,
  email: string
): Promise<
  Array<{
    id: string;
    organizationId: string;
    organizationName: string;
    role: string;
    expiresAt: number;
  }>
> {
  const now = Date.now();
  const res = await db
    .prepare(
      `SELECT i."id" AS id, i."organizationId" AS organizationId,
              o."name" AS organizationName, i."role" AS role, i."expiresAt" AS expiresAt
       FROM "invitation" i
       JOIN "organization" o ON o."id" = i."organizationId"
       WHERE lower(i."email") = ? AND i."status" = 'pending' AND i."expiresAt" > ?
       ORDER BY i."createdAt" DESC`
    )
    .bind(email.trim().toLowerCase(), now)
    .all<{
      id: string;
      organizationId: string;
      organizationName: string;
      role: string;
      expiresAt: number;
    }>();
  return res.results ?? [];
}

/**
 * Accept a pending invitation only if the signed-in browser user has a verified
 * email matching the invitation email (no unauthenticated link acceptance).
 */
export async function acceptInvitationForVerifiedUser(
  db: D1Database,
  user: { id: string; email: string; emailVerified: boolean },
  invitationId: string
): Promise<
  | { ok: true; organizationId: string; role: string }
  | { ok: false; status: number; error: string }
> {
  if (!user.emailVerified) {
    return {
      ok: false,
      status: 403,
      error:
        "Email verification required before accepting invitations (this server sends no email).",
    };
  }

  const inv = await db
    .prepare(
      `SELECT "id", "organizationId", "email", "role", "status", "expiresAt"
       FROM "invitation"
       WHERE "id" = ?
       LIMIT 1`
    )
    .bind(invitationId.trim())
    .first<{
      id: string;
      organizationId: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: number;
    }>();

  if (!inv) {
    return { ok: false, status: 404, error: "Invitation not found." };
  }
  if (inv.email.toLowerCase() !== user.email.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: invitation email does not match your verified account email.",
    };
  }
  if (inv.status !== "pending") {
    return {
      ok: false,
      status: 400,
      error: `Invitation has already been ${inv.status}.`,
    };
  }
  if (inv.expiresAt <= Date.now()) {
    return { ok: false, status: 400, error: "Invitation has expired." };
  }

  const now = Date.now();
  const memberId = `mem_${crypto.randomUUID().slice(0, 12)}`;
  const role = inv.role === "admin" ? "admin" : "member";

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(memberId, inv.organizationId, user.id, role, now),
    db
      .prepare('UPDATE "invitation" SET "status" = \'accepted\' WHERE "id" = ?')
      .bind(inv.id),
    db
      .prepare(
        `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding", "created_at")
         VALUES (?, 'shared', 'HYPERDRIVE', ?)`
      )
      .bind(inv.organizationId, now),
  ]);

  return { ok: true, organizationId: inv.organizationId, role };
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
          after: async (user) => {
            const existingOrg = await resolveDefaultOrgForUser(
              env.AUTH_DB,
              user.id
            );
            if (existingOrg) return;

            const orgId = `org_${crypto.randomUUID().slice(0, 12)}`;
            const memberId = `mem_${crypto.randomUUID().slice(0, 12)}`;
            const displayName =
              user.name?.trim() || user.email.split("@")[0] || "Personal";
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
              env.AUTH_DB.prepare(
                'INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at") VALUES (?, \'shared\', \'HYPERDRIVE\', ?)'
              ).bind(orgId, now),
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
          const orgId = user?.id
            ? await resolveSelectedOrgForToken(env.AUTH_DB, user.id, referenceId)
            : referenceId;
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
