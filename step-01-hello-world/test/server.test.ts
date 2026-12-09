import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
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

describe("learn-mcp-step-01 remote MCP server", () => {
  it("returns 404 for routes other than /mcp", async () => {
    const response = await exports.default.fetch("http://localhost/");
    expect(response.status).toBe(404);
  });

  it("advertises greet and get_time via tools/list with readOnlyHint annotations", async () => {
    const { status, body } = await postMcp("tools/list");
    expect(status, JSON.stringify(body)).toBe(200);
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

    expect(tools.map((tool) => tool.name)).toEqual(["greet", "get_time"]);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });

  it("greets a user by name with text and structuredContent", async () => {
    const { status, body } = await postMcp("tools/call", {
      name: "greet",
      arguments: { name: "  Ayesha  " },
    });

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const result = body.result as unknown as ToolCallResultPayload;
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain("Ayesha");
    expect(result.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom's MCP server.",
      name: "Ayesha",
    });
  });

  it("rejects empty names on greet", async () => {
    const { status, body } = await postMcp("tools/call", {
      name: "greet",
      arguments: { name: "   " },
    });

    expect(status).toBe(200);
    const result = body.result as unknown as ToolCallResultPayload;
    expect(result.isError).toBe(true);
  });

  it("returns current time in UTC by default and supports IANA timezones", async () => {
    const utcCall = await postMcp("tools/call", {
      name: "get_time",
      arguments: {},
    });
    expect(utcCall.status).toBe(200);
    const utcResult = utcCall.body.result as unknown as ToolCallResultPayload;
    expect(utcResult.isError).toBeUndefined();
    expect(utcResult.structuredContent?.timezone).toBe("UTC");
    expect(typeof utcResult.structuredContent?.iso).toBe("string");

    const karachiCall = await postMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    expect(karachiCall.status).toBe(200);
    const karachiResult = karachiCall.body
      .result as unknown as ToolCallResultPayload;
    expect(karachiResult.isError).toBeUndefined();
    expect(karachiResult.structuredContent?.timezone).toBe("Asia/Karachi");
    expect(karachiResult.content[0]?.text).toContain("Asia/Karachi");
  });

  it("returns a recoverable MCP tool error for an invalid IANA timezone", async () => {
    const { status, body } = await postMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const result = body.result as unknown as ToolCallResultPayload;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Invalid IANA timezone");
  });

  it("handles 20 concurrent greet requests without mixing names across callers", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `Caller-${String(index + 1).padStart(2, "0")}`
    );

    const responses = await Promise.all(
      names.map((name, index) =>
        postMcp(
          "tools/call",
          {
            name: "greet",
            arguments: { name },
          },
          index + 1
        )
      )
    );

    for (const [index, response] of responses.entries()) {
      const expectedName = names[index];
      expect(response.status).toBe(200);
      expect(response.body.id).toBe(index + 1);
      expect(response.body.error).toBeUndefined();

      const result = response.body.result as unknown as ToolCallResultPayload;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent?.name).toBe(expectedName);
      expect(result.content[0]?.text).toContain(expectedName);

      // Verify no other caller's name leaked into this response.
      for (const otherName of names) {
        if (otherName !== expectedName) {
          expect(result.content[0]?.text).not.toContain(otherName);
        }
      }
    }
  });

  it("supports server/discover on the 2026-07-28 spec and stateless 2025-era fallback", async () => {
    const discover = await postMcp("server/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.error).toBeUndefined();
    const discoverResult = discover.body.result as {
      capabilities?: { tools?: unknown };
      _meta?: Record<string, { name?: string }>;
    };
    expect(discoverResult._meta?.[SERVER_INFO_META_KEY]?.name).toBe(
      "learn-mcp-step-01"
    );
    expect(discoverResult.capabilities?.tools).toBeDefined();

    // Legacy 2025-era stateless call (no _meta envelope) should still work
    // for clients that have not yet upgraded to 2026-07-28.
    const legacyResponse = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "greet",
          arguments: { name: "Bilal" },
        },
      }),
    });

    expect(legacyResponse.status).toBe(200);
    const contentType = legacyResponse.headers.get("content-type") ?? "";
    const text = await legacyResponse.text();
    expect(contentType.includes("application/json") || contentType.includes("text/event-stream")).toBe(true);
    expect(text).toContain("Hello, Bilal!");
  });
});
