import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const HYPERDRIVE_KEYS = [
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_ENTERPRISE_HYPERDRIVE",
] as const;

const devVarsPath = path.resolve(import.meta.dirname, ".dev.vars");
if (existsSync(devVarsPath)) {
  const lines = readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const key of HYPERDRIVE_KEYS) {
    if (process.env[key]) continue;
    const match = lines.find((l) => l.trim().startsWith(`${key}=`));
    if (match) {
      const value = match.trim().slice(`${key}=`.length).trim();
      if (value) process.env[key] = value;
    }
  }
}

if (!process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    "postgresql://stockroom_app:placeholder@ep-example.neon.tech/learn_mcp_step_08_shared?sslmode=require";
}
if (!process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_ENTERPRISE_HYPERDRIVE) {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_ENTERPRISE_HYPERDRIVE =
    "postgresql://stockroom_app:placeholder@ep-example.neon.tech/learn_mcp_step_08_enterprise?sslmode=require";
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          EMBED_MODE: "test",
        },
      },
    }),
  ],
});
