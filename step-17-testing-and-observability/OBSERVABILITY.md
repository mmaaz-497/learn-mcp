# Observability: where to look when something breaks

This server has four sources of truth. Start with the question you need
answered, not with the tool.

| Question | Where | How |
| --- | --- | --- |
| Did the call even reach the server? Which tool ran, for whom, how long, and how did it end? | **Workers Logs** | Dashboard > Workers & Pages > `learn-mcp-step-17` > **Logs**. Filter `event = tool.call`, then by `tool`, `orgId`, `outcome` or `requestId` |
| Why was it slow, and which part was slow? | **Traces** | Same Worker > **Traces** (or click a log line's trace). One trace per request: `tool <name>` > `db.transaction` > `queue.send` / `workflow.create` |
| Is the server healthy overall? | **Metrics** | Same Worker > **Metrics**: requests, errors, CPU time, wall time; Queues and Workflows have their own pages |
| What did this company's users do (the record the company can trust)? | **`sales.audit_log`** in Neon | Who, which tool, when, outcome, duration, under row-level security. Kept by us, never deleted by the connector role |

## The tool-call log line

Every tool call writes exactly one JSON line (`src/observe.ts`, called from
the gate in `src/guard.ts`):

```json
{"event":"tool.call","tool":"list_orders","orgId":"…","userId":"…","requestId":"…","role":"admin","tier":"shared","outcome":"ok","durationMs":184}
```

- `outcome` is `ok`, `error` (the tool answered with a recoverable error),
  `denied` (the permission gate refused), `confirm_asked` (a destructive tool
  asked first) or `failed` (it crashed; `errorType` names the kind).
- `ok` and `confirm_asked` are logged at info level, `error` and `denied` at
  warn, `failed` at error, so a level filter finds the problems.
- **Never in a log line:** tool arguments, results, tokens, emails, connection
  strings or an error's message (a driver message can name an internal host).
  The test in `tests/observability/` checks this.

Background work logs its own lines with the same tenant envelope (`orgId`,
`userId`, `requestId`): `import.*`, `report.*`, `events.*`. Search one
`requestId` to follow a tool call into the queue consumer or Workflow it
started.

## Custom spans

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | `src/guard.ts`, around every tool | `tool`, `orgId`, `requestId` |
| `db.transaction` | `src/db.ts` `forTenant()`, every Neon transaction | `orgId` |
| `queue.send` | `src/imports.ts`, `src/events.ts` | `queue`, `messages`, `orgId` |
| `workflow.create` | `src/reports.ts` | `workflow`, `orgId`, `reportId` |

Cloudflare adds its own spans for the fetch, D1, KV and Durable Object calls.
Logs and traces are both on in `wrangler.jsonc` (`observability`), sampling
every request, which suits a bootcamp's traffic; a busy client server would
lower `head_sampling_rate`.

## Playbook: common reports

| The report | First check | Then |
| --- | --- | --- |
| "Claude says the tool failed" | Logs: `requestId` from the message ("quote reference …") | `outcome = failed` gives `errorType`; the `tool.failed` line beside it has the driver's text |
| "Nothing happens in ChatGPT" | Logs for that user: **no** `tool.call` lines at all | The call never arrived: usually an expired token (reconnect the connector), see step 16 NOTES |
| "It's slow" | Traces for that tool | A long `db.transaction` is Neon (cold start or a slow query); a long gap before it is the Worker |
| "The import never finished" | Logs: `import.*` with the `importId` | An `import.dlq.*` line means retries ran out and the dead-letter consumer marked that batch failed; `import.error` lines before it say why |
| "The model picked the wrong tool" | Not a bug in the code | Run `npm run evals` (or the one case: `npm run evals -- <id>`) and adjust the tool description |

## A quick check after a deploy

`npm run smoke` calls four read-only tools on the deployed server as the eval
user, for free. Each call then appears in Workers Logs as a `tool.call` line,
and as a trace starting with `tool <name>`.

## Checks before a release

1. `npm test` locally (needs the owner string for the database project).
2. CI green on the push: `.github/workflows/step-17-tests.yml` runs the
   Workers-runtime suites, cross-tenant included, on every push.
3. `npm run evals` against the deployed server, then the manual pass in
   `evals/results.md`.
