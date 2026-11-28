import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNote, deleteNote, getNote, listNotes } from "./notes-store";

/*
 * Tool design rules used below (see TOOL-DESIGN.md for the comparison):
 * - Names are verb_noun, so the model can tell the four tools apart at a glance.
 * - Each description says what the tool does, what it returns, and when to use
 *   a sibling tool instead.
 * - Schemas are tight: required fields, length limits, UUID ids, bounded limits.
 * - Every tool returns a short text summary plus structuredContent that matches
 *   its outputSchema.
 * - Annotations tell the host which tools only read and which one deletes.
 * - Failures return isError with a next step, instead of throwing.
 * - Note text is written by people, so it is returned as quoted data, never
 *   mixed into our own sentences where it could read like an instruction.
 */

// Shared schema pieces, so every tool describes the same field the same way.
const noteId = z.uuid().describe("The note's id, a UUID returned by create_note or list_notes.");
const account = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe('The customer account the note is about, for example "Karachi Foods".');

const noteSchema = z.object({
  id: z.string(),
  account: z.string(),
  text: z.string(),
  createdAt: z.string(),
});

const noteSummarySchema = z.object({
  id: z.string(),
  account: z.string(),
  preview: z.string(),
  createdAt: z.string(),
});

// A tool error the model can recover from: what went wrong, and what to do next.
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * Builds a brand-new MCP server for ONE request. createMcpHandler calls this on
 * every request, so nothing here is shared between requests or users. The notes
 * live in Workers KV (env.NOTES), which every copy of the Worker can read.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.2.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List sales notes, newest first, as short previews with their ids. Optionally filter to one customer account. " +
        "Use this to find a note's id or to see what has been recorded for an account; use get_note to read one note in full.",
      inputSchema: z.object({
        account: account
          .optional()
          .describe('Only return notes for this customer account, for example "Karachi Foods" (case does not matter). Leave out to list all accounts.'),
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return, 1 to 50. Defaults to 20."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("How many notes to skip, for the next page. Use the nextOffset from the previous result."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        total: z.number(),
        nextOffset: z.number().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account, limit, offset }) => {
      const result = await listNotes(env.NOTES, { account, limit, offset });
      const scope = account ? ` for "${account}"` : "";
      const more = result.nextOffset !== null ? ` More are available: call again with offset ${result.nextOffset}.` : "";
      const summary =
        result.total === 0
          ? `No notes found${scope}. Use create_note to add one.`
          : `Showing ${result.notes.length} of ${result.total} notes${scope}.${more}\n${JSON.stringify(result.notes, null, 2)}`;
      return { content: [{ type: "text", text: summary }], structuredContent: result };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Read one sales note in full by its id, including its account, full text and when it was created. " +
        "If you do not have the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: noteSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await getNote(env.NOTES, id);
      if (!note) {
        return toolError(`No note has the id ${id}. Call list_notes to find the right id.`);
      }
      // The note text is user-written data: return it as JSON, never as our own prose.
      return {
        content: [{ type: "text", text: `Note for "${note.account}":\n${JSON.stringify(note, null, 2)}` }],
        structuredContent: { ...note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new sales note about a customer account, such as a call summary or a follow-up to do. " +
        "Returns the new note with its id. Each call creates a separate note, so call it once per note.",
      inputSchema: z.object({
        account,
        text: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe('What to record, up to 2,000 characters, for example "Called Ali, wants a price list on Friday."'),
      }),
      outputSchema: noteSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, text }) => {
      const note = await createNote(env.NOTES, account, text);
      return {
        content: [{ type: "text", text: `Created note ${note.id} for "${note.account}".` }],
        structuredContent: { ...note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one sales note by its id. This cannot be undone. " +
        "If you do not have the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      // destructiveHint lets the host ask the user before running this tool.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const deleted = await deleteNote(env.NOTES, id);
      if (!deleted) {
        return toolError(`No note has the id ${id}, so nothing was deleted. Call list_notes to find the right id.`);
      }
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}
