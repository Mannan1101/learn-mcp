import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const SERVER_INFO = {
  name: "learn-mcp-step-01",
  version: "0.1.0",
} as const;

const greetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name cannot be empty.")
    .max(100, "Name must be at most 100 characters.")
    .describe("The name of the person to greet."),
});

const greetOutputSchema = z.object({
  greeting: z.string().describe("Friendly greeting text."),
  name: z.string().describe("Trimmed name of the person greeted."),
});

const getTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1, "Timezone cannot be empty.")
    .max(64, "Timezone identifier is too long.")
    .optional()
    .describe(
      "Optional IANA timezone name such as 'UTC', 'Asia/Karachi', or 'America/New_York'. Defaults to 'UTC' when omitted."
    ),
});

const getTimeOutputSchema = z.object({
  timezone: z.string().describe("Resolved IANA timezone identifier."),
  iso: z.string().describe("Current instant in ISO-8601 UTC format."),
  formatted: z
    .string()
    .describe("Human-readable date and time in the requested timezone."),
});

/**
 * Format a Date in an IANA timezone, returning null when the timezone is invalid.
 */
function formatTimeInTimezone(
  now: Date,
  timezone: string
): { timezone: string; iso: string; formatted: string } | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    });
    const resolvedTimezone = formatter.resolvedOptions().timeZone;
    return {
      timezone: resolvedTimezone,
      iso: now.toISOString(),
      formatted: formatter.format(now),
    };
  } catch (error) {
    // Intl.DateTimeFormat throws RangeError for unknown IANA timezones.
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

/**
 * Build a fresh, request-scoped McpServer instance.
 *
 * Called once per HTTP request by createMcpHandler so no server or request
 * state is ever shared across concurrent callers in the same Worker isolate.
 */
export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Generate a friendly welcome greeting for a person by name. Use this when asked to greet or welcome someone. Does not report the current time—use get_time for time or timezone questions.",
      inputSchema: greetInputSchema,
      outputSchema: greetOutputSchema,
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const result = {
        greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.`,
        name,
      };

      return {
        content: [{ type: "text", text: result.greeting }],
        structuredContent: result,
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Get the current date and time in UTC or a specified IANA timezone (such as 'Asia/Karachi', 'America/New_York', or 'Europe/London'). Use this when asked what time or date it is anywhere. Does not greet users—use greet for greetings.",
      inputSchema: getTimeInputSchema,
      outputSchema: getTimeOutputSchema,
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requestedZone = timezone ?? "UTC";
      const result = formatTimeInTimezone(new Date(), requestedZone);

      if (result === null) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${requestedZone}". Pass a valid IANA timezone such as "UTC", "Asia/Karachi", "America/New_York", or "Europe/London", or omit timezone to use UTC.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${result.timezone}: ${result.formatted} (${result.iso})`,
          },
        ],
        structuredContent: result,
      };
    }
  );

  return server;
}
