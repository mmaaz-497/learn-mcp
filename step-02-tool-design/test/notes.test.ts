import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface RpcResponse {
  id: number;
  result: ToolResult;
}

let nextId = 1;

// Sends one stateless tools/call request. Under the 2026-07-28 spec there is no
// initialize handshake: each request carries its protocol version and the
// client's capabilities in _meta (and the routing headers).
async function callTool(name: string, args: Record<string, unknown>): Promise<RpcResponse> {
  const id = nextId++;
  const response = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as RpcResponse;
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
    });
    expect(created.result.isError).toBeFalsy();
    const id = created.result.structuredContent?.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    // A different request (in production, possibly a different copy of the
    // Worker) can read it, because the note lives in KV, not in memory.
    const read = await callTool("get_note", { id });
    expect(read.result.structuredContent).toMatchObject({
      id,
      account: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
    });

    await callTool("create_note", { account: "Lahore Traders", text: "Asked for a demo next week." });

    const filtered = await callTool("list_notes", { account: "karachi foods" });
    const notes = filtered.result.structuredContent?.notes as { id: string; account: string }[];
    expect(notes.map((n) => n.id)).toContain(id);
    expect(notes.every((n) => n.account === "Karachi Foods")).toBe(true);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent).toEqual({ id, deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.result.isError).toBe(true);
    expect(gone.result.content[0]?.text).toContain("list_notes");
  });

  it("paginates list_notes with nextOffset", async () => {
    for (let i = 1; i <= 3; i++) {
      await callTool("create_note", { account: "Page Test", text: `Note ${i}` });
    }
    const first = await callTool("list_notes", { account: "Page Test", limit: 2 });
    expect(first.result.structuredContent).toMatchObject({ total: 3, nextOffset: 2 });

    const second = await callTool("list_notes", { account: "Page Test", limit: 2, offset: 2 });
    expect(second.result.structuredContent).toMatchObject({ total: 3, nextOffset: null });
    expect((second.result.structuredContent?.notes as unknown[]).length).toBe(1);
  });

  it("returns a recoverable error when deleting a missing note", async () => {
    const result = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0]?.text).toContain("nothing was deleted");
  });

  it("rejects invalid input instead of saving it", async () => {
    const result = await callTool("create_note", { account: "", text: "x" });
    expect(result.result.isError).toBe(true);
  });
});

describe("stateless server", () => {
  it("answers 20 concurrent create_note calls, each with its own account", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);

    // Fire all 20 at once, so the handler serves them at the same time.
    const responses = await Promise.all(
      accounts.map((account) => callTool("create_note", { account, text: `Note for ${account}` })),
    );

    for (const [i, response] of responses.entries()) {
      expect(response.result.structuredContent?.account).toBe(accounts[i]);
    }
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://example.com/"));
    expect(response.status).toBe(404);
  });
});
