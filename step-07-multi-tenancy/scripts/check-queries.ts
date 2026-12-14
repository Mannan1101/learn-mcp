import { TOOL_BUSINESS_QUERIES } from "../src/queries.ts";

/**
 * Static check required by Step 06: ensures every business-table SQL statement in
 * `src/server.ts` explicitly filters by `org_id`.
 *
 * Unlike a live RLS test (data matrix), this catches a missing `WHERE org_id`
 * clause in application SQL even if RLS would hide cross-tenant rows at runtime.
 */
function assertEveryBusinessQueryFiltersOrgId(): void {
  const failures: string[] = [];

  for (const [name, sql] of Object.entries(TOOL_BUSINESS_QUERIES)) {
    const normalized = sql.replace(/\s+/g, " ").toLowerCase();
    if (!/\borg_id\b/.test(normalized)) {
      failures.push(`Query "${name}" does not reference org_id`);
    }
    if (!/(where|values)\b/.test(normalized)) {
      failures.push(`Query "${name}" has no WHERE or VALUES clause`);
    }
  }

  if (failures.length > 0) {
    console.error("Query check failed:\n" + failures.join("\n"));
    process.exit(1);
  }

  console.log(
    `Query check passed: all ${Object.keys(TOOL_BUSINESS_QUERIES).length} business SQL queries include explicit org_id scoping.`
  );
}

assertEveryBusinessQueryFiltersOrgId();
