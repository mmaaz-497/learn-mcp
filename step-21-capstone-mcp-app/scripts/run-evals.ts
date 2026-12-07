/**
 * Step 17: the tool-selection eval, run automatically through the OpenAI API.
 *
 *   npm run evals                 all 25 cases in evals/tool-selection.json
 *   npm run evals -- orders-01    only the cases whose id starts with this
 *
 * WHAT IT CHECKS. Tests prove the code does the right thing. This proves the
 * MODEL still picks the right tool from our descriptions. Each case is sent to
 * an OpenAI model through the Responses API with the deployed server attached
 * as a remote MCP tool (the same way ChatGPT attaches it), and the FIRST tool
 * the model calls is compared with the expected one (plus its key arguments and the
 * widget that tool shows). Reword a description, and this is what notices.
 *
 * WHO IT RUNS AS. A dedicated eval user ("Stockroom Evals"), whose own
 * company is the "Eval Co". The connector really runs the tools, so the orders,
 * drafts and invitations the prompts ask for land in that company and nowhere
 * else. Destructive tools ask for confirmation first (step 16), so they never
 * complete here. The user is created on the first run, with a random password
 * written to .dev.vars (never printed); seed its company once with the line
 * this script prints.
 *
 * WHAT IT NEEDS in .dev.vars: OPENAI_API_KEY. Optional: EVAL_SERVER_URL
 * (defaults to this step's deployed Worker) and EVAL_MODEL.
 *
 * COST. Every case is a real request with the server's whole tool list, so a
 * full run costs a little, depending on EVAL_MODEL. Run it on a
 * release, not on every save.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fromDevVars, projectRoot, requireDevVar } from "./db-url.ts";
import { MCP_URL, getEvalToken, widgetsByTool } from "./eval-client.ts";

// Any OpenAI model that supports remote MCP tools in the Responses API.
// Override with EVAL_MODEL in .dev.vars.
const MODEL = fromDevVars("EVAL_MODEL") ?? "gpt-5-mini";
const OPENAI_URL = "https://api.openai.com/v1/responses";
const CONCURRENCY = 3;

interface EvalCase {
  id: string;
  persona: "manager" | "staff";
  prompt: string;
  expected: string;
  alsoAccepted?: string[];
  args?: Record<string, string | number>;
  widget: string | null;
}

interface CaseResult {
  id: string;
  persona: string;
  expected: string;
  called: string | null;
  toolOk: boolean;
  argsOk: boolean;
  widgetOk: boolean;
  pass: boolean;
  note: string;
}

// ---------------------------------------------------------------------------
// 3. One case through the OpenAI Responses API, with our server as a remote MCP tool
// ---------------------------------------------------------------------------

const INSTRUCTIONS =
  "You are the inventory assistant inside Stockroom Inventory, connected to the user's company through its tools. " +
  "Use the tools to answer. Today's date is " + new Date().toISOString().slice(0, 10) + ".";

function argsMatch(expected: Record<string, string | number> | undefined, actual: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(expected ?? {})) {
    const got = actual[key];
    if (typeof want === "number" ? got !== want : !String(got ?? "").toLowerCase().includes(want.toLowerCase())) return false;
  }
  return true;
}

/** The parts of a Responses API answer this script reads. */
interface OpenAIResponse {
  output?: { type: string; name?: string; arguments?: string; error?: unknown }[];
  error?: { message?: string; code?: string } | null;
}

async function runCase(apiKey: string, c: EvalCase, token: string, widgets: Map<string, string | null>): Promise<CaseResult> {
  const result: CaseResult = { id: c.id, persona: c.persona, expected: c.expected, called: null, toolOk: false, argsOk: false, widgetOk: false, pass: false, note: "" };
  try {
    const http = await fetch(OPENAI_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        instructions: INSTRUCTIONS,
        input: c.prompt,
        // OpenAI's servers call our /mcp directly, with the eval user's token.
        // require_approval "never": no human is here to click Approve; the
        // server's own confirmations (step 16) still stop destructive tools.
        tools: [
          {
            type: "mcp",
            server_label: "stockroom",
            server_url: MCP_URL,
            headers: { Authorization: `Bearer ${token}` },
            require_approval: "never",
          },
        ],
        store: false,
      }),
    });
    const response = (await http.json().catch(() => ({}))) as OpenAIResponse;
    if (!http.ok) {
      result.note = `API ${http.status} ${response.error?.code ?? response.error?.message?.slice(0, 80) ?? ""}`;
    } else {
      // The output lists, in order: the tool listing, each mcp_call, then the message.
      const first = (response.output ?? []).find((item) => item.type === "mcp_call");
      if (first?.name) {
        result.called = first.name;
        const input = JSON.parse(first.arguments || "{}") as Record<string, unknown>;
        result.toolOk = first.name === c.expected || (c.alsoAccepted ?? []).includes(first.name);
        // Arguments and widget are judged only when the expected tool itself was chosen.
        const exact = first.name === c.expected;
        result.argsOk = !exact || argsMatch(c.args, input);
        result.widgetOk = !exact || (widgets.get(first.name) ?? null) === c.widget;
        if (!result.argsOk) result.note = `args ${JSON.stringify(input).slice(0, 120)}`;
        if (!result.widgetOk) result.note = `widget ${widgets.get(first.name) ?? "none"}`;
      } else {
        result.note = "no tool call";
      }
    }
  } catch (error) {
    result.note = `error ${error instanceof Error ? error.name : "?"}`;
  }
  result.pass = result.toolOk && result.argsOk && result.widgetOk;
  return result;
}

// ---------------------------------------------------------------------------
// 4. Run, then write the results
// ---------------------------------------------------------------------------

const filter = process.argv[2];
const { cases } = JSON.parse(readFileSync(join(projectRoot, "evals", "tool-selection.json"), "utf8")) as { cases: EvalCase[] };
const selected = filter ? cases.filter((c) => c.id.startsWith(filter)) : cases;

const { token, orgId } = await getEvalToken();
console.log(`Signed in as the eval user. Company: ${orgId}`);
console.log(`(Seed it once, if you have not: npm run seed:company -- ${orgId} --prod, or --staging for staging)`);
const widgets = await widgetsByTool(token);
console.log(`The server lists ${widgets.size} tools.`);

// Asked for only now, so a first run without a key still creates the eval
// user and prints its company id for seeding.
const apiKey = requireDevVar("OPENAI_API_KEY", "Create a key at platform.openai.com and paste it into .dev.vars.");
console.log(`Running ${selected.length} cases on ${MODEL}...`);

const results: CaseResult[] = [];
for (let i = 0; i < selected.length; i += CONCURRENCY) {
  const batch = await Promise.all(selected.slice(i, i + CONCURRENCY).map((c) => runCase(apiKey, c, token, widgets)));
  for (const r of batch) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id.padEnd(13)} expected ${r.expected.padEnd(24)} called ${r.called ?? "-"}  ${r.note}`);
  results.push(...batch);
}

const passed = results.filter((r) => r.pass).length;
const stamp = new Date().toISOString();
console.log(`\n${passed} / ${results.length} passed.`);

const dir = join(projectRoot, "evals", "results");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `openai-${stamp.slice(0, 19).replaceAll(":", "-")}.json`), JSON.stringify({ model: MODEL, server: MCP_URL, at: stamp, passed, total: results.length, results }, null, 2));

// The automated table goes between two markers in evals/results.md, so the
// manual pass written below them is kept.
const table = [
  "<!-- auto:start -->",
  `**Automated run:** ${stamp.slice(0, 16).replace("T", " ")} UTC, ${MODEL} (OpenAI Responses API, remote MCP tool), **${passed} / ${results.length} passed**.`,
  "",
  "| Case | Persona | Expected | Called | Result | Note |",
  "| --- | --- | --- | --- | --- | --- |",
  ...results.map((r) => `| ${r.id} | ${r.persona} | ${r.expected} | ${r.called ?? "-"} | ${r.pass ? "✅" : "❌"} | ${r.note.replaceAll("|", "\\|")} |`),
  "<!-- auto:end -->",
].join("\n");
const resultsPath = join(projectRoot, "evals", "results.md");
const current = existsSync(resultsPath) ? readFileSync(resultsPath, "utf8") : "# Eval results\n\n<!-- auto:start -->\n<!-- auto:end -->\n";
writeFileSync(resultsPath, current.replace(/<!-- auto:start -->[\s\S]*<!-- auto:end -->/, table));
console.log("Wrote evals/results.md and evals/results/.");
// Step 18: the release gate. CI blocks the production approval when the pass
// rate falls below EVAL_MIN_PASS_RATE (0.9 by default: 27 of 30). Not 1.0,
// because a model sometimes picks a reasonable second-best tool on one case,
// and a gate that fails on noise gets switched off.
const minRate = Number(fromDevVars("EVAL_MIN_PASS_RATE") ?? "0.9");
const rate = results.length ? passed / results.length : 0;
console.log(`Pass rate ${(rate * 100).toFixed(0)}%, gate ${(minRate * 100).toFixed(0)}%: ${rate >= minRate ? "PASS" : "BLOCK the release"}.`);
process.exitCode = rate >= minRate ? 0 : 1;
