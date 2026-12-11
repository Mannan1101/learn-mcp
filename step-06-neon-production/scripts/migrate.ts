import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

function readDevVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (!existsSync(devVarsPath)) return vars;

  const content = readFileSync(devVarsPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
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

async function runMigrations(): Promise<void> {
  const devVars = readDevVars();
  const databaseUrl = getEnvVar(devVars, "MIGRATION_DATABASE_URL", "DATABASE_URL");
  if (!databaseUrl) {
    throw new Error(
      "MIGRATION_DATABASE_URL (or DATABASE_URL) is not set. Add it to .dev.vars or pass it in the environment."
    );
  }

  const connectorPassword = getEnvVar(devVars, "CONNECTOR_PASSWORD");
  const migrationsDir = path.resolve(process.cwd(), "db", "migrations");
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Migration pg client error:", err.message);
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
        console.log(`Skipping already applied migration: ${file}`);
        continue;
      }

      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`Applying migration: ${file}`);
      await client.query("BEGIN");
      try {
        // Set tenant context for FORCE ROW LEVEL SECURITY during seed migrations.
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

    // Sync the connector role password from CONNECTOR_PASSWORD if provided, keeping
    // passwords out of committed SQL migrations.
    if (connectorPassword) {
      const escaped = client.escapeLiteral(connectorPassword);
      await client.query(
        `ALTER ROLE stockroom_app WITH LOGIN PASSWORD ${escaped} NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`
      );
      console.log("Synchronized stockroom_app password from CONNECTOR_PASSWORD.");
    }

    console.log("All Neon migrations are up to date.");
  } finally {
    await client.end();
  }
}

runMigrations().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
