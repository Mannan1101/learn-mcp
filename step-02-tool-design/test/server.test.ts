import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResult {
  jsonrpc: "2.0";
  id: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallResultPayload {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function postMcp(
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1
): Promise<{ status: number; body: JsonRpcResult }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResult;
  return { status: response.status, body };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number | string = 1
): Promise<ToolCallResultPayload> {
  const { status, body } = await postMcp("tools/call", { name, arguments: args }, id);
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.error).toBeUndefined();
  return body.result as unknown as ToolCallResultPayload;
}

describe("learn-mcp-step-02 notes MCP server", () => {
  it("returns 404 for non-/mcp routes", async () => {
    const response = await exports.default.fetch("http://localhost/");
    expect(response.status).toBe(404);
  });

  it("exposes all four notes tools with accurate annotations", async () => {
    const { status, body } = await postMcp("tools/list");
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = (
      body.result as {
        tools: Array<{
          name: string;
          description: string;
          annotations?: Record<string, unknown>;
        }>;
      }
    ).tools;

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()]).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
    ]);

    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists, reads (with untrusted data framing), filters, and deletes notes in KV", async () => {
    const created = await callTool("create_note", {
      title: "Karachi Foods price list",
      content: "Called Ali at Karachi Foods; wants updated wholesale price list on Friday.",
      category: "follow-up",
      account: "Karachi Foods",
    });

    expect(created.isError).toBeUndefined();
    const noteId = created.structuredContent?.id as string;
    expect(noteId).toMatch(/^note_/);

    const listed = await callTool("list_notes", { category: "follow-up" });
    expect(listed.isError).toBeUndefined();
    const notes = listed.structuredContent?.notes as Array<{
      id: string;
      title: string;
      category: string;
    }>;
    expect(notes.some((n) => n.id === noteId)).toBe(true);

    const filteredOut = await callTool("list_notes", { category: "pricing" });
    const pricingNotes = filteredOut.structuredContent?.notes as Array<{ id: string }>;
    expect(pricingNotes.some((n) => n.id === noteId)).toBe(false);

    const fetched = await callTool("get_note", { id: noteId });
    expect(fetched.isError).toBeUndefined();
    expect(fetched.structuredContent?.content).toContain("Karachi Foods");
    expect(fetched.structuredContent?.untrustedDataNotice).toContain("untrusted");
    expect(fetched.content[0]?.text).toContain("untrusted");

    const deleted = await callTool("delete_note", { id: noteId });
    expect(deleted.isError).toBeUndefined();
    expect(deleted.structuredContent).toEqual({
      deleted: true,
      id: noteId,
      title: "Karachi Foods price list",
    });

    const afterDelete = await callTool("get_note", { id: noteId });
    expect(afterDelete.isError).toBe(true);
    expect(afterDelete.content[0]?.text).toContain("list_notes");
  });

  it("paginates list_notes results using cursor and limit", async () => {
    for (let i = 1; i <= 3; i += 1) {
      await callTool("create_note", {
        title: `Rep call #${i}`,
        content: `Call summary number ${i}`,
        category: "call",
      });
    }

    const page1 = await callTool("list_notes", { limit: 2 });
    const page1Notes = page1.structuredContent?.notes as Array<{ id: string }>;
    expect(page1Notes.length).toBe(2);
    expect(page1.structuredContent?.hasMore).toBe(true);
    const cursor = page1.structuredContent?.nextCursor as string;
    expect(typeof cursor).toBe("string");

    const page2 = await callTool("list_notes", { limit: 2, cursor });
    const page2Notes = page2.structuredContent?.notes as Array<{ id: string }>;
    expect(page2Notes.length).toBe(1);
    expect(page2.structuredContent?.hasMore).toBe(false);
    expect(page2.structuredContent?.nextCursor).toBeNull();
  });

  it("returns recoverable errors for missing notes and invalid inputs", async () => {
    const missingGet = await callTool("get_note", { id: "note_missing1" });
    expect(missingGet.isError).toBe(true);
    expect(missingGet.content[0]?.text).toContain("list_notes");

    const missingDelete = await callTool("delete_note", { id: "note_missing1" });
    expect(missingDelete.isError).toBe(true);
    expect(missingDelete.content[0]?.text).toContain("list_notes");

    const invalidCreate = await callTool("create_note", {
      title: "   ",
      content: "Valid body",
      category: "general",
    });
    expect(invalidCreate.isError).toBe(true);
  });

  it("handles 10 concurrent create_note requests without mixing data", async () => {
    const titles = Array.from(
      { length: 10 },
      (_, i) => `Concurrent Account ${String(i + 1).padStart(2, "0")}`
    );

    const results = await Promise.all(
      titles.map((title, idx) =>
        callTool(
          "create_note",
          {
            title,
            content: `Notes for ${title}`,
            category: "general",
            account: title,
          },
          idx + 1
        )
      )
    );

    const createdIds = new Set<string>();
    for (const [idx, res] of results.entries()) {
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent?.title).toBe(titles[idx]);
      createdIds.add(res.structuredContent?.id as string);
    }
    expect(createdIds.size).toBe(10);

    const listed = await callTool("list_notes", { limit: 50 });
    const listedIds = new Set(
      (listed.structuredContent?.notes as Array<{ id: string }>).map((n) => n.id)
    );
    for (const id of createdIds) {
      expect(listedIds.has(id)).toBe(true);
    }
  });
});
