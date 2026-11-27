# Step 01 notes: Hello World MCP server

**Live `/mcp` URL:** https://learn-mcp-step-01.maaz-mcp.workers.dev/mcp

## What this server is

A minimal remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp`, with no auth yet. It has two read-only tools:

- `greet` — takes a required `name` (1–100 characters) and returns a friendly greeting, as text plus `structuredContent`.
- `get_time` — takes an optional IANA `timezone` (default `UTC`) and returns the current time there. An unknown timezone returns a clear `isError: true` message instead of crashing, so the model can retry.

## How it is built

- `src/index.ts` creates the handler **once**, at module level: `createMcpHandler(createServer, { route: "/mcp" })` from `agents/mcp/server`. It passes the factory, not a server. The deprecated `McpAgent` class is not used.
- `src/server.ts` is the factory. The handler calls it on **every request**, and it builds a fresh `McpServer` (MCP SDK v2, `@modelcontextprotocol/server`) and registers both tools. Nothing about a request is kept in module scope.
- The default export is the object form `{ fetch }`, because Wrangler treats a function default export as a `WorkerEntrypoint` class.

Pinned versions: `agents` 0.34.1, `@modelcontextprotocol/server` 2.4.0 (the exact version `agents` 0.34.1 requires), `zod` 4.6.7, `wrangler` 4.169.0, `typescript` 7.0.2 (type-check only, `noEmit`), `vitest` 4.1.12 with `@cloudflare/vitest-plugin` 1.10.0 (the renamed `@cloudflare/vitest-pool-workers`, which is deprecated). `compatibility_date` is 2026-11-27, with no `nodejs_compat` flag.

## Run it locally

```powershell
npm install
npm run typecheck   # wrangler types && tsc
npm run dev         # http://localhost:8787/mcp
```

## Test it

### MCP Inspector

With `npm run dev` running, start the Inspector in a second terminal:

```powershell
npm run inspector
```

In the Inspector: **Add Servers → Add manually**, transport `streamable-http`, URL `http://localhost:8787/mcp`, then switch the server on and open **Tools**.

Results (2026-11-27, Inspector 2.17.0):

| Call | Result |
| --- | --- |
| `tools/list` | OK — 2 tools: `greet`, `get_time`, both marked read-only |
| `greet` with `name: "Maaz"` | OK — "Hello, Maaz! Welcome to Stockroom's first MCP server." |
| `get_time` with `timezone: "Asia/Karachi"` | OK — "Friday, 27 November 2026 at 23:56:54 GMT+5", plus `timezone`, `localTime` and `iso` in structured output |

Inspector 2.17.0 still connects with protocol `2025-11-25` (marked **LEGACY**: `initialize`, then `tools/list`). The handler's default `legacy: "stateless"` lane answers these older clients too, without keeping a session.

Inspector 2.17.0 asks for Node `>=26.12.1`; it ran on Node 26.2.0 with only an install warning.

### Raw 2026-07-28 requests (curl)

The same calls also work as plain stateless requests, with no handshake: each request carries `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method` (and `Mcp-Name` for `tools/call`) headers, and the protocol version and client capabilities in `params._meta`. Every result came back with `resultType: "complete"` and the server's identity in `_meta`. A bad timezone (`Mars/Olympus`) returned `isError: true` with a helpful message, and `/` returned 404.

### Automated test

```powershell
npm test
```

`test/stateless.test.ts` runs inside the Workers runtime and sends **20 concurrent** `tools/call` requests to `greet`, each with a different name, then checks that every response has its own `id` and name. It also checks that paths other than `/mcp` return 404. Result: 2 tests passed.

### What would break with one shared McpServer

If the `McpServer` were created once at module level and reused, every request in the same Worker isolate would share one object. In the MCP SDK one server instance is tied to one transport connection, so a second concurrent request would either be refused ("already connected") or its reply could be written to the wrong request's stream: one user could see another user's answer. Any data a tool stored on the server object would also leak between users and survive between requests, which the stateless design forbids. Building a fresh server per request gives each request its own server, so 20 concurrent calls never mix.

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

The MCP URL for clients is `https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp`.

Deployed on 2026-11-28 to the `maaz-mcp` workers.dev subdomain (version `9fddd9fe-db2a-4c7b-8ede-bc39ff079297`). The account had no workers.dev subdomain yet, so the first `wrangler deploy` failed until one was registered in the dashboard (Workers & Pages → Overview → Subdomain). Right after registering, HTTPS failed for about a minute (TLS handshake error) while the certificate was issued.

Live check with curl: `tools/list` returned `greet` and `get_time`; `greet` with `Maaz` returned the greeting; `get_time` with `Asia/Karachi` returned the local time.

## Connected clients

Both clients use the live URL above, added as a custom connector named **Stockroom Step 01** with no authentication.

| Client | Prompt | Result | Screenshot |
| --- | --- | --- | --- |
| Claude (claude.ai) | "Use the Stockroom Step 01 connector's greet tool to greet Maaz." | Called **Stockroom Step 01: Greet someone** with `Maaz`; replied "Hello, Maaz! Welcome to Stockroom's first MCP server." | `claude.png` |
| ChatGPT (custom MCP server, added as a plugin) | "@Stockroom Step 01 Use the greet tool to greet Maaz." | Called `greet` and replied "Hello, Maaz!" with the welcome message | `chatgpt.png` |

Opening the URL in a browser shows "Not Found" on `/` and `405 Method not allowed` on `/mcp`. That is expected: only `/mcp` is served, and MCP clients send POST requests, while a browser sends GET.

## Secrets

This step has none. `.dev.vars.example` is committed as a placeholder; `.dev.vars` is git-ignored.
