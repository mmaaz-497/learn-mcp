# Step 15 notes: business events

**Live `/mcp` URL:** https://learn-mcp-step-15.maaz-mcp.workers.dev/mcp

## What changed from step 14

Stockroom's managers want to hear when something happens instead of asking
every hour. Step 15 adds the MCP Events extension (`io.modelcontextprotocol/events`)
with two events, and a plain tool for clients that don't support it yet.

| Area | Step 14 | Step 15 |
| --- | --- | --- |
| Events | — | `order.created`, `sales.threshold_reached` (`src/events.ts`) |
| New protocol methods | `tasks/*` | `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe` (and `events/stream`, which answers "Unsupported") |
| New tool | — | `list_recent_events`, the fallback |
| New setting | — | `monthlySalesTarget` (default 1,000,000), in `get_company_settings` and `update_company_settings` |
| Neon migrations | 0012 | **0013**: `sales.events` (row-level security), `company_settings.monthly_target` |
| Queues | `order-imports` + DLQ | adds **`events-step-15`** + DLQ |
| Durable Object | draft, rate limit | adds webhook subscriptions, verified endpoints, last threshold sent |
| New packages | — | **none** |
| Tests | 56 | 58 |

## How one event travels

```
create_order / submit_draft
   │  order saved, transaction COMMITTED (and the month's total read in it)
   ▼
EVENTS queue  ◄── order.created (+ sales.threshold_reached if month ≥ target)
   │               the tool has already answered: a slow client never blocks it
   ▼
consumer: INSERT INTO sales.events ... ON CONFLICT (org_id, event_id) DO NOTHING
   │        nothing inserted = a copy of an event already stored → stop here
   ▼
members of THE SAME company (D1) → their UserState subscriptions
   │
   ▼
one "deliver" message per subscription → signed POST to the webhook
   (membership re-checked right before the POST; 4 retries, 10 s → 80 s, then DLQ)

events/poll and list_recent_events read sales.events under row-level security.
```

### The two events

| Event | Payload | Event id |
| --- | --- | --- |
| `order.created` | `orderRef`, `orderDate`, `customerName`, `total`, `currency` | random `evt_<uuid>` |
| `sales.threshold_reached` | `month`, `total`, `threshold`, `currency` | `evt_threshold_<month>_<target>`, **fixed** |

No email, phone or address in any payload: an event can go to places a tool
result never goes (book lesson 17.7). The customer's business name is enough for
a model to say what happened, and `orderRef` lets it call `list_orders` for more.

**Why the threshold id is fixed.** The check is "the month is at or above its
target", run after every order, not "this order just crossed it". Two orders
saved at the same moment could each miss the other's total and both think the
month was still short, so "just crossed" can miss. "At or above" cannot miss,
and because every repeat has the same id, the log keeps one. Each subscriber's
`UserState` also remembers the last thresholds it was sent, as a second guard.

### Delivery: poll, push, webhook

| Mode | Offered? | Why |
| --- | --- | --- |
| poll (`events/poll`) | ✅ | Reads the log. Needs no server state, fits a stateless Worker. |
| webhook (`events/subscribe`) | ✅ | Subscription kept in the user's `UserState`. Signed with Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<HMAC-SHA256>`). The endpoint must echo a challenge before it goes live. https and public host names only, no redirects. |
| push (`events/stream`) | ❌ | One open SSE response per subscriber is per-connection state, exactly what this server does not keep. `events/list` says so per event type, and `events/stream` answers `-32026 Unsupported`. |

## Tenant isolation

- **Stored per company.** `sales.events` has `org_id` in its primary key and the
  same forced row-level security as every business table. An enterprise
  company's events land in its own database, through the same tenant router.
- **Read per company.** `events/poll` and `list_recent_events` run inside the
  caller's `forTenant` transaction. A poll cursor is `v1|<orgId>|<seq>`
  (base64url), so a cursor pasted into another company's connection is refused
  (`-32602`), not read.
- **Delivered per company.** The consumer looks up subscribers among the members
  of the event's own `orgId` in D1. Another company's subscriber is never even
  looked at.
- **Authority at run time.** Right before each webhook POST, the subscriber's
  membership is read from D1 again. A removed member gets nothing, and their
  subscriptions are deleted (book lesson 20.14).
- **No ids from input.** Subscriptions live in the `UserState` named
  `org:<orgId>:user:<userId>` from the verified token. The subscription id is a
  hash of (company, user, url, event, arguments), and `events/unsubscribe` takes
  no id at all.

## Tests

Two new tests in `tests/tenancy/events.test.ts`, the two the checklist asks for:

1. **Company B never receives company A's events.** A's event is stored, and A
   sees it first (so the test cannot pass for the wrong reason). Then B's
   `list_recent_events` and B's `events/poll` (replaying the last hour) show
   nothing of it, A's cursor is refused on B's connection, and the webhook
   fan-out reaches A's subscriber and nobody in B, although both have one.
2. **A duplicate delivery is ignored.** The same queue message processed twice:
   `stored`, then `duplicate`, and exactly one row.

**Result: both pass.** The full suite on the `dev` branch: **51 / 58**. All 7
failures were `CONNECT_TIMEOUT` or "Hook timed out", never wrong data, and a
different set failed on each run (`company.test.ts` failed in the full run and
passed alone). A direct timing showed **4 to 15 seconds per Neon connection**
from this machine, against well under 1 second normally: the same slow line as
in step 14.

## Neon: a new project

The old project (steps 10 to 14) hit its branch limit, and Neon refuses to
delete a branch that has children, so step 15 starts a **new Neon project**:

| Branch | Endpoint | Used by |
| --- | --- | --- |
| `step-15` (production, was `main`) | `ep-empty-unit` | the deployed Worker, through Hyperdrive |
| `dev` | `ep-dry-cloud` | local runs and tests. One dev branch, to be reused by later steps |

The schema came from the step's own scripts, on both branches:
`create:databases`, `migrate` (13 migrations, both databases), `create:role`.
A new project also meant no previous step's company arrived in the enterprise
database, so no offboarding was needed this time.

## Deploy

Deployed version `0e64e8d4-6fba-4545-a2a1-fee091283c03`.

```
https://learn-mcp-step-15.maaz-mcp.workers.dev
Producer for order-imports-step-15
Producer for events-step-15
Consumer for order-imports-step-15
Consumer for order-imports-step-15-dlq
Consumer for events-step-15
Consumer for events-step-15-dlq
workflow: learn-mcp-step-15-sales-report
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
| Neon | new project: `step-15` (`ep-empty-unit`) and `dev` (`ep-dry-cloud`) |
| D1 (auth) | `learn-mcp-step-15-auth`, `e9cd7ac2-26ec-411f-be4e-ee4b5f149247` |
| KV | `learn-mcp-step-15-settings`, `3f3bdcba…` |
| Hyperdrive (shared) | `learn-mcp-step-15`, `b51b316c…` → `neondb` on `ep-empty-unit`, caching off |
| Hyperdrive (enterprise) | `learn-mcp-step-15-enterprise`, `79f0e36b…` → `stockroom_enterprise` on `ep-empty-unit`, caching off |
| Queues | `order-imports-step-15` + DLQ, `events-step-15` + DLQ |
| Workflow | `learn-mcp-step-15-sales-report` |

Both Hyperdrive configs were checked with `wrangler hyperdrive get` by host,
database, user (`stockroom_connector`) and caching. The account is now full
again: **Hyperdrive 10 / 10** (steps 11 to 15) and **D1 10 / 10**.

## Production, loaded

| Company | Client | Tier | Database | Loaded |
| --- | --- | --- | --- | --- |
| `XSLugOBe…` | Claude | shared | `neondb`, row-level security | 244 orders, retailer policies, described products |
| `gUXvR1o0…` | ChatGPT | enterprise | `stockroom_enterprise` | 244 orders, distributor policies, described products |

## Client support (checked 2026-11-30)

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
lists **no Events support for Claude** (web, Desktop or Code) and **"Partial"
for ChatGPT, meaning webhook only**. The MCP Inspector's column is blank, but
v2.17 ships `events/list`, `events/poll` and `events/stream`.

## Results in Claude and ChatGPT

Read against the Worker's live logs (`wrangler tail`), not only the chat.

**Claude did not call any `events/*` method,** as the matrix says. It opened
core MCP's `subscriptions/listen` (list-change notifications, not business
events) and closed it. So in Claude the fallback, `list_recent_events`, is how
events are seen, and the rest of the server works as before.

| Client | Prompt | What happened (chat + logs) | Result |
| --- | --- | --- | --- |
| Claude | "Set our monthly sales target to 100,000." | `update_company_settings`; target PKR 100,000 | ✅ |
| Claude | "Create an order for Karachi Foods dated 2026-11-30: 10 Label Printer LP-220." | `create_order`, ORD-20261130-3905, 155,000. Queue batch of 2: `order.created` and `sales.threshold_reached` both `events.stored` on attempt 1 | ✅ |
| Claude | "Anything new? Show our recent events." | `list_recent_events`: the new order, and "November's sales reached 164,820, past the 100,000 target"; Claude offered the November report on its own | ✅ |
| Claude | "Did we hit our target? Make the report for that month." | loaded the `monthly-sales-review` skill, `list_recent_events`, then **`generate_sales_report`** (fallback path, followed with `get_report_status`): the event led to a report | ✅ |
| ChatGPT | "Set our monthly sales target to 100,000." | `update_company_settings`; `monthly_target` 100000.00 in `stockroom_enterprise` | ✅ |
| ChatGPT | "Create an order for Karachi Foods dated 2026-11-30: 10 Label Printer LP-220." | ChatGPT showed an "Order successfully created!" card, ORD-20261130-9179, 155,000. **The logs show no `tools/call create_order` at all**, and the enterprise database has no such order and 0 events. ChatGPT invented the order | ❌ client |
| ChatGPT | "Anything new? Show our recent events." | `list_recent_events`: "no events recorded yet", **correct**, since no order was made. ChatGPT then offered its own "Monitor new sales events" button | ✅ server |
| ChatGPT | "Did we hit our target? Make the report for that month." | `generate_sales_report`: November 9,820 from 4 orders, 9.82 % of target, "we did not hit the target". Correct for the data that really exists | ✅ server |

| ChatGPT | "**Use the Stockroom create_order tool** to record an order for Karachi Foods dated 2026-11-30: 10 Label Printer LP-220." | this time a real `tools/call create_order`: ORD-20261130-0823, 155,000. Queue batch of 2, both `events.stored` on attempt 1, in the **enterprise** database: `order.created` and `evt_threshold_2026-11_100000` | ✅ |
| ChatGPT | "Anything new? Show our recent events." | `list_recent_events`: "Monthly sales target reached! November 2026, 164,820 of 100,000" and the new order | ✅ |

| ChatGPT | "Monitor new sales events for me and tell me when a new order comes in." | ChatGPT made its **own scheduled task**, "Monitor new sales orders, Daily · Afternoon". **No request reached the server** when it was set up: it is ChatGPT re-running a prompt on a timer, which will call `list_recent_events`, not an MCP Events subscription | ℹ️ |
| ChatGPT | The same create_order prompt again | ORD-20261130-7513. Queue batch of 2: `order.created` **`events.stored`**, and `evt_threshold_2026-11_100000` **`events.duplicate`**: November had already reached its target, so the fixed event id made the repeat write nothing and send nothing. Deduplication, seen live | ✅ |

**ChatGPT never called `events/subscribe`** (or any `events/*` method) in any
of these tests, although the matrix lists it as webhook-capable. Its "monitor"
feature turned out to be a scheduled prompt, not an Events subscription. So the
webhook path was not exercised by a real client here; it is covered by the code
and the fan-out test only. The extension is Beta and the matrix notes that most
implementations predate SEP-3415, which may explain it.

**Lesson: check the server, not the chat.** A client can show a confident
success card for a tool it never called. The live logs (`wrangler tail`) and
the database are the proof of what happened; the chat is only what the model
said.

## Example flow: an event leads to a report task

1. A rep records an order; the month's sales reach the target.
2. `sales.threshold_reached` is stored: `{ "month": "2026-11", "total": …, "threshold": … }`.
3. The manager asks "anything new?" (or a webhook client is told directly).
   `list_recent_events` shows the event, and its tool description tells the
   model this is a good moment to offer the month's report.
4. The model offers, the manager says yes, and the model calls
   `generate_sales_report` for that month: the step 14 task runs and the
   `TaskStatus` widget shows the totals.

The payload never tells the model what to do: it carries the month and the
numbers only. The suggestion lives in the server's own tool description,
which is ours, not in data that came from a record (book lesson 17.7).

## Still to do before submitting

- [ ] Review, commit and push in GitHub Desktop, tag `step-15-done`, and update
      the submission form with this step and its live URL
- [ ] **Project defence (required: step 15 is a milestone)**, and its link here
- [ ] Screenshots saved in this folder (see below)

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: "Anything new?" shows the new order and November reaching its target, and offers the report |
| `chatgpt.png` | ChatGPT: "You have 2 recent sales events!", target reached (164,820 of 100,000) and the new order |
| `chatgpt-invented-order.png` (optional) | ChatGPT's "Order successfully created!" card for an order it never sent to the server |
| `chatgpt-monitor.png` (optional) | ChatGPT's scheduled "Monitor new sales orders" task |
