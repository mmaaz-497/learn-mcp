/**
 * Step 17: a free smoke test of the DEPLOYED server, with no model involved.
 *
 *   npm run smoke
 *
 * Signs in as the eval user (scripts/eval-client.ts), then calls a few
 * read-only tools over MCP, exactly as a client would. Use it after a deploy
 * to check the server answers end to end, and to produce tool calls you can
 * then find in Workers Logs (event = tool.call) and Traces. Each call prints
 * the time it took as seen from here, and whether the tool succeeded.
 *
 * It costs nothing: no Claude or OpenAI API is called. It does not check that
 * a MODEL picks the right tool; that is what `npm run evals` is for.
 */
import { getEvalToken, mcpRequest } from "./eval-client.ts";

/** Read-only tools only, so a smoke run never changes the company's data. */
const CALLS: { name: string; args: Record<string, unknown> }[] = [
  { name: "list_orders", args: { limit: 3 } },
  { name: "get_sales_summary", args: { by: "month", limit: 3 } },
  { name: "list_customers", args: { limit: 3 } },
  { name: "get_company_settings", args: {} },
  // Step 19: the dashboard, with every Neon panel.
  { name: "show_sales_dashboard", args: { title: "Smoke", period: "last_12_months", panels: ["kpis", "trend", "top_products", "recent_orders"] } },
  // Step 20: the plan and usage (costs no units).
  { name: "get_my_plan", args: {} },
];

const { token, orgId } = await getEvalToken();
console.log(`Signed in as the eval user. Company: ${orgId}`);

let failed = 0;
for (const call of CALLS) {
  const started = Date.now();
  try {
    const { result, error } = await mcpRequest(token, "tools/call", { name: call.name, arguments: call.args }, call.name);
    const isError = Boolean(error) || (result as { isError?: boolean } | undefined)?.isError === true;
    if (isError) failed++;
    console.log(`${isError ? "FAIL" : "ok  "}  ${call.name.padEnd(22)} ${String(Date.now() - started).padStart(5)} ms`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${call.name.padEnd(22)} ${e instanceof Error ? e.message.slice(0, 120) : "error"}`);
  }
}
console.log(failed === 0 ? "\nAll calls answered. Find them in Workers Logs: event = tool.call" : `\n${failed} call(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
