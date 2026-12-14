import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { copyDemoSalesToOrg } from "../src/db.ts";

function loadUrl(preferEnterprise: boolean): string {
  const keys = preferEnterprise
    ? ["ENTERPRISE_MIGRATION_DATABASE_URL", "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_ENTERPRISE_HYPERDRIVE"]
    : ["MIGRATION_DATABASE_URL", "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE", "DATABASE_URL"];

  for (const key of keys) {
    if (process.env[key]?.trim()) return process.env[key]!.trim();
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (existsSync(devVarsPath)) {
    for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (keys.includes(key) && value) return value;
    }
  }

  throw new Error("Target database connection string is not set in .dev.vars.");
}

async function main(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim();
  const isEnterprise = process.argv.includes("--enterprise");
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <org_id> [--enterprise]");
    process.exit(1);
  }

  const connectionString = loadUrl(isEnterprise);
  await copyDemoSalesToOrg(connectionString, targetOrgId);
  console.log(
    `Seeded demo sales data into company ${targetOrgId} (${isEnterprise ? "enterprise" : "shared"} database)`
  );
}

main().catch((err) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
