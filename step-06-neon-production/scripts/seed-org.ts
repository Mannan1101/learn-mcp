import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { copyDemoSalesToOrg } from "../src/db.ts";

function loadConnectionString(): string {
  for (const key of [
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
    "MIGRATION_DATABASE_URL",
    "DATABASE_URL",
  ]) {
    if (process.env[key]?.trim()) return process.env[key]!.trim();
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (existsSync(devVarsPath)) {
    const content = readFileSync(devVarsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (
        (key === "MIGRATION_DATABASE_URL" || key === "DATABASE_URL") &&
        value
      ) {
        return value;
      }
    }
  }

  throw new Error(
    "MIGRATION_DATABASE_URL (or DATABASE_URL) is not set. Add it to .dev.vars or pass it in the environment."
  );
}

async function main(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <org_id>");
    process.exit(1);
  }

  const connectionString = loadConnectionString();
  await copyDemoSalesToOrg(connectionString, targetOrgId);
  console.log(`Seeded demo sales data into company: ${targetOrgId} (with RLS tenant context)`);
}

main().catch((err) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
