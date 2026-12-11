import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { copyDemoSalesToOrg } from "../src/db.ts";
import { Client } from "pg";

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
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
      if (key === "DATABASE_URL" && value) {
        return value;
      }
    }
  }

  throw new Error(
    "DATABASE_URL is not set. Add it to .dev.vars or pass DATABASE_URL in the environment."
  );
}

async function main(): Promise<void> {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <org_id>");
    process.exit(1);
  }

  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => {
    console.error("Seed pg client error:", err.message);
  });

  await client.connect();
  try {
    await copyDemoSalesToOrg(client, targetOrgId);
    console.log(`Seeded demo sales data into company: ${targetOrgId}`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
