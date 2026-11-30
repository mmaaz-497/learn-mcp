/**
 * The one hook every widget uses to talk to the host.
 *
 * It uses ONLY the standard MCP Apps API from @modelcontextprotocol/ext-apps:
 * no window.openai, nothing Claude-only. That is what lets the same widget run
 * in Claude and in ChatGPT.
 *
 * What happens, in order:
 * 1. useApp() creates an App and connects it to the host over postMessage.
 * 2. The host sends the tool's ARGUMENTS (ontoolinput): what the model asked
 *    for, such as a date range. The orders table keeps them to ask for page 2.
 * 3. The host sends the tool's RESULT (ontoolresult). We read
 *    structuredContent, the typed data, rather than parsing the text, which is
 *    written for the model and may change wording at any time.
 * 4. useHostStyleVariables() copies the host's colours, fonts and light or dark
 *    theme into CSS variables, so the widget looks like part of the chat.
 */
import { useState } from "react";
import { useApp, useHostStyleVariables, type App } from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/client";

export interface ToolResultState<T> {
  app: App | null;
  /** The tool's arguments, as the model sent them. */
  input: Record<string, unknown> | null;
  /** The tool's structuredContent, once it arrives. */
  data: T | null;
  /** A recoverable error the tool returned (isError), or a connection failure. */
  error: string | null;
}

/** The text a tool put in its content, for showing an error to the user. */
export function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
}

export function useToolResult<T>(name: string): ToolResultState<T> {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);

  const { app, error } = useApp({
    appInfo: { name, version: "0.10.0" },
    capabilities: {},
    // The widget grows and shrinks with its content instead of scrolling
    // inside a fixed-height box.
    autoResize: true,
    // Handlers are set here, BEFORE the app connects, so the first result
    // cannot arrive while nobody is listening.
    onAppCreated: (created) => {
      created.ontoolinput = ({ arguments: args }) => setInput(args ?? {});
      created.ontoolresult = (result) => {
        if (result.isError) {
          setToolError(textOf(result) || "The tool returned an error.");
          setData(null);
          return;
        }
        setToolError(null);
        setData((result.structuredContent as T | undefined) ?? null);
      };
    },
  });

  useHostStyleVariables(app, app?.getHostContext());

  return { app, input, data, error: toolError ?? error?.message ?? null };
}
