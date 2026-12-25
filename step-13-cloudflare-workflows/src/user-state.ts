import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const RATE_LIMIT_MAX_WRITES = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "draft_order";
const RATE_LIMIT_STORAGE_KEY = "write_timestamps";

export interface DraftItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerId: string | null;
  orderDate: string | null;
  status: "pending" | "fulfilled";
  items: DraftItem[];
  createdAt: string;
  updatedAt: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface AddToDraftInput {
  customerId?: string;
  orderDate?: string;
  status?: "pending" | "fulfilled";
  items?: DraftItem[];
}

export class UserState extends DurableObject<Env> {
  async checkAndConsumeWriteLimit(): Promise<RateLimitDecision> {
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const raw =
      (await this.ctx.storage.get<number[]>(RATE_LIMIT_STORAGE_KEY)) ?? [];
    const active = raw.filter((ts) => ts > cutoff);

    if (active.length >= RATE_LIMIT_MAX_WRITES) {
      const oldest = active[0] ?? now;
      const retryAfterMs = Math.max(1000, oldest + RATE_LIMIT_WINDOW_MS - now);
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      if (active.length !== raw.length) {
        await this.ctx.storage.put(RATE_LIMIT_STORAGE_KEY, active);
      }
      return {
        allowed: false,
        used: active.length,
        limit: RATE_LIMIT_MAX_WRITES,
        remaining: 0,
        retryAfterSeconds,
        resetAt: new Date(oldest + RATE_LIMIT_WINDOW_MS).toISOString(),
      };
    }

    active.push(now);
    await this.ctx.storage.put(RATE_LIMIT_STORAGE_KEY, active);
    const oldest = active[0] ?? now;
    return {
      allowed: true,
      used: active.length,
      limit: RATE_LIMIT_MAX_WRITES,
      remaining: Math.max(0, RATE_LIMIT_MAX_WRITES - active.length),
      retryAfterSeconds: 0,
      resetAt: new Date(oldest + RATE_LIMIT_WINDOW_MS).toISOString(),
    };
  }

  async getRateLimitStatus(): Promise<RateLimitDecision> {
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const raw =
      (await this.ctx.storage.get<number[]>(RATE_LIMIT_STORAGE_KEY)) ?? [];
    const active = raw.filter((ts) => ts > cutoff);
    const oldest = active[0] ?? now;
    const remaining = Math.max(0, RATE_LIMIT_MAX_WRITES - active.length);
    const retryAfterSeconds =
      remaining === 0
        ? Math.ceil(Math.max(1000, oldest + RATE_LIMIT_WINDOW_MS - now) / 1000)
        : 0;
    return {
      allowed: remaining > 0,
      used: active.length,
      limit: RATE_LIMIT_MAX_WRITES,
      remaining,
      retryAfterSeconds,
      resetAt: new Date(oldest + RATE_LIMIT_WINDOW_MS).toISOString(),
    };
  }

  async addToDraft(input: AddToDraftInput): Promise<DraftOrder> {
    const nowIso = new Date().toISOString();
    const existing =
      (await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY)) ?? null;

    const mergedItems: DraftItem[] = existing
      ? existing.items.map((item) => ({ ...item }))
      : [];

    for (const incoming of input.items ?? []) {
      const idx = mergedItems.findIndex(
        (i) => i.productId === incoming.productId
      );
      if (idx >= 0) {
        mergedItems[idx] = {
          productId: incoming.productId,
          quantity: Math.min(10000, mergedItems[idx]!.quantity + incoming.quantity),
        };
      } else {
        if (mergedItems.length >= 25) {
          throw new Error("A draft order may contain at most 25 unique products.");
        }
        mergedItems.push({
          productId: incoming.productId,
          quantity: Math.min(10000, incoming.quantity),
        });
      }
    }

    const updated: DraftOrder = {
      draftId: existing?.draftId ?? `draft_${crypto.randomUUID().slice(0, 12)}`,
      customerId: input.customerId ?? existing?.customerId ?? null,
      orderDate: input.orderDate ?? existing?.orderDate ?? null,
      status: input.status ?? existing?.status ?? "pending",
      items: mergedItems,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    await this.ctx.storage.put(DRAFT_STORAGE_KEY, updated);
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS);
    return updated;
  }

  async viewDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY)) ?? null;
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existing = await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY);
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: Boolean(existing) };
  }

  async alarm(): Promise<void> {
    // Expire untouched drafts after 24 hours; keep any rate-limit audit window intact.
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
  }
}

export function getUserStateStub(
  env: Env,
  ctx: Pick<TenantContext, "orgId" | "userId">
) {
  const objectName = tenantObjectName(ctx);
  const id = env.USER_STATE.idFromName(objectName);
  return {
    objectName,
    stub: env.USER_STATE.get(id),
  };
}
