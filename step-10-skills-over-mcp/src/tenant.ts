import { AsyncLocalStorage } from "node:async_hooks";

export type TenantTier = "shared" | "dedicated";
export type DbBindingName = "HYPERDRIVE" | "ENTERPRISE_HYPERDRIVE";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: TenantTier;
  dbBinding: DbBindingName;
  requestId: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();
const UNSAFE_KEY_PART = /[\s*?\\/\x00-\x1f]|\.\./;

export function runWithTenantContext<T>(
  ctx: TenantContext,
  fn: () => Promise<T>
): Promise<T> {
  return tenantStorage.run(ctx, fn);
}

export function requireTenantContext(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx) {
    throw new Error(
      "Tenant context is missing; /mcp requests must run inside resolveTenantContext."
    );
  }
  return ctx;
}

export function isCompanyAdmin(ctx: TenantContext): boolean {
  return ctx.role === "admin" || ctx.role === "owner";
}

/**
 * Resolve the verified caller's live membership, role, and isolation tier from
 * D1 on every request. Returns `null` if the user was removed from the org.
 */
export async function resolveTenantContext(
  db: D1Database,
  userId: string,
  orgId: string
): Promise<TenantContext | null> {
  if (!userId.trim() || !orgId.trim()) return null;

  const row = await db
    .prepare(
      `SELECT m."role" AS role,
              COALESCE(t."tier", 'shared') AS tier,
              COALESCE(t."db_binding", 'HYPERDRIVE') AS db_binding
       FROM "member" m
       LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`
    )
    .bind(orgId, userId)
    .first<{
      role: string;
      tier: TenantTier;
      db_binding: DbBindingName;
    }>();

  if (!row) return null;

  return {
    orgId,
    userId,
    role: row.role,
    tier: row.tier === "dedicated" ? "dedicated" : "shared",
    dbBinding:
      row.db_binding === "ENTERPRISE_HYPERDRIVE"
        ? "ENTERPRISE_HYPERDRIVE"
        : "HYPERDRIVE",
    requestId: crypto.randomUUID(),
  };
}

function validateSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  if (UNSAFE_KEY_PART.test(trimmed)) {
    throw new Error(`${label} contains unsafe key characters.`);
  }
  return trimmed;
}

/**
 * Build a tenant-scoped Workers KV key (`org:<orgId>:<part1>:<part2>...`).
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = validateSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key suffix segment.");
  }
  const cleanParts = parts.map((p, idx) => validateSegment(p, `part[${idx}]`));
  return `org:${orgId}:${cleanParts.join(":")}`;
}

/**
 * Build a Durable Object instance name scoped to the verified company and user
 * (`org:<orgId>:user:<userId>`), or optional named sub-object.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  objectName?: string
): string {
  const orgId = validateSegment(ctx.orgId, "orgId");
  const userId = validateSegment(ctx.userId, "userId");
  if (objectName !== undefined) {
    const cleanName = validateSegment(objectName, "objectName");
    return `org:${orgId}:user:${userId}:${cleanName}`;
  }
  return `org:${orgId}:user:${userId}`;
}

/**
 * Build a company-wide Durable Object name (`org:<orgId>:<name>`).
 */
export function tenantOrgObjectName(
  ctx: Pick<TenantContext, "orgId">,
  objectName = "state"
): string {
  const orgId = validateSegment(ctx.orgId, "orgId");
  const cleanName = validateSegment(objectName, "objectName");
  return `org:${orgId}:${cleanName}`;
}

/**
 * Create the signed/verified tenant envelope carried by queues, Workflows, tasks,
 * and events in Steps 12-15.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">
): TenantEnvelope {
  return {
    orgId: validateSegment(ctx.orgId, "orgId"),
    userId: validateSegment(ctx.userId, "userId"),
    requestId: validateSegment(ctx.requestId, "requestId"),
  };
}

/**
 * Validate a TenantEnvelope in a background consumer before touching any data.
 */
export function assertTenantEnvelope(
  envelope: TenantEnvelope | null | undefined,
  expectedOrgId?: string
): TenantEnvelope {
  if (!envelope) {
    throw new Error("Missing TenantEnvelope; refusing background execution.");
  }
  const orgId = validateSegment(envelope.orgId, "envelope.orgId");
  const userId = validateSegment(envelope.userId, "envelope.userId");
  const requestId = validateSegment(envelope.requestId, "envelope.requestId");
  if (expectedOrgId && orgId !== expectedOrgId) {
    throw new Error("TenantEnvelope orgId mismatch; cross-tenant access refused.");
  }
  return { orgId, userId, requestId };
}
