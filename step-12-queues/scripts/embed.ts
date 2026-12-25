import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { copyDemoSalesToOrg, forTenantConnection } from "../src/db.ts";
import { embedTexts } from "../src/embeddings.ts";
import { embedAndStoreCompanyKnowledge } from "../src/policies-seed.ts";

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

async function main(): Promise<void> {
  const vars = readDevVars();
  const sharedUrl = getVar(vars, "MIGRATION_DATABASE_URL", "DATABASE_URL");
  const entUrl = getVar(vars, "ENTERPRISE_MIGRATION_DATABASE_URL");
  const accountId = getVar(vars, "CLOUDFLARE_ACCOUNT_ID");
  const apiToken = getVar(vars, "WORKERS_AI_API_TOKEN");
  const explicitMode = getVar(vars, "EMBED_MODE");

  // Use real Workers AI REST API when token + account ID are provided and EMBED_MODE isn't forced to "test".
  const mode = apiToken && accountId && explicitMode !== "test" ? "workers_ai_rest" : "test";

  if (!sharedUrl) {
    throw new Error("MIGRATION_DATABASE_URL is required in .dev.vars.");
  }

  const embedFn = (texts: string[]) =>
    embedTexts(texts, { mode, accountId, apiToken });

  const targets: Array<{
    label: string;
    url: string;
    orgId: string;
    profile: "standard" | "enterprise";
  }> = [
    {
      label: "shared (standard)",
      url: sharedUrl,
      orgId: "org_eval_standard",
      profile: "standard",
    },
  ];
  if (entUrl) {
    targets.push({
      label: "enterprise",
      url: entUrl,
      orgId: "org_eval_enterprise",
      profile: "enterprise",
    });
  }

  for (const t of targets) {
    await copyDemoSalesToOrg(t.url, t.orgId);
    const summary = await forTenantConnection(t.url, t.orgId, (client) =>
      embedAndStoreCompanyKnowledge(client, t.orgId, t.profile, embedFn)
    );
    console.log(
      `Embedded [${t.label}] org=${t.orgId}: ${summary.passagesWritten} passages, ${summary.productsEmbedded} products (model=${summary.embedModel})`
    );
  }
}

main().catch((err) => {
  console.error("Embed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
