import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here is
 * shared between requests or users. If you ever need data to last between
 * calls, put it in a store (KV, D1, Neon or a Durable Object), never in a
 * variable at module level.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // Tool 1: greet. The description and schema are written for the model:
  // they tell it when to call the tool and what to pass.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet, welcome or say hi to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ayesha\"."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's first MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting, name },
      };
    },
  );

  // Tool 2: get_time. A second tool lets you watch the model choose
  // between tools based on their descriptions.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time. Pass an IANA timezone (for example \"Asia/Karachi\" or \"America/New_York\") to get the local time there; leave it out to get UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional IANA timezone name, for example \"Europe/London\". Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      let localTime: string;
      try {
        // Intl throws a RangeError for an unknown timezone, which is how we
        // validate the name without keeping our own list of timezones.
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can read it and retry.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA timezone. Try a name like "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `The time in ${tz} is ${localTime}.` }],
        structuredContent: { timezone: tz, localTime, iso: now.toISOString() },
      };
    },
  );

  return server;
}
