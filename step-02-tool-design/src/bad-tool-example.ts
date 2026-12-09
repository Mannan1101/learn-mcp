import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately poorly designed tool example for educational comparison only.
 * This file is NOT imported or registered by the live MCP server.
 *
 * Problems demonstrated here:
 * 1. Vague name ("do_note") that merges create/read/delete into one tool.
 * 2. Missing description and parameter descriptions.
 * 3. Loose schema (unvalidated strings, no enum, no length limits).
 * 4. Missing annotations (host cannot tell read vs destructive delete apart).
 * 5. No structuredContent / outputSchema, and opaque error text.
 * 6. Module-level in-memory Map that loses data across Worker isolates.
 */
const inMemoryNotes = new Map<string, string>();

export function registerBadToolExample(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      inputSchema: z.object({
        mode: z.string(),
        id: z.string().optional(),
        text: z.string().optional(),
      }),
    },
    async ({ mode, id, text }) => {
      if (mode === "add") {
        const key = id ?? String(Date.now());
        inMemoryNotes.set(key, text ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (mode === "del") {
        inMemoryNotes.delete(id ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (mode === "get") {
        const value = inMemoryNotes.get(id ?? "");
        if (!value) {
          return { content: [{ type: "text", text: "ERR_404" }] };
        }
        return { content: [{ type: "text", text: value }] };
      }

      return { content: [{ type: "text", text: "bad mode" }] };
    }
  );
}
