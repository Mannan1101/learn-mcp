import { describe, expect, it } from "vitest";
import {
  assertTenantEnvelope,
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
  tenantOrgObjectName,
  type TenantContext,
} from "../../src/tenant";

const sampleCtx: TenantContext = {
  orgId: "org_alpha_01",
  userId: "usr_alice_01",
  role: "admin",
  tier: "shared",
  dbBinding: "HYPERDRIVE",
  requestId: "req-1234",
};

describe("tenant helpers", () => {
  it("builds deterministic org-prefixed KV keys and rejects unsafe parts", () => {
    expect(tenantKey(sampleCtx, "settings")).toBe("org:org_alpha_01:settings");
    expect(tenantKey(sampleCtx, "cache", "summary")).toBe(
      "org:org_alpha_01:cache:summary"
    );

    expect(() => tenantKey(sampleCtx)).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(sampleCtx, "../other")).toThrow();
    expect(() => tenantKey(sampleCtx, "bad key")).toThrow();
    expect(() => tenantKey(sampleCtx, "org:*")).toThrow();
  });

  it("builds deterministic Durable Object instance names", () => {
    expect(tenantObjectName(sampleCtx)).toBe(
      "org:org_alpha_01:user:usr_alice_01"
    );
    expect(tenantObjectName(sampleCtx, "draft")).toBe(
      "org:org_alpha_01:user:usr_alice_01:draft"
    );
    expect(tenantOrgObjectName(sampleCtx)).toBe("org:org_alpha_01:state");
    expect(tenantOrgObjectName(sampleCtx, "rate_limit")).toBe(
      "org:org_alpha_01:rate_limit"
    );
  });

  it("creates and validates TenantEnvelope for background jobs", () => {
    const envl = createTenantEnvelope(sampleCtx);
    expect(envl).toEqual({
      orgId: "org_alpha_01",
      userId: "usr_alice_01",
      requestId: "req-1234",
    });

    expect(assertTenantEnvelope(envl, "org_alpha_01")).toEqual(envl);
    expect(() => assertTenantEnvelope(null)).toThrow();
    expect(() => assertTenantEnvelope(envl, "org_beta_02")).toThrow();
    expect(() =>
      assertTenantEnvelope({ orgId: "", userId: "u", requestId: "r" })
    ).toThrow();
  });
});
