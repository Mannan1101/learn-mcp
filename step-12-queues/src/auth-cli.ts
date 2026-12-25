import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { DatabaseSync } from "node:sqlite";
import { createCimdFetcher } from "./cimd-fetch";

/**
 * Node-only Better Auth configuration used solely by `npx auth generate`
 * to emit SQLite/D1 migrations matching src/auth.ts.
 */
export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://127.0.0.1:8787",
  secret: "cli-schema-generation-placeholder-secret",
  emailAndPassword: {
    enabled: true,
  },
  plugins: [
    jwt(),
    organization(),
    mcp({
      loginPage: "/login",
      consentPage: "/consent",
      resource: "http://127.0.0.1:8787/mcp",
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      scopes: ["openid", "profile", "email", "offline_access"],
    }),
    cimd({
      fetchClientMetadataResource: createCimdFetcher(),
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
