import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Builds one stateless tools/call request. Under the 2026-07-28 spec there is
// no initialize handshake: each request carries its protocol version and the
// client's capabilities in _meta (and the routing headers).
function greetRequest(id: number, name: string): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

interface GreetResponse {
  id: number;
  result: { structuredContent: { name: string; greeting: string } };
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    // Fire all 20 at once, so the handler serves them at the same time.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(greetRequest(i + 1, name))),
    );

    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);
      const body = (await response.json()) as GreetResponse;
      const name = names[i];

      // Each reply must belong to its own request: same id, same name.
      expect(body.id).toBe(i + 1);
      expect(body.result.structuredContent.name).toBe(name);
      expect(body.result.structuredContent.greeting).toContain(`Hello, ${name}!`);
    }
  });

  it("returns 404 for paths other than /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://example.com/"));
    expect(response.status).toBe(404);
  });
});
