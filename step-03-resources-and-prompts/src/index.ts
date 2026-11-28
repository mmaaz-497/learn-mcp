import { createMcpHandler } from "agents/mcp/server";
import { setResourcesChangedNotifier } from "./notifications";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory (createServer),
// not a server instance: the handler calls it to build a fresh McpServer for
// every request, so no request data ever lives in module scope. Creating it
// once also lets its notify controls reach subscription streams opened earlier.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// When a note is created or deleted, tell subscribed clients that the list of
// note:// resources changed (see notifications.ts for what this does and does
// not reach).
setResourcesChangedNotifier(() => handler.notify.resourcesChanged());

// Object form on purpose: Wrangler treats a function default export as a
// WorkerEntrypoint class, so `export default handler` would not work.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
