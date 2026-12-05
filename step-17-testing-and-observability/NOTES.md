# Step 17 notes: testing, evals and observability

**Live `/mcp` URL:** https://learn-mcp-step-17.maaz-mcp.workers.dev/mcp

Where to look when something breaks is in [OBSERVABILITY.md](OBSERVABILITY.md).
Eval prompts and results are in [evals/](evals/).

## What changed from step 16

| Area | Step 16 | Step 17 |
| --- | --- | --- |
| Logs | a few ad-hoc JSON lines (imports, reports, events) | **one `tool.call` JSON line per tool call** (`src/observe.ts`, written from the gate in `src/guard.ts`): tool, orgId, userId, requestId, role, tier, outcome, durationMs, and `errorType` on a crash. Never arguments, results, tokens, emails or error messages |
| Traces | off | Workers Logs and traces on (`wrangler.jsonc`, every request sampled), plus custom spans: `tool <name>`, `db.transaction` (every Neon transaction), `queue.send`, `workflow.create` |
| Evals | step 08's retrieval question set only | **30 tool-selection cases** (`evals/tool-selection.json`, manager and staff), run automatically by `npm run evals` through the OpenAI Responses API (our server attached as a remote MCP tool), plus a manual pass table in `evals/results.md` |
| CI | step 08's retrieval job only | `.github/workflows/step-17-tests.yml`: type-check and every Workers-runtime suite (MCP tools, **cross-tenant**, security, observability) on **every push** |
| Tests | 64 | 66 (2 new in `tests/observability/`) |
| New packages | — | **none** (the eval script calls the OpenAI API with plain `fetch`) |
| Neon migrations | 0014 | none |

## How the eval works

`npm run evals` signs in to the deployed server through its own OAuth flow,
exactly as Claude does (register a client, authorize with PKCE, sign in,
consent, exchange the code), as a dedicated **eval user** whose own company
is the eval company. It then sends each prompt to an OpenAI model
(`gpt-5-mini` unless `EVAL_MODEL` says otherwise) through the Responses API,
with the server attached as a remote MCP tool, the way ChatGPT attaches it,
and checks the **first** tool the model calls, its key arguments, and the
widget that tool shows.

**Why OpenAI and not the Claude API.** The step's prompt suggests the Claude
API's MCP connector. I used an OpenAI key instead, which I already have. The
check is the same (does the model pick the right tool from our descriptions);
only the model running it differs. Claude's own behaviour is covered by the
manual pass in claude.ai and Claude Desktop.

The connector really runs the tools, so anything a prompt creates lands in the
eval company only. Destructive tools ask for confirmation (step 16), so they
never complete during an eval.

## The automated eval has not run yet

The OpenAI account has no credit left: the first key came back
`401 expired_secret_key`, and there is no credit for a new one. The script,
the 30 cases and the sign-in are ready and tested up to the API call (it signs
in, lists the 29 tools, and reaches OpenAI). It runs as soon as there is a key
with credit: `npm run evals`. Until then `evals/results.md` has only the
manual pass. This is a known gap against the checklist item "results from the
automated run".

## Smoke test and production logs (free, no model)

`npm run smoke` signs in as the eval user and calls four read-only tools on
the deployed server over MCP. With `wrangler tail` running beside it, each
call produced exactly one `tool.call` line in production, for example:

```json
{"event":"tool.call","tool":"list_orders","orgId":"09YH9no4…","userId":"4HoyXrlL…","requestId":"a64bd7e6da11995a","role":"admin","tier":"shared","outcome":"ok","durationMs":2267}
```

| Tool | Seen from here | `durationMs` in the log |
| --- | --- | --- |
| list_orders | 2837 ms | 2267 |
| get_sales_summary | 1760 ms | 1560 |
| list_customers | 1715 ms | 1533 |
| get_company_settings | 2036 ms | 1832 |

No arguments, results, emails or tokens appear in the lines.

## Traces in the dashboard

A second smoke run (2026-12-05, 17:11 to 17:12) seen in the Cloudflare
dashboard's trace view. Each tool call shows **our custom spans** next to the
ones Cloudflare adds by itself, in the order they ran:

| Span | Whose | Where it comes from |
| --- | --- | --- |
| `POST 201` / `POST 200`, `d1_all`, `d1_batch`, `d1_first` | Cloudflare | the OAuth sign-in and the token check, reading Better Auth's tables in D1 |
| `ratelimit_run` | Cloudflare | the step 16 per-user rate limit |
| **`tool list_orders`**, **`tool list_customers`**, **`tool get_sales_summary`**, **`tool get_company_settings`** | ours | `inSpan()` around every tool in `src/guard.ts` |
| **`db.transaction`** | ours | `forTenant()` in `src/db.ts`, one per Neon transaction |
| `hyperdrive_connect` | Cloudflare | the pooled connection to Neon |
| `kv_get`, `kv_put` | Cloudflare | the company settings cache |

Every span ended `OK`. The sign-in (`trace-4-sign-in.png`) shows about twenty
`d1_all` spans across the register, authorize and token requests, which is
Better Auth reading its tables; worth watching if sign-in ever feels slow.

| File | What it shows |
| --- | --- |
| `trace-3-list-orders.png` | the token exchange, then `list_orders`: `d1_first`, `ratelimit_run`, `tool list_orders`, `db.transaction`, `hyperdrive_connect` |
| `trace-2-list-customers-sales-summary.png` | `get_sales_summary` and `list_customers`, each with its own `db.transaction` |
| `trace-1-get-company-settings.png` | `get_company_settings`: `kv_get`, then `db.transaction` and `kv_put` (cache miss, then filled) |
| `trace-4-sign-in.png` | client registration and sign-in, all in D1 |

These calls came from `npm run smoke`, not from Claude or ChatGPT; the
checklist's trace from a client still needs one call made in Claude or
ChatGPT (see below).

## In the clients

Both clients connected to the step 17 server with new accounts (step 17 has
its own D1, so step 16's accounts do not exist here), each in its own company.

| Client | Prompt | Server saw (`sales.audit_log`) | Result |
| --- | --- | --- | --- |
| Claude | "Show me the last 5 orders" | `list_orders` ok, 1427 ms | ✅ orders table widget, ORD-0244 to ORD-0240 |
| ChatGPT | "Show me the last 5 orders" | `list_orders` ok, 302 ms | ✅ the same widget and rows |

## Screenshots

| File | What it shows |
| --- | --- |
| `ci.png` | GitHub Actions, `step-17-tests.yml` on push of `a467c10`: 11 test files, 44 tests passed in 1 m 25 s |
| `claude.png` | Claude calling `list_orders` on Stockroom step 17, with the orders table widget |
| `chatgpt.png` | ChatGPT calling the same tool, with the same widget |
| `trace-*.png` | the custom spans in the dashboard's trace view (see "Traces in the dashboard") |

## Resources

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-17`, version `815c95a1-755a-4401-becf-2ddfac36fe90` |
| Neon | branch `step-17` (ep-autumn-firefly, copied from `step-16`) for production, the shared `dev` branch for tests |
| Hyperdrive | `learn-mcp-step-17` (shared) and `learn-mcp-step-17-enterprise`, both checked by host, database, user and caching off |
| D1 | `learn-mcp-step-17-auth` |
| KV | `learn-mcp-step-17-settings` |
| Queues | `order-imports-step-17`, `events-step-17`, each with its dead-letter queue |
| Secrets | `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`, both new random values |
| Freed to stay on the Free plan | step 12's Hyperdrive pair and step 09's D1 (step 12 and step 09 are no longer live) |
| Eval company | `09YH9no4QUscnusFlP2BxHAhnhKwjoe4`, seeded from the demo company on the production branch |
| Client companies | `f6vDiktx4aaEqnYJVXrihZPsrijfWwq4` (mmaazy2547) and `XRzyw1WzRMp6JPj5QqKv7yj4bPrTEqhr` (mmaazjatt497), both shared tier, signed up from the clients on 2026-12-05 and seeded (244 orders each) |

The enterprise database arrived holding step 16's company (779 rows). It was
removed with `npm run offboard:company` (dry run, then `--yes`); none are left.

## Findings

**The test runner needed a Cloudflare login, so CI would have failed before
the first test.** The AI binding made the Vitest plugin open a remote proxy
session to Cloudflare, which asks for `CLOUDFLARE_API_TOKEN` when nobody is
logged in. The tests never call the model (`EMBEDDINGS=test`), so
`remoteBindings: false` in `vitest.config.ts` turns it off. Checked by running
the tests with an empty Wrangler config folder.

**A command-line OAuth client must register as "native".** Better Auth refused
`http://localhost` and `http://127.0.0.1` redirects for the default "web"
client type. RFC 8252 allows a plain-http loopback redirect only for native
apps, so the eval script registers with `application_type: "native"`.

**Better Auth answers with JSON, not a redirect, to a non-browser client.**
The authorize endpoint returned `{ "redirect": true, "url": "/login?..." }`
with status 200 to Node's `fetch`, and a 302 to curl. The script accepts both.

## Tests

| Test | What it proves |
| --- | --- |
| log line | a crashed tool's log line has exactly the ten expected fields, and a driver message carrying a password and an internal host does not reach it |
| eval set | 30 cases with unique ids, every expected and accepted tool is a real tool, every widget is a real `ui://` page, and both personas are covered |

Results:

- The two new tests pass, with and without a Cloudflare login.
- `npm run test:ci` (what CI runs: every Workers-runtime suite) passed in **one
  clean run: 11 files, 44 tests**, in about 5 minutes on this network. Step 16
  never had a clean full run.
- **CI on GitHub (commit `a467c10`): green, 11 files and 44 tests in
  1 m 25 s**, the cross-tenant suite included. GitHub's runners reach Neon much
  faster than this network, so the flakiness seen locally in step 16 did not
  appear.
- The Node `database` project (planted bugs, RLS matrix) is not in CI, because
  it needs the owner role; it is unchanged from step 16.

## Still to do before submitting

- [ ] When there is API credit: run `npm run evals` and read
      `evals/results.md` (rewrite any description that fails)
- [ ] Manual pass in claude.ai, Claude Desktop and ChatGPT: fill the table in
      `evals/results.md`, checking Workers Logs for the `tool.call` line
- [x] Traces in the dashboard (smoke run): custom spans confirmed, four
      screenshots saved
- [ ] One trace from a call made in Claude or ChatGPT, and the Metrics tab
- [x] Add the two `NEON_CI_*` repository secrets
- [x] Push, and screenshot the green CI run (`ci.png`)
- [x] Save `claude.png` and `chatgpt.png` in this folder
- [ ] Review, commit and push in GitHub Desktop, tag `step-17-done`, and update
      the submission form with this step and its live URL
- [ ] Step 16's two pending client checks (`CLEAR`, and `remove_member` with a
      real email from the other company)
