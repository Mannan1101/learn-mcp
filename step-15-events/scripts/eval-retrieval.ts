import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { copyDemoSalesToOrg, forTenantConnection } from "../src/db.ts";
import {
  PRODUCT_SIMILARITY_THRESHOLD,
  POLICY_SIMILARITY_THRESHOLD,
  embedTexts,
  formatPgVector,
} from "../src/embeddings.ts";
import {
  embedAndStoreCompanyKnowledge,
  type PolicyProfile,
} from "../src/policies-seed.ts";
import { FIND_PRODUCTS_HYBRID_SQL, SEARCH_SALES_POLICY_SQL } from "../src/queries.ts";

interface EvalFile {
  policyThreshold: number;
  productThreshold: number;
  policyQuestions: Array<{
    id: string;
    profile: PolicyProfile;
    query: string;
    expectedDocument: string | null;
    expectedLine: number | null;
    abstain: boolean;
  }>;
  productQueries: Array<{
    id: string;
    query: string;
    expectedSku: string;
  }>;
}

function readDevVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (!existsSync(devVarsPath)) return vars;
  for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (val) vars[key] = val;
  }
  return vars;
}

function getVar(vars: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    if (process.env[name]?.trim()) return process.env[name]!.trim();
    if (vars[name]?.trim()) return vars[name]!.trim();
  }
  return undefined;
}

function extractSkuTokens(query: string): string[] {
  const matches = query.toUpperCase().match(/\bSKU-[A-Z0-9-]+\b/g);
  return matches ? [...new Set(matches)] : [];
}

async function main(): Promise<void> {
  const evalPath = path.resolve(process.cwd(), "evals", "retrieval.json");
  const suite = JSON.parse(readFileSync(evalPath, "utf8")) as EvalFile;
  const vars = readDevVars();

  const sharedUrl = getVar(vars, "MIGRATION_DATABASE_URL", "DATABASE_URL");
  const entUrl = getVar(vars, "ENTERPRISE_MIGRATION_DATABASE_URL") ?? sharedUrl;
  const accountId = getVar(vars, "CLOUDFLARE_ACCOUNT_ID");
  const apiToken = getVar(vars, "WORKERS_AI_API_TOKEN");
  const forceTest = process.argv.includes("--test") || getVar(vars, "EMBED_MODE") === "test";

  const mode =
    !forceTest && apiToken && accountId ? "workers_ai_rest" : "test";
  const embedFn = (texts: string[]) =>
    embedTexts(texts, { mode, accountId, apiToken });

  if (!sharedUrl || !entUrl || sharedUrl.includes("ep-example")) {
    throw new Error("Real Neon MIGRATION_DATABASE_URL is required in .dev.vars to run eval:retrieval.");
  }

  // Ensure deterministic fresh eval embeddings for both profiles under the chosen model.
  await copyDemoSalesToOrg(sharedUrl, "org_eval_standard");
  await forTenantConnection(sharedUrl, "org_eval_standard", (c) =>
    embedAndStoreCompanyKnowledge(c, "org_eval_standard", "standard", embedFn)
  );
  await copyDemoSalesToOrg(entUrl, "org_eval_enterprise");
  await forTenantConnection(entUrl, "org_eval_enterprise", (c) =>
    embedAndStoreCompanyKnowledge(c, "org_eval_enterprise", "enterprise", embedFn)
  );

  const threshold = suite.policyThreshold ?? POLICY_SIMILARITY_THRESHOLD;
  const prodThreshold = suite.productThreshold ?? PRODUCT_SIMILARITY_THRESHOLD;

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;
  let productTotal = 0;
  let productHits = 0;

  for (const q of suite.policyQuestions) {
    const dbUrl = q.profile === "enterprise" ? entUrl : sharedUrl;
    const orgId =
      q.profile === "enterprise" ? "org_eval_enterprise" : "org_eval_standard";
    const { vectors } = await embedFn([q.query]);
    const vecStr = formatPgVector(vectors[0]!);

    const rows = await forTenantConnection(dbUrl, orgId, async (client) => {
      const res = await client.query<{
        document_id: string;
        line_number: number;
        similarity: number;
      }>(SEARCH_SALES_POLICY_SQL, [orgId, vecStr, 3]);
      return res.rows;
    });

    const filtered = rows.filter((r) => r.similarity >= threshold);

    if (q.abstain) {
      abstainTotal++;
      if (filtered.length === 0) {
        correctAbstentions++;
        console.log(`PASS [abstain] ${q.id}: abstained cleanly (max sim=${rows[0]?.similarity ?? 0})`);
      } else {
        console.error(
          `FAIL [abstain] ${q.id}: returned ${filtered[0]?.document_id}:${filtered[0]?.line_number} (sim=${filtered[0]?.similarity} >= ${threshold})`
        );
      }
    } else {
      answerableTotal++;
      const matched = filtered.some(
        (r) =>
          r.document_id === q.expectedDocument &&
          r.line_number === q.expectedLine
      );
      if (matched) {
        foundInTop3++;
        const hit = filtered.find(
          (r) =>
            r.document_id === q.expectedDocument &&
            r.line_number === q.expectedLine
        );
        console.log(
          `PASS [hit]     ${q.id}: ${q.expectedDocument}:L${q.expectedLine} (sim=${hit?.similarity})`
        );
      } else {
        console.error(
          `FAIL [miss]    ${q.id}: expected ${q.expectedDocument}:L${q.expectedLine}, got ${JSON.stringify(rows)}`
        );
      }
    }
  }

  for (const pq of suite.productQueries) {
    productTotal++;
    const { vectors } = await embedFn([pq.query]);
    const vecStr = formatPgVector(vectors[0]!);
    const skuTokens = extractSkuTokens(pq.query);

    const rows = await forTenantConnection(sharedUrl, "org_eval_standard", async (client) => {
      const res = await client.query<{
        sku: string;
        similarity: number;
        match_type: string;
      }>(FIND_PRODUCTS_HYBRID_SQL, ["org_eval_standard", vecStr, skuTokens, 3]);
      return res.rows.filter((r) => r.similarity >= prodThreshold);
    });

    if (rows[0]?.sku === pq.expectedSku) {
      productHits++;
      console.log(
        `PASS [prod]    ${pq.id}: #1 ${rows[0].sku} (${rows[0].match_type}, sim=${rows[0].similarity})`
      );
    } else {
      console.error(
        `FAIL [prod]    ${pq.id}: expected ${pq.expectedSku}, got ${JSON.stringify(rows)}`
      );
    }
  }

  console.log(
    `\nRetrieval Summary (mode=${mode}, policyThreshold=${threshold}):\n` +
      `  Found in top 3 : ${foundInTop3}/${answerableTotal}\n` +
      `  Correct abstain: ${correctAbstentions}/${abstainTotal}\n` +
      `  Hybrid products: ${productHits}/${productTotal}`
  );

  if (
    foundInTop3 < answerableTotal ||
    correctAbstentions < abstainTotal ||
    productHits < productTotal
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
