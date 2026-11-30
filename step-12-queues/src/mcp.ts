import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory (createServer),
// not a server instance: the handler calls it to build a fresh McpServer for
// every request, with that request's verified tenant in `authInfo`.
export const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });
