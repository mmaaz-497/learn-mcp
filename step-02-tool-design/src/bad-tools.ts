import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/*
 * ⚠️ A DELIBERATELY BADLY DESIGNED TOOL, kept only for comparison.
 * It is NOT registered on the server (nothing calls registerBadTools), so the
 * model never sees it. Compare it with create_note in server.ts, and read
 * TOOL-DESIGN.md for why each choice below makes the model call it wrongly.
 */
export function registerBadTools(server: McpServer): void {
  server.registerTool(
    "notes", // Vague: is this list, read, create or delete?
    {
      // No title, no description: the model has to guess what this does.
      inputSchema: z.object({
        // Loose: one free-form string, no limits, no hint of the expected format.
        data: z.string(),
        // A string "mode" instead of separate tools or an enum.
        mode: z.string().optional(),
      }),
      // No annotations: the host must assume it may delete or change anything.
    },
    async ({ data, mode }) => {
      if (mode && mode !== "add") {
        // Throws instead of returning a recoverable error the model can act on.
        throw new Error("bad mode");
      }
      const [account, ...rest] = data.split(":");
      await env.NOTES.put(`note:${crypto.randomUUID()}`, JSON.stringify({ account, text: rest.join(":") }));
      // Returns no id and no structured content, so the model cannot follow up.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
