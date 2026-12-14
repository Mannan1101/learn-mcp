import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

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
    const value = trimmed.slice(eq + 1).trim();
    if (value) vars[key] = value;
  }
  return vars;
}

function getEnvVar(devVars: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    if (process.env[name]?.trim()) return process.env[name]!.trim();
    if (devVars[name]?.trim()) return devVars[name]!.trim();
  }
  return undefined;
}

async function migrateOneDatabase(
  label: string,
  databaseUrl: string,
  files: string[],
  migrationsDir: string,
  connectorPassword?: string
): Promise<void> {
  console.log(`\n=== Migrating tenant database [${label}] ===`);
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error(`[${label}] Migration pg client error:`, err.message);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedRes = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations"
    );
    const applied = new Set(appliedRes.rows.map((row) => row.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[${label}] Skipping: ${file}`);
        continue;
      }

      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`[${label}] Applying: ${file}`);
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          "org_stockroom_demo",
        ]);
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    if (connectorPassword) {
      const escaped = client.escapeLiteral(connectorPassword);
      await client.query(
        `ALTER ROLE stockroom_app WITH LOGIN PASSWORD ${escaped} NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`
      );
      console.log(`[${label}] Synchronized stockroom_app password.`);
    }
  } finally {
    await client.end();
  }
}

async function runAllTenantMigrations(): Promise<void> {
  const devVars = readDevVars();
  const sharedUrl = getEnvVar(devVars, "MIGRATION_DATABASE_URL", "DATABASE_URL");
  const enterpriseUrl = getEnvVar(devVars, "ENTERPRISE_MIGRATION_DATABASE_URL");
  const connectorPassword = getEnvVar(devVars, "CONNECTOR_PASSWORD");

  if (!sharedUrl) {
    throw new Error("MIGRATION_DATABASE_URL is required in .dev.vars or environment.");
  }

  const migrationsDir = path.resolve(process.cwd(), "db", "migrations");
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const targets: Array<{ label: string; url: string }> = [
    { label: "shared", url: sharedUrl },
  ];
  if (enterpriseUrl) {
    targets.push({ label: "enterprise", url: enterpriseUrl });
  }

  for (const target of targets) {
    await migrateOneDatabase(
      target.label,
      target.url,
      files,
      migrationsDir,
      connectorPassword
    );
  }

  console.log(`\nAll migrations up to date across ${targets.length} tenant database(s).`);
}

runAllTenantMigrations().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
