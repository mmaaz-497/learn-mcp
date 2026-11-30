# Step 13 notes: year-end sales reports with Cloudflare Workflows

**Live `/mcp` URL:** https://learn-mcp-step-13.maaz-mcp.workers.dev/mcp

## What changed from step 12

Stockroom wants a year-end sales report that takes a while to build and must
wait for a manager's approval before it is published. Neither fits in one tool
call: the call would time out, and anything kept in memory would be lost. So
the report is now a **durable job**: a Cloudflare Workflow that lives in the
same Worker as `/mcp`.

| Area | Step 12 | Step 13 |
| --- | --- | --- |
| Durable jobs | none | **`SalesReportWorkflow`**, binding `SALES_REPORT` (`src/report-workflow.ts`) |
| New tools | — | `start_sales_report`, `get_report_status`, `approve_report` (`src/reports.ts`) |
| Neon migrations | — | **0011**: `sales.reports` |
| Shared helpers | inside `src/import-consumer.ts` | moved to `src/background.ts`, used by the queue consumer **and** the Workflow |
| Queues | `order-imports`, `order-imports-dlq` | renamed `order-imports-step-13` and `order-imports-step-13-dlq` (see below) |
| New packages | — | **none**. `WorkflowEntrypoint` comes from `cloudflare:workers` |
| Tests | 51 | 53 |

**Why the queues were renamed.** A queue can have only **one** consumer
Worker, and step 12's Worker is still the consumer of `order-imports`. Had step
13 kept the same name, its deploy would have failed (or taken the queue away
from step 12 while it is being graded).

## How it works

```
start_sales_report ──► row in sales.reports (status running)
                   └─► SALES_REPORT.create({ id: reportId, params }) ──► answers with the report ID

SalesReportWorkflow.run()
  1. check the starter is still a member        (D1, now)
  2. read orders page 1, page 2, …               (200 orders per step, keyset pagination)
  3. compute totals                              (pure: same pages, same summary)
  4. save the report                             (status → awaiting_approval)
  5. wait for an admin's approval                (step.waitForEvent, up to 7 days, no CPU used)
  6. re-check rights and publish                 (D1 again, then status → published or refused)

approve_report ──► instance.sendEvent({ type: "report-approval", payload: { approverId } })
get_report_status ──► the row in Neon + the instance's own status from Cloudflare
```

**The report ID and the Workflow instance ID are the same.** So the row and
the run are one thing, and nothing has to map one to the other.

**Durable execution, in one sentence.** Every `step.do` saves its result once
it succeeds. When the Worker crashes, is redeployed, or the instance wakes up
after the wait, `run()` starts again from the top, and every step that already
finished hands back its saved result instead of running again. That gives
three rules, and the code follows all of them:

1. Code **outside** a step runs on every replay, so it does nothing that could
   change: no database calls, no `Date.now()`, no random IDs. The page loop is
   safe because each next cursor comes from the saved result of the page
   before.
2. Code **inside** a step runs until it succeeds once, and may run more than
   once, so it must be safe to repeat (next section).
3. Step names never change between replays, because the name is how a saved
   result is found again.

**A page returns totals, not rows.** A step's saved result must stay small
(Workflows caps it), so each page step adds its 200 orders up and saves only
the totals by month, product and customer. The cost of a crash is one page.

**Waiting costs nothing.** While the instance waits for approval it is asleep:
no CPU, no request held open. The Claude run waited about two minutes; it
could have waited the full seven days.

### Why each step is safe to run twice

| Step | What it writes | Why a second run changes nothing |
| --- | --- | --- |
| check the starter | only a refusal, if the starter is gone | `UPDATE … WHERE status IN ('running', 'awaiting_approval')` |
| read orders page N | the progress line | read-only apart from the same progress text; keyset pagination makes the page identical every time |
| compute totals | nothing | a pure function; ties are broken by name, so the order never depends on how pages arrived |
| save the report | the summary and `awaiting_approval` | `WHERE status = 'running'`: once moved, it is not moved again |
| re-check and publish | `published` or `refused` | `WHERE status = 'awaiting_approval'`, then the **stored** status is returned, so a retry after a commit reports what really happened |

The rule in one line: **every write names the status it moves from.** A retry
finds the row already moved and does nothing.

### What happens when something goes wrong

| Problem | What happens |
| --- | --- |
| Neon is asleep or a connection drops | the step is retried: 3 more times, 10 seconds apart and growing (`backoff: exponential`), each with a 1-minute timeout |
| A step still fails after its retries | `run()` catches it, a last step marks the report `failed` with what to do, and the error is rethrown so the instance shows as errored in the dashboard too. The database detail goes to the logs, never to the model |
| Params that do not parse, or more than 500 pages | `NonRetryableError`: a retry cannot fix it |
| Nobody approves within 7 days | the wait times out and the report is marked `expired` |
| Cloudflare refuses to create the instance | the tool deletes the report row again, so nothing says "running" for ever |

## Tenant isolation and authority at run time

**The Workflow carries only step 07's tenant envelope** (`orgId`, `userId`,
`requestId`), taken from the verified token, plus the report ID and the year.
No role and no tier travel with it: the run can outlive both. Every step looks
the company's database up in the tenant catalog again and opens one
transaction bound to the company with `forTenant`, so row-level security
applies to every query. The ChatGPT company's run read and wrote only
`stockroom_enterprise`.

**A Workflow instance has no company of its own.** Anyone holding an instance
ID could ask Cloudflare about it. So `get_report_status` and `approve_report`
first look the ID up in `sales.reports` **under row-level security**, and only
touch the instance once this company's row has proved that the ID is theirs.
Another company gets the same words as for an ID that does not exist, so a
reply never confirms that someone else's report exists.

**Inside a company:** a member sees only their own reports, and an admin sees
all of them, because admins are the ones who approve.

**Authority at run time (book lesson 20.14).** Approval and publishing are two
moments, possibly days apart. `approve_report` checks that the caller is an
admin **now**, but the Workflow does not trust that. Right before it publishes,
`publishReport` reads both people from D1 again:

- the **approver** must still be an admin of the company;
- the **starter** must still be a member.

If either has lost the right, the report ends as `refused` with a clear
reason, and nothing is published. The approver's ID comes from the verified
token inside the event; it is never tool input.

### Why a Workflow here, not a Queue or a Durable Object

| | This job needs | Fits |
| --- | --- | --- |
| **Workflow** | one job, ordered steps, a wait for a person, a status to check | ✅ the report |
| Queue (step 12) | many independent pieces in any order | the CSV import: each batch on its own |
| Durable Object (step 11) | small per-user state that must always be consistent | drafts and rate limits |

A queue would have to fake the order of the steps and the wait. A Durable
Object would have to rebuild retries and timeouts by hand with alarms. A
Workflow has both built in.

## Tests

**53 / 53** on `step-13-dev`: step 12's 51, plus two in
`tests/tenancy/reports.test.ts`. Like step 12, they call the step functions
directly instead of running a real Workflow, so a test decides exactly what
happens between two steps:

1. **The approver is demoted between approval and publish, and the report is
   not published.** A member starts the report and it reaches
   `awaiting_approval`. The admin's role is then set to `member` in D1, and
   `publishReport` runs with the admin's ID, as the publish step would after
   the event. It returns `refused`, and `get_report_status` shows `refused`,
   no publish time, and "no longer an admin".
2. **One company's report is invisible to another company's admin.** The owner
   reads it first, so the test cannot pass for the wrong reason. Another
   company's admin, given the same ID, gets "No report …" from both
   `get_report_status` and `approve_report`.

The run prints lines like `Engine was never started` and
`instance.not_found`. They are noise: the tests create report rows but no
instances, and `get_report_status` catches the failed lookup and reports
`workflowStatus: "unknown"`.

## Deploy

Deployed version `de6375dc-88c9-4a2b-ae02-ddc6fb3e1f75`. The triggers show the
Workflow registered next to the queue's two ends:

```
https://learn-mcp-step-13.maaz-mcp.workers.dev
Producer for order-imports-step-13
Consumer for order-imports-step-13
Consumer for order-imports-step-13-dlq
workflow: learn-mcp-step-13-sales-report
```

Bindings: `SALES_REPORT` (new), `ORDER_IMPORTS`, `USER_STATE`, `SETTINGS`,
`DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI` and `BETTER_AUTH_URL`.
`BETTER_AUTH_SECRET` is a new 32 random bytes, sent straight to Cloudflare and
never printed. There is nothing to create for a Workflow beforehand:
`wrangler deploy` registers it by its name, which must be unique in the
account, so it carries the step number.

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/.well-known/oauth-authorization-server/api/auth` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |
| `wrangler workflows list` | `learn-mcp-step-13-sales-report`, script `learn-mcp-step-13`, class `SalesReportWorkflow` |

## Resources

| Resource | This step's own |
| --- | --- |
| Neon | branches `step-13` (production, `ep-green-heart`, from `step-12`) and `step-13-dev` (`ep-empty-art`, from `step-12-dev`) |
| D1 (auth) | `learn-mcp-step-13-auth`, `5f611e6d-ce85-4819-9c38-a50215f34adc` |
| KV (settings and playbook cache) | `learn-mcp-step-13-settings`, `f1b4fddb…` |
| Hyperdrive (shared) | `learn-mcp-step-13`, `57a2ed5a…` → `neondb` on `ep-green-heart`, caching off |
| Hyperdrive (enterprise) | `learn-mcp-step-13-enterprise`, `5a0d993b…` → `stockroom_enterprise` on `ep-green-heart`, caching off |
| Durable Object | `UserState`, binding `USER_STATE`, migration tag `v1` |
| Queues | `order-imports-step-13` (`a84f4741…`), `order-imports-step-13-dlq` (`56cbc07b…`) |
| Workflow | `learn-mcp-step-13-sales-report`, binding `SALES_REPORT` |

**Which host is which branch was checked, not assumed.** The two hosts arrived
without labels. With the company set to step 12's Claude company, the
`ep-green-heart` database holds its real CSV import (1) and `ep-empty-art`
holds none, so `ep-green-heart` is the copy of step 12's production branch.
Both Hyperdrive configs were then checked with `wrangler hyperdrive get` by
host, database, user (`stockroom_connector`) and caching.

### The Hyperdrive limit

The Free plan allows 10 Hyperdrive configs, and the account was full after step
12. **Step 08's pair was deleted** to make room (`learn-mcp-step-08` and
`learn-mcp-step-08-enterprise`), so step 08's deployed Worker can no longer
reach its database, as happened to steps 06 and 07 before. The account is full
again at 10 / 10 (steps 09 to 13), so step 14 will need step 09's pair, or
Workers Paid.

## Production, loaded

D1 is new for this step, so both clients signed up again and have new company
IDs. Which company belongs to which client was read from D1's `oauthConsent`
rows joined to `oauthClient`.

| Company | Client | Tier | Database | Loaded |
| --- | --- | --- | --- | --- |
| `VDnEXjX3…` | Claude | shared | `neondb`, kept apart by row-level security | 244 orders (all 2026), retailer policies (18 passages), 8 described products |
| `nHv5SrYB…` | ChatGPT | enterprise | `stockroom_enterprise` | 244 orders (all 2026), distributor policies (18 passages), 8 described products |

The production branch was copied from step 12's, so its enterprise database
arrived holding step 12's ChatGPT company (`iubXXvJY…`). A dedicated database
promises one company, so it was removed with `npm run offboard:company --
iubXXvJY… --enterprise --prod`, dry run first (800 rows across 13 tables), then
`--yes`. The owner check afterwards: 0 rows left, no company present. After the
new seed: "the enterprise database holds `nHv5SrYB…`'s rows and nothing else".

## Results in Claude

Claude's company is `VDnEXjX3…` (shared tier).

| Prompt | What happened | Result |
| --- | --- | --- |
| "Build me the year-end sales report for 2026." | `start_sales_report`, and on its own also `get_sales_summary`, which drew the sales chart: 7 months, revenue 5,910,247 | ✅ |
| "What's the status of that report?" | `get_report_status` on `dd67077e…`: *"still awaiting approval… 244 orders and 5,910,247 in revenue"*, and it said the user, as an admin, can approve it | ✅ |
| "Approve it." | `approve_report`, then a status check: *"approved and published (at 5:02 PM Karachi time)"* | ✅ |

### Finding: the model read the totals before approving

Before the approval, Claude warned that July to October have no orders and
suggested checking for missing orders, because a published total would be too
low. That is the data talking, not a bug: the seeded demo data has orders from
January to June, and 4 in November. It is also the reason the
approval step exists. The model put the totals in front of the person who
signs them off, and that person decided. It is also why `approve_report`'s
description says to show the totals with `get_report_status` first.

### Finding: two different queries agree

`get_sales_summary` (one SQL `GROUP BY`) and the Workflow (two pages of 200 and
44 orders, added up in cents in a separate step) arrived at the same revenue,
**5,910,247**. The paging and the merging lose nothing.

## Results in ChatGPT

ChatGPT's company is `nHv5SrYB…` (enterprise tier, its own database). The same
prompts.

| Prompt | What happened | Result |
| --- | --- | --- |
| "Build me the year-end sales report for 2026." | *"Your 2026 year-end sales report has been initiated… Status: Processing, Current step: Queued"* | ✅ it showed the job **before** it was done |
| "What's the status of that report?" | *"finished processing and is now awaiting admin approval"*, with Total revenue 5,910,247, Total orders 244, and its own monthly chart | ✅ |
| "Approve it." | *"Approved and published!"* Status Published, 5,910,247, 244 orders, 2026 | ✅ |

As in step 12, ChatGPT shows the background job best: the first reply said
**queued**, the second said **awaiting approval**, and the third
**published**. The whole life of a durable job, in three messages.

## What the database and Cloudflare say

Neither client was taken at its word. Read afterwards as the connector role,
with the company set, in each company's own database:

| | Claude (`neondb`) | ChatGPT (`stockroom_enterprise`) |
| --- | --- | --- |
| report | `dd67077e-6782-4e2f-9075-67c3a1dab54f` | `1995c989-ca86-4f6b-9fe5-e587c684bc6d` |
| status | `published` at 17:02 (Karachi) | `published` at 17:03 (Karachi) |
| orders, revenue | 244, 5,910,247 | 244, 5,910,247 |
| months in summary | 12 (the empty ones as 0) | 12 |
| top product, top customer | Label Printer LP-220, Lahore Traders | the same |
| approved by | the starter (the company's owner) | the same |
| refused reason, error | none | none |

`wrangler workflows instances list` shows both instances **Completed**, and
`describe` shows the Claude run's steps in order:

| Step | Time | Result |
| --- | --- | --- |
| check the starter is still a member | 5:00:38 | `true` |
| read orders page 1 | 5:00:38 to 5:00:39 | 200 orders, January to May, `nextCursor` set |
| read orders page 2 | 5:00:39 to 5:00:40 | 44 orders, June and November, `nextCursor` null |
| compute totals | 5:00:40 | 244 orders, 5,910,247 |
| save the report | 5:00:40 | |
| wait for an admin's approval | 5:00:40 to 5:02:34 | asleep for about 2 minutes |
| re-check rights and publish | 5:02:34 to 5:02:35 | published |

To watch runs: Cloudflare dashboard → **Workers & Pages** → **Workflows** →
`learn-mcp-step-13-sales-report`, then an instance for its steps, each step's
saved output, and its attempts.

## Not yet tested in a client

- **A failed step being retried.** Nothing failed in these runs, so every step
  shows one attempt. The retry policy is in the code (`DB_RETRY`); seeing it
  work needs a step that really fails once.
- **Expiry.** The 7-day timeout was not waited out.
- **A demotion between approval and publish in a client.** It is covered by
  test 1 above. In a client the gap between the event and the publish step is
  about a second, too short to demote someone by hand.
- **Four eyes.** In both runs the owner approved their own report. The step
  does not require a second person; Stockroom could add that rule later
  (approver ≠ starter) in `publishReport`.

## Still to do before submitting

- [ ] Review, commit and push in GitHub Desktop, tag `step-13-done`, and update
      the submission form with this step and its live URL
- [ ] Project defence: optional for step 13, which is not a milestone (the next
      one is step 15)

## Screenshots

| File | What it shows |
| --- | --- |
| `claude-start.png` | Claude: the request for the 2026 report, with the sales-by-month chart Claude drew alongside it |
| `claude.png` | Claude: the status check ("still awaiting approval", 244 orders, 5,910,247), then "Approve it." and *"approved and published (at 5:02 PM Karachi time)"* |
| `chatgpt-start.png` | ChatGPT: *"Your 2026 year-end sales report has been initiated"*, Status Processing, Current step Queued |
| `chatgpt-status.png` | ChatGPT: awaiting admin approval, Total revenue 5,910,247, Total orders 244, the monthly chart |
| `chatgpt.png` | ChatGPT: *"Approved and published!"* Status Published |
