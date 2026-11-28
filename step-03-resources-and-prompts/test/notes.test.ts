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

// Sends any stateless JSON-RPC request (resources/list, prompts/get, ...).
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string) {
  const id = nextId++;
  const response = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  // `any` because this one helper reads many different result shapes (lists,
  // resource contents, prompt messages); each test checks the fields it needs.
  return (await response.json()) as { result?: any; error?: { code: number; message: string } };
}

describe("note resources", () => {
  it("lists each note as a note:// resource and reads its text", async () => {
    const created = await callTool("create_note", { account: "Multan Mills", text: "Wants 20 cartons in December." });
    const id = created.result.structuredContent?.id as string;
    const uri = `note://${id}`;

    const listed = await rpc("resources/list");
    const resources = listed.result.resources as { uri: string; name: string; mimeType: string }[];
    const resource = resources.find((r) => r.uri === uri);
    expect(resource?.name).toBe("Multan Mills: Wants 20 cartons in December.");
    expect(resource?.mimeType).toBe("text/plain");

    const templates = await rpc("resources/templates/list");
    expect(templates.result.resourceTemplates[0].uriTemplate).toBe("note://{id}");

    const read = await rpc("resources/read", { uri }, uri);
    expect(read.result.contents[0].text).toContain("Account: Multan Mills");
    expect(read.result.contents[0].text).toContain("Wants 20 cartons in December.");
  });

  it("returns resource-not-found for a note that does not exist", async () => {
    const uri = `note://${crypto.randomUUID()}`;
    const read = await rpc("resources/read", { uri }, uri);
    // Under the 2026-07-28 spec, a missing resource is Invalid Params (-32602)
    // with the requested URI in error.data (older servers sent -32002).
    expect(read.error?.code).toBe(-32602);
    expect((read.error as { data?: { uri?: string } }).data?.uri).toBe(uri);
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional account argument", async () => {
    const listed = await rpc("prompts/list");
    const prompt = listed.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "account", required: false })]);
  });

  it("builds a message that points the model at the notes tools", async () => {
    const forAccount = await rpc("prompts/get", { name: "summarize_notes", arguments: { account: "Karachi Foods" } }, "summarize_notes");
    const text = forAccount.result.messages[0].content.text as string;
    expect(text).toContain('list_notes with account "Karachi Foods"');
    expect(text).toContain("note://");

    const forAll = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    expect(forAll.result.messages[0].content.text).toContain("all customer accounts");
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
