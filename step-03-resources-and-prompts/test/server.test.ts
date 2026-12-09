import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server";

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

function modernHeaders(
  method: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
    ...extra,
  };
}

function modernMeta(): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
    [CLIENT_INFO_META_KEY]: { name: "vitest", version: "1.0.0" },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
}

async function postMcp(
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1
): Promise<{ status: number; body: JsonRpcResult }> {
  const extraHeaders: Record<string, string> = {};
  if (typeof params.name === "string") {
    extraHeaders["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    extraHeaders["Mcp-Name"] = params.uri;
  }

  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: modernHeaders(method, extraHeaders),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: modernMeta(),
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
  const { status, body } = await postMcp(
    "tools/call",
    { name, arguments: args },
    id
  );
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.error).toBeUndefined();
  return body.result as unknown as ToolCallResultPayload;
}

describe("learn-mcp-step-03 resources and prompts MCP server", () => {
  it("returns 404 for routes other than /mcp", async () => {
    const response = await exports.default.fetch("http://localhost/");
    expect(response.status).toBe(404);
  });

  it("advertises tools, resources (listChanged), and prompts capabilities", async () => {
    const { status, body } = await postMcp("server/discover");
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.error).toBeUndefined();

    const capabilities = (
      body.result as {
        capabilities?: {
          tools?: unknown;
          resources?: { listChanged?: boolean };
          prompts?: unknown;
        };
      }
    ).capabilities;

    expect(capabilities?.tools).toBeDefined();
    expect(capabilities?.resources?.listChanged).toBe(true);
    expect(capabilities?.prompts).toBeDefined();
  });

  it("publishes note://{id} template, lists created notes as resources, reads them, and removes them on delete", async () => {
    const templatesRes = await postMcp("resources/templates/list");
    expect(templatesRes.status).toBe(200);
    const templates = (
      templatesRes.body.result as {
        resourceTemplates: Array<{ uriTemplate: string; name: string }>;
      }
    ).resourceTemplates;
    expect(templates.some((t) => t.uriTemplate === "note://{id}")).toBe(true);

    const created = await callTool("create_note", {
      title: "Karachi Foods Q4 price list",
      content: "Send updated carton pricing to Ali before Friday noon.",
      category: "follow-up",
      account: "Karachi Foods",
    });
    const noteId = created.structuredContent?.id as string;
    const expectedUri = `note://${noteId}`;

    const listRes = await postMcp("resources/list");
    expect(listRes.status).toBe(200);
    const resources = (
      listRes.body.result as {
        resources: Array<{ uri: string; name: string; mimeType?: string }>;
      }
    ).resources;
    const listedNote = resources.find((r) => r.uri === expectedUri);
    expect(listedNote).toBeDefined();
    expect(listedNote?.name).toBe("Karachi Foods Q4 price list");
    expect(listedNote?.mimeType).toBe("text/plain");

    const readRes = await postMcp("resources/read", { uri: expectedUri });
    expect(readRes.status, JSON.stringify(readRes.body)).toBe(200);
    expect(readRes.body.error).toBeUndefined();
    const contents = (
      readRes.body.result as {
        contents: Array<{ uri: string; text?: string; mimeType?: string }>;
      }
    ).contents;
    expect(contents[0]?.uri).toBe(expectedUri);
    expect(contents[0]?.text).toContain("Send updated carton pricing");
    expect(contents[0]?.text).toContain("untrusted");

    await callTool("delete_note", { id: noteId });

    const listAfterDelete = await postMcp("resources/list");
    const remaining = (
      listAfterDelete.body.result as { resources: Array<{ uri: string }> }
    ).resources;
    expect(remaining.some((r) => r.uri === expectedUri)).toBe(false);

    const missingRead = await postMcp("resources/read", { uri: expectedUri });
    expect(missingRead.body.error).toBeDefined();
  });

  it("lists and renders the summarize_notes prompt with and without tag", async () => {
    const promptsList = await postMcp("prompts/list");
    expect(promptsList.status).toBe(200);
    const prompts = (
      promptsList.body.result as {
        prompts: Array<{ name: string; description?: string }>;
      }
    ).prompts;
    expect(prompts.map((p) => p.name)).toContain("summarize_notes");

    const withoutTag = await postMcp("prompts/get", {
      name: "summarize_notes",
    });
    expect(withoutTag.status, JSON.stringify(withoutTag.body)).toBe(200);
    const defaultMsg = (
      withoutTag.body.result as {
        messages: Array<{ role: string; content: { text: string } }>;
      }
    ).messages[0]?.content.text;
    expect(defaultMsg).toContain("list_notes");
    expect(defaultMsg).toContain("note://");

    const withTag = await postMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    expect(withTag.status, JSON.stringify(withTag.body)).toBe(200);
    const taggedMsg = (
      withTag.body.result as {
        messages: Array<{ role: string; content: { text: string } }>;
      }
    ).messages[0]?.content.text;
    expect(taggedMsg).toContain('"pricing"');
  });

  it("acknowledges subscriptions/listen for resourcesListChanged and fires notify hook on create/delete", async () => {
    const listenResponse = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: modernHeaders("subscriptions/listen"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "subscriptions/listen",
        params: {
          notifications: {
            resourcesListChanged: true,
          },
          _meta: modernMeta(),
        },
      }),
    });

    expect(listenResponse.status).toBe(200);
    expect(listenResponse.headers.get("content-type")).toContain(
      "text/event-stream"
    );

    const reader = listenResponse.body?.getReader();
    expect(reader).toBeDefined();
    const firstChunk = await reader!.read();
    const firstText = new TextDecoder().decode(firstChunk.value);
    expect(firstText).toContain("notifications/subscriptions/acknowledged");
    expect(firstText).toContain('"resourcesListChanged":true');
    await reader!.cancel();

    const onResourcesChanged = vi.fn();
    const testHandler = createMcpHandler(() => createServer(onResourcesChanged));

    const createReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: modernHeaders("tools/call", { "Mcp-Name": "create_note" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            title: "Notify hook test",
            content: "Check resourcesChanged hook fires.",
            category: "general",
          },
          _meta: modernMeta(),
        },
      }),
    });

    const createRes = await testHandler.fetch(createReq);
    expect(createRes.status).toBe(200);
    const createdJson = (await createRes.json()) as JsonRpcResult;
    const createdId = (
      createdJson.result as { structuredContent?: { id?: string } }
    ).structuredContent?.id as string;
    expect(onResourcesChanged).toHaveBeenCalledTimes(1);

    const deleteReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: modernHeaders("tools/call", { "Mcp-Name": "delete_note" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "delete_note",
          arguments: { id: createdId },
          _meta: modernMeta(),
        },
      }),
    });

    const deleteRes = await testHandler.fetch(deleteReq);
    expect(deleteRes.status).toBe(200);
    expect(onResourcesChanged).toHaveBeenCalledTimes(2);
  });

  it("keeps tools safe with recoverable errors and concurrent writes", async () => {
    const missingGet = await callTool("get_note", { id: "note_missing1" });
    expect(missingGet.isError).toBe(true);
    expect(missingGet.content[0]?.text).toContain("list_notes");

    const titles = Array.from(
      { length: 10 },
      (_, i) => `Concurrent Note ${String(i + 1).padStart(2, "0")}`
    );

    const results = await Promise.all(
      titles.map((title, idx) =>
        callTool(
          "create_note",
          {
            title,
            content: `Body for ${title}`,
            category: "call",
          },
          idx + 1
        )
      )
    );

    const ids = new Set(results.map((r) => r.structuredContent?.id as string));
    expect(ids.size).toBe(10);
  });
});
