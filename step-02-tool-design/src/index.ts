import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory (createServer),
// not a server instance: the handler calls it to build a fresh McpServer for
// every request, so no request data ever lives in module scope.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Object form on purpose: Wrangler treats a function default export as a
// WorkerEntrypoint class, so `export default handler` would not work.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
