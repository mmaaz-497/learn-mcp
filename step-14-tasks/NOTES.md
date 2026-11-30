# Step 14 notes: sales reports as MCP Tasks

**Live `/mcp` URL:** https://learn-mcp-step-14.maaz-mcp.workers.dev/mcp

## What changed from step 13

Stockroom wants its long jobs to show up as standard MCP tasks, so a host can
track them without knowing our own status tools. The work itself still runs on
step 13's `SalesReportWorkflow`; step 14 gives it the MCP Tasks face
(`io.modelcontextprotocol/tasks`).

| Area | Step 13 | Step 14 |
| --- | --- | --- |
| New tool | — | `generate_sales_report` (a range of 1 to 24 months), task-based (`src/tasks.ts`) |
| New protocol methods | — | `tasks/get`, `tasks/update`, `tasks/cancel` |
| Workflow | read, total, save, wait for approval, publish | **count orders** first, and a range over 12 months **waits for the starter's confirmation** before it reads anything |
| Report statuses | 6 | 8: adds `awaiting_confirmation` and `cancelled` |
| Neon migrations | 0011 | **0012**: `period_start`, `period_end`, `order_count`, `orders_read`, `cancel_reason` |
| Widgets | 3 | 4: **`TaskStatus`** (progress bar, then the totals), shown by `generate_sales_report` and `get_report_status` |
| Fallback | — | `start_sales_report`, `get_report_status` and `approve_report` work as before |
| New packages | — | **none** |
| Tests | 53 | 56 |

## How a task works here

```
tools/call generate_sales_report  ──► row in sales.reports + Workflow instance, SAME id
  (client declared Tasks)         ◄── { resultType: "task", taskId, status: "working" }

tasks/get { taskId }    ──► find the row under row-level security, map its status:
   running                ─► working          "Reading orders: 200 of 240."
   awaiting_confirmation  ─► input_required   + an elicitation form ("Build this report?")
   awaiting_approval, published,
   refused, expired       ─► completed        + the saved report as the result
   failed                 ─► failed
   cancelled              ─► cancelled        + the reason

tasks/update { taskId, inputResponses } ──► sendEvent("report-confirmation") to the instance
tasks/cancel { taskId }                 ──► row → cancelled, THEN instance.terminate()
```

**The task handle is the Workflow instance id, which is the report id.** Nothing
about a task lives in the Worker's memory. Every `tasks/get` is answered from
the row in Neon, so any copy of the stateless Worker can answer for any task,
minutes or days later.

**The task completes when the report is built.** Approving and publishing it is
a separate business decision, made later with `approve_report`. That is why a
"cancel" after the report was built does nothing: the task is already done
(ChatGPT explained exactly that, see `chatgpt-cancel.png`).

**Cancel writes the row first, then terminates.** Every Workflow write names the
status it moves from (step 13's rule). Once the row says `cancelled`, no step
that is still finishing can move it again.

### The confirmation, and who may answer it

A report over 12 months asks first. The **tool** decides that from the size of
the range, never the model:

- **With Tasks:** the run stops at `step.waitForEvent` (no CPU used) and the task
  shows `input_required` with a form. The answer arrives through `tasks/update`.
  A `confirmed` argument from the model is ignored on this path, so the model
  can never confirm on the user's behalf.
- **Without Tasks (the fallback):** nothing starts. The result says the report
  needs the user's yes, and the model calls again with `confirmed: true` after
  the user agrees. This is the plain two-call confirmation.

When the answer arrives, the Workflow checks again, from D1 and **now**:

1. the answer came from the user who started the report (`tasks/update` checks
   it against the verified token, and the Workflow checks it again);
2. that user is **still a member** of the company. A user removed while the task
   waited gets the task cancelled with "removed from this company while it
   waited for confirmation" (book lesson 20.14).

## Tenant isolation

- **Every `tasks/*` request looks the id up with `findReport`** inside the
  caller's company transaction, so row-level security decides. Another
  company's id, a member asking about a colleague's report, and an id that never
  existed all get the **same** `-32602 Failed to retrieve task: Task not found`.
  A guessed id reveals nothing.
- Only the **starter** can answer the confirmation. An admin can see the report
  and cancel it, but not answer for someone else.
- The Workflow still carries only step 07's tenant envelope (`orgId`, `userId`,
  `requestId`).

## Two things the SDK does that the docs don't say

Both were found by the step 14 tests, not by reading.

1. **The client's capabilities are moved out of `_meta`.** The SDK lifts
   `io.modelcontextprotocol/clientCapabilities` into `ctx.mcpReq.envelope`,
   under the same full key name. The first version read
   `envelope.clientCapabilities`, found nothing, and every call silently took the
   fallback path.
2. **`inputResponses` is moved out of the params.** It is a reserved request
   field in the 2026-07-28 revision, so the SDK moves it into
   `ctx.mcpReq.inputResponses` before the handler sees it. `tasks/update` reads
   both places.

## Tests

Three new tests in `tests/tenancy/tasks.test.ts`, the three the checklist asks
for. Tests 2 and 3 run a **real** Workflow instance in the local runtime,
because what they prove only exists in a real run:

1. **A task id from another company is refused** by `tasks/get`, `tasks/update`
   and `tasks/cancel`, with exactly the error a never-existing id gets. The
   owner's `tasks/get` runs first, so the test cannot pass for the wrong reason.
2. **Cancelling a task terminates its Workflow run.** The instance status is
   `terminated` and `tasks/get` says `cancelled`.
3. **Authority at run time.** The user answers "yes" and is removed from the
   company before the Workflow acts on it. The task ends `cancelled` with
   "removed from this company".

**Result on `step-14-dev`: 55 / 56**, with files run one at a time
(`npx vitest run --no-file-parallelism --testTimeout=180000 --hookTimeout=180000`).

- **Why one at a time.** The internet line to Neon (AWS US-East, Ohio) was very
  slow that day: 2 to 25 seconds per connection, against well under 1 second
  normally. The Neon status page showed nothing wrong, and TCP alone took
  0.3 to 1.4 seconds. With files in parallel, many slow connections together
  pushed tests past 60 seconds. On the normal `npm test` they failed with
  `Authentication timed out` and `CONNECT_TIMEOUT`, never with wrong data.
- **The one failure is not step 14's.** It is step 07's
  `test/node/planted-bugs.test.ts`. In three runs a different case failed each
  time ("planted bug 3" twice, "planted bug 1" once). The **identical** file
  (checked with `diff`) passed 6 / 6 from step 13 against the same dev database.
  The steps done by hand (RLS off, read as the connector) showed both companies'
  rows, and step 14 does not touch `sales.categories`. I could not find the exact
  cause, so it is recorded here as a flaky test under a slow connection, not as
  fixed.

## Deploy

Deployed version `c10ce45e-26e1-4df2-9902-b2933be701cf`.

```
https://learn-mcp-step-14.maaz-mcp.workers.dev
Producer for order-imports-step-14
Consumer for order-imports-step-14
Consumer for order-imports-step-14-dlq
workflow: learn-mcp-step-14-sales-report
```

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/.well-known/oauth-authorization-server/api/auth` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

`BETTER_AUTH_SECRET` is a new 32 random bytes, sent straight to Cloudflare and
never printed.

## Resources

| Resource | This step's own |
| --- | --- |
| Neon | `step-14` (production, `ep-old-dew`, from `step-13`). Dev: **`step-13-dev` reused** (`ep-empty-art`), see below |
| D1 (auth) | `learn-mcp-step-14-auth`, `8434abda-eae5-4963-bbed-adce3deeed5f` |
| KV | `learn-mcp-step-14-settings`, `56bbc1dd…` |
| Hyperdrive (shared) | `learn-mcp-step-14`, `ae4ed2ed…` → `neondb` on `ep-old-dew`, caching off |
| Hyperdrive (enterprise) | `learn-mcp-step-14-enterprise`, `35ea7eb3…` → `stockroom_enterprise` on `ep-old-dew`, caching off |
| Queues | `order-imports-step-14`, `order-imports-step-14-dlq` |
| Workflow | `learn-mcp-step-14-sales-report`, binding `SALES_REPORT` |

Both Hyperdrive configs were checked with `wrangler hyperdrive get` by host,
database, user (`stockroom_connector`) and caching.

### Account limits reached

- **Hyperdrive (10 on the Free plan).** Step 09's pair was deleted, so step 09's
  Worker can no longer reach its database. Full again at 10 / 10 (steps 10 to 14).
- **D1 (10 on the Free plan).** `wrangler d1 create` failed on the limit, so
  `learn-mcp-step-06-auth` was deleted (step 06 was already without a database).
  Full again at 10 / 10.
- **Neon branches.** The project hit its branch limit, and Neon refuses to delete
  a branch that has children. The dev branches form a chain
  (`step-10-dev` → … → `step-13-dev`), so no old dev branch could go.
  **`step-13-dev` was reused as step 14's dev branch.** No deployed Worker uses
  it. The cost: after migration 0012, step 13's own local tests no longer pass on
  it, because step 13's code inserts reports without `period_start`.

## Production, loaded

D1 is new for this step, so both clients signed up again. Which company belongs
to which client was read from D1's `oauthConsent` joined to `oauthClient`.

| Company | Client | Tier | Database | Loaded |
| --- | --- | --- | --- | --- |
| `rcqwCsrq…` | Claude | shared | `neondb`, row-level security | 244 orders, retailer policies (18 passages), 8 described products |
| `pZIbz4lo…` | ChatGPT | enterprise | `stockroom_enterprise` | 244 orders, distributor policies (18 passages), 8 described products |

The production branch arrived holding step 13's ChatGPT company in the
enterprise database. It was removed with
`npm run offboard:company -- nHv5SrYB… --enterprise --prod`: dry run first (769
rows), then `--yes`. The owner check afterwards: 0 rows left, no company present.
After the new seed: "the enterprise database holds `pZIbz4lo…`'s rows and
nothing else".

## Results in Claude and ChatGPT

**Neither client declared the Tasks extension on its requests,** so the server
correctly took the fallback path in both. The rest of the server works there.
The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
shows no Tasks entry for Claude or ChatGPT when read on 2026-11-30. Anthropic
announced Tasks GA in Claude for Pro, Max and Ultra on 2026-11-24, still rolling
out to Team and Enterprise.

| Client | Prompt | What happened | Result |
| --- | --- | --- | --- |
| Claude | "Generate the sales report for January to June 2026." | report built; `TaskStatus` widget: 240 orders, 5,900,427, six months, top products | ✅ |
| Claude | "Generate the sales report from January 2025 to June 2026." | "Nothing started yet… confirm"; Claude asked for a yes | ✅ |
| Claude | "Cancel it" | "nothing was started, so there's nothing to cancel" | ✅ |
| ChatGPT | January to June 2026 | report built, the same widget and numbers | ✅ |
| ChatGPT | January 2025 to June 2026 | its own **Confirm & Generate** button; after "yes", `confirmed: true`; report built, 2025 shown as 12 empty months | ✅ |
| ChatGPT | "cancel it" (after the report was built) | "already generated and awaiting admin approval", not cancelled | ✅ by design |

## Results in the MCP Inspector (the task path)

The Inspector (v2.17) connects on the **legacy** 2025-11-25 era by default. In
that era the Tasks extension does not apply, and the first run took the
fallback too. Switching the server's **Protocol Era** to
**Modern (2026-07-28, sessionless)** made it declare
`io.modelcontextprotocol/tasks`, and the task path ran end to end. The sign-in
used the ChatGPT account, so this ran on the **enterprise** company, in its own
database.

| Run | What was done | Inspector | Row in `stockroom_enterprise` | Workflow instance |
| --- | --- | --- | --- | --- |
| `c4f7ea5b…` | 18 months, answered **Build this report** | `working` → `input_required` (form) → `working` → **`completed`** in 37 s, with the report (240 orders, 5,900,427) | `awaiting_approval`, 240 read | waiting for approval |
| `887a9a77…` | 18 months, **Decline** in the form | **`cancelled`**: "the user chose not to build it." | `cancelled`, **0** orders read | Completed |
| `eff7db42…` | 18 months, **Cancel Task** (`tasks/cancel`) | **`cancelled`** | `cancelled`: "cancelled by the user who started it.", **0** read | **Terminated** |

Neither cancelled task read a single order: the confirmation stopped them before
any page was read.

## Still to do before submitting

- [ ] Review, commit and push in GitHub Desktop, tag `step-14-done`, and update
      the submission form with this step and its live URL
- [ ] Project defence: optional for step 14, which is not a milestone (the next
      one is step 15)

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: the January to June 2026 report with the `TaskStatus` widget |
| `claude-confirm.png` | Claude: the 18-month report asks for confirmation; "Cancel it", nothing started |
| `chatgpt.png` | ChatGPT: the January to June 2026 report with the widget |
| `chatgpt-confirm.png` | ChatGPT: **Confirm & Generate** for 18 months, then "yes" |
| `chatgpt-18-months.png` | ChatGPT: the 18-month report, 2025 empty, 2026 filled |
| `chatgpt-cancel.png` | ChatGPT: "cancel it" on a built report is refused, by design |
| `inspector-1-task-working.jpg` | Inspector: `resultType: "task"`, status **working** |
| `inspector-2-input-required.jpg` | Inspector: **input_required** with the elicitation form (`tasks/update`, SEP-2663) |
| `inspector-3-completed.jpg` | Inspector: **completed**, the report as the result |
| `inspector-4-declined.jpg` | Inspector: **cancelled** after Decline |
| `inspector-5-cancelled.jpg` | Inspector: **cancelled** with Cancel Task (instance terminated) |
