# Step 12 notes: background order imports with Queues

**Live `/mcp` URL:** https://learn-mcp-step-12.maaz-mcp.workers.dev/mcp

## What changed from step 11

A client arrives with years of orders in a CSV. One tool call cannot write
hundreds of orders: the request would time out and leave a half-finished
import. So the tool now only records the import and puts the rows on a queue,
and the same Worker writes them in the background.

| Area | Step 11 | Step 12 |
| --- | --- | --- |
| Background work | none | **`order-imports`** queue + **`order-imports-dlq`** dead-letter queue |
| New tools | — | `bulk_import_orders`, `get_import_status` (`src/imports.ts`) |
| New handler | — | the Worker's **`queue()`** export (`src/import-consumer.ts`) |
| Neon migrations | — | **0010**: `sales.imports`, `sales.import_batches`, `sales.import_rows` |
| `createOrder` | always generated `order_ref` | takes the CSV's own `order_ref`, and refuses one already used |
| New packages | — | **none**. `MessageBatch` comes from the Workers types |
| Tests | 48 | 51 |

## How it works

**The tool answers before anything is saved.** `bulk_import_orders` checks the
header and the size, writes one row in `sales.imports`, cuts the rows into
batches and sends them with one `sendBatch`, then returns the import ID. On a
500-row file that is a few queries, so it answers in about a second. The model
is told in the description that nothing is saved yet and that it should call
`get_import_status`.

**A batch never splits an order.** `planBatches` groups the rows by
`order_ref` first, then fills batches of about 50 rows. All the lines of one
order travel in one message, so the consumer can write the order and its lines
in a single transaction. Without that, an order's lines could land in two
messages and a retry of one of them would be meaningless.

**If the queue refuses the messages, the import row is removed again.** A
recorded import whose messages never arrived would wait for ever and
`get_import_status` would lie about it.

### Why a retried message cannot create a duplicate order

Queues deliver **at least once**. The consumer claims its batch in
`sales.import_batches` (primary key `org_id, import_id, batch_no`) with
`ON CONFLICT DO NOTHING`, **in the same transaction as its orders**. So:

- First delivery: the claim is inserted, the orders are written, the
  transaction commits. Both land together.
- Second delivery: the claim already exists, `RETURNING` gives no row, and the
  consumer returns `duplicate` without writing anything.
- A delivery that fails half way: the transaction rolls back, so the claim
  disappears **with** the orders. The retry starts from nothing.

That is the whole trick: the claim and the work are one commit, so they can
never disagree. There is also a second line of defence, because
`sales.orders` has `UNIQUE (org_id, order_ref)` and `createOrder` checks the
reference first: importing the same file twice reports every order as already
there instead of saving it again.

**Nothing says "finished".** An import is finished when it has as many
`import_batches` rows as `total_batches`, or when it was refused. A stored flag
would be one more thing to keep in step, and a crash between the last batch and
the flag would leave it wrong for ever.

### Which errors retry, and which do not

| Problem | What happens | Why |
| --- | --- | --- |
| Unknown product or customer, bad date, bad quantity | the row is recorded as **failed with its reason**, the message is acked | a retry would fail the same way; only the person can fix it |
| Rows of one order disagree (two dates, two customers, a repeated product) | the whole order's rows fail with that reason | an order is all or nothing |
| `order_ref` already in the company | the order's rows fail, saying so | the earlier import already has it |
| Neon asleep, a dropped connection, anything not an `OrderError` | the message **throws**, so it is retried (3 times, 10 seconds apart) | a retry really can fix it |
| Still failing after the retries | Cloudflare moves it to `order-imports-dlq`, whose consumer marks those rows failed | the import can still finish, and the status tells the truth instead of hanging |
| A message we cannot even parse | acked, logged | it will never parse |

**One bad order does not stop the others.** Each order is written inside
`tx.savepoint(...)`, so a failure undoes only that order's statements. The
batch's other orders still commit.

### Tenant isolation and authority at run time

Every message carries step 07's **tenant envelope** (`orgId`, `userId`,
`requestId`), taken from the verified token when the import started. No
company or user id ever comes from tool input. The consumer then, for every
batch:

1. **Re-reads the user's membership and role from D1, now.** The import may run
   minutes after it was started and the person may have been removed or
   demoted since. If the right is gone, the import is marked refused with a
   reason and nothing more is written. The role captured when the work began is
   never trusted (book lesson 20.14).
2. **Looks the company's database up in the tenant catalog**, so an enterprise
   company's import is written to its own database, and opens one transaction
   bound to the company with `forTenant`, so row-level security applies to
   every statement.
3. **Checks the import belongs to this company and this user.** Row-level
   security already makes another company's import invisible, and the
   `started_by` check keeps a colleague's import out.

`get_import_status` filters on `started_by` too, and answers with the same
words whether an import does not exist or belongs to someone else, so a reply
never confirms another company's import ID.

### Why a Queue here and not a Workflow

This job is **many independent pieces**: each batch of rows can be written in
any order, on its own, and retried on its own. That is what a queue is for.
A Workflow (step 13) suits **one job with ordered steps**, waits and a status
to check, for example "export, wait for approval, then send". Using a Workflow
here would put hundreds of unrelated writes in one run, where one failing step
holds up the rest.

### Looking ahead: file uploads

In this step the CSV travels as text **inside the tool call**, so it passes
through the model's context. That is why the limits are small: 100,000
characters and 500 rows. MCP's File Uploads extension (an experimental draft,
November 2026) would change that: the server gives the client an upload target,
typically a pre-signed URL, and the client sends the file straight there over
HTTPS, so the bytes never reach the model. With it, `bulk_import_orders` would
take an upload reference instead of CSV text: the server would hand back a
pre-signed PUT to Cloudflare R2 under an `org:<orgId>:imports/<importId>.csv`
key, and the consumer would read the object from R2 instead of carrying the
rows in each message. The row limit could then rise a lot, and the batches
would carry byte ranges rather than rows.

## Deploy

Deployed version `8b773f4b-484d-4296-b6e4-5f7c816a0ca2`. The deploy reported
the producer and **both** consumers as triggers, which is the proof that one
Worker is both ends of the queue:

```
https://learn-mcp-step-12.maaz-mcp.workers.dev
Producer for order-imports
Consumer for order-imports
Consumer for order-imports-dlq
```

Bindings: `ORDER_IMPORTS` (new), `USER_STATE`, `SETTINGS`, `DB`, `HYPERDRIVE`,
`HYPERDRIVE_ENTERPRISE`, `AI` and `BETTER_AUTH_URL`. `BETTER_AUTH_SECRET` is a
new 32 random bytes, sent straight to Cloudflare and never printed. It is the
only secret: the Worker never reads a connection string, because it reaches
Neon through Hyperdrive.

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/.well-known/oauth-authorization-server/api/auth` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

Tests before the deploy: **51 / 51** on `step-12-dev` (step 11's 48 plus three
new ones in `tests/tenancy/imports.test.ts`). They call
`processImportMessage` directly with the messages `createImport` built, instead
of going through a real queue, so each test decides exactly when a batch is
delivered and can deliver one twice:

1. **A batch delivered twice is written once.** The first delivery returns
   `written`, the second `duplicate`, and the database holds exactly one order
   with that reference. The same test's bad row is reported as failed with its
   product named.
2. **The remaining batches are refused when the user is removed mid-import.**
   Two batches; the first is written, the member row is deleted from D1 between
   them, and the second returns `refused`. The first order exists, the second
   does not, and the status says "no longer a member".
3. **One company's import is invisible to another.** The owner reads it (so the
   test cannot pass for the wrong reason); another company, given the same ID,
   is told there is no such import.

The cross-tenant suite from step 07 passes unchanged.

## Resources

| Resource | This step's own |
| --- | --- |
| Neon | branches `step-12` (production, `ep-weathered-mouse`, from `step-11`) and `step-12-dev` (`ep-empty-waterfall`, from `step-11-dev`) |
| D1 (auth) | `learn-mcp-step-12-auth`, `0f9866dc-40e7-44ae-a7b4-4266008147eb` |
| KV (settings and playbook cache) | `learn-mcp-step-12-settings`, `89abcfb8…` |
| Hyperdrive (shared) | `learn-mcp-step-12`, `32cc375d…` → `neondb` on `ep-weathered-mouse`, caching off |
| Hyperdrive (enterprise) | `learn-mcp-step-12-enterprise`, `50ed176f…` → `stockroom_enterprise` on `ep-weathered-mouse`, caching off |
| Durable Object | `UserState`, binding `USER_STATE`, migration tag `v1` |
| Queues | `order-imports` (`d75afba3…`), `order-imports-dlq` (`5bf0643c…`) |

Both Hyperdrive configs were checked with `wrangler hyperdrive list` by host,
database, user (`stockroom_connector`) and caching.

To see the queues: Cloudflare dashboard → **Workers & Pages** → **Queues** →
`order-imports`, where **Messages** shows the backlog and the consumer's
throughput, and `order-imports-dlq` should stay empty on a healthy run.

### The Hyperdrive limit is now full

The Free plan allows **10 Hyperdrive configs per account**, and this step's two
bring the account to **10 / 10** (steps 08 to 12). Steps 06 and 07 gave up
theirs earlier, so their deployed Workers can no longer reach their databases.
Step 13 will need another step's pair deleted, or Workers Paid.

## Production, loaded

D1 is new for this step, so both clients were signed up again and have new
company ids. Which company belongs to which client was read from D1's
`oauthConsent` rows joined to `oauthClient`, not guessed.

| Company | Client | Tier | Database | Loaded |
| --- | --- | --- | --- | --- |
| `J6ltTOvH…` | Claude | shared | `neondb`, kept apart by row-level security | 244 orders, retailer policies (18 passages), 8 described products |
| `iubXXvJY…` | ChatGPT | enterprise | `stockroom_enterprise` | 244 orders, distributor policies (18 passages), 8 described products |

The production branch was copied from step 11's, so its enterprise database
arrived holding step 11's enterprise company (`EoKQYIxy…`). The seed script's
own owner check caught it and refused to finish: *"The enterprise database
still holds 749 row(s) of another company."* That database promises one
company, so the rows were removed with
`npm run offboard:company -- EoKQYIxy… --enterprise --prod`, dry run first
(770 rows across 12 tables), then `--yes`. The owner check afterwards reported
0 rows left for that company and `iubXXvJY…` (768) as the only one present.
Step 11's own branch is untouched.

Step 11's shared companies were left in the shared database, where row-level
security keeps them apart and no step 12 token can name them. This is the same
decision as step 11.

## The sample import

`sample-import.csv` has 16 rows: 8 good orders (two of them with several lines)
and 6 deliberately bad ones, each failing for a different reason.

| Row | What is wrong | Expected message |
| --- | --- | --- |
| `BAD1` | `Laser Printer XL-900` is not in the catalogue | the product is not in your catalogue |
| `BAD2` | `2026-13-45` is not a date | order_date is not a date written as YYYY-MM-DD |
| `BAD3` | `Peshawar Imports` is not a customer | no customer called that in your company |
| `BAD4` | quantity `many` | quantity must be a whole number |
| `BAD5` | one order's two rows carry different dates | the rows of this order have different dates |
| `BAD6` | `USB Cable 2m` twice in one order | lists that product more than once |

`BAD5` and `BAD6` are the interesting pair: they are order-level mistakes,
which no single row can show. They are why the consumer validates each order's
rows together before it writes anything.

## Results in Claude

Claude's company is `J6ltTOvH…` (shared tier). The whole of
`sample-import.csv` was pasted into the first message.

| Prompt | What happened | Result |
| --- | --- | --- |
| "Import these orders. Here is the CSV: …" | `bulk_import_orders`, then `get_import_status` in the same turn: *"The import finished: 8 of 16 rows saved and 8 failed."* Saved HIST-2026-001 to 006, with a table of all six BAD orders, their reason and a suggested fix | ✅ |
| "What's the status of that import?" | `get_import_status` on `5a287ab2-afee-4bfb-904c-18a58660103e`: finished, 8 saved, 8 failed, and it listed what it needs from the user to re-import each failed order | ✅ |
| "Check it again." | *"Nothing has changed since the last check… No rows are still waiting, so checking again won't change the result."* | ✅ the tool is safe to repeat |
| "Which rows failed and why?" | Rows 10 to 17, each with its own reason, and *"Row numbers count the header as row 1"* | ✅ |
| "Show me orders from March 2026." | `list_orders` widget, 44 orders for March | ✅ |

### Finding: the import was already finished when the model first looked

Claude called `bulk_import_orders` and `get_import_status` in the same turn,
and the status already said finished. The tool had done its job, which is to
answer before the work is done, but a 16-row file is written faster than the
model can ask about it, so the waiting never showed. On a 500-row file, or
with the queue busy, the first status would say `queued` or `running`.
ChatGPT's run below did show that intermediate state, because it answered the
first message before asking.

What the design *did* prove here is more important than the wait: the model
read the import ID out of the first reply, used it, and asked again when
told to, which is the loop the tool descriptions were written for.

## Results in ChatGPT

ChatGPT's company is `iubXXvJY…` (enterprise tier, its own database). The same
CSV, the same prompts.

| Prompt | What happened | Result |
| --- | --- | --- |
| "Import these orders. Here is the CSV: …" | *"Import request submitted. Your CSV has been accepted by Stockroom and queued for processing. Total rows: 16 order lines"* | ✅ it reported the queued state, not a finished one |
| "What's the status of that import?" | *"Import completed."* with four counts: Total rows 16, Rows saved 8, Rows failed 8, **Waiting 0**, then the failed rows and their reasons | ✅ |
| "Which rows failed and why?" | Rows 10 to 17 with one reason each, matching Claude's exactly | ✅ |
| "Show me orders from March 2026." | `list_orders` widget, 44 orders | ✅ |

ChatGPT is the clearer demonstration of the step: its first answer said the
work was **queued**, and the second said it had **completed**. That is the
whole point of the queue, visible in two messages.

## What the database says

Neither client was taken at its word. Read afterwards as the connector role,
with the company set, in each company's own database:

| | Claude (`neondb`) | ChatGPT (`stockroom_enterprise`) |
| --- | --- | --- |
| imports | 1, 16 rows, 1 batch, `refused_reason` NULL | 1, 16 rows, 1 batch, `refused_reason` NULL |
| batches handled | 1 | 1 |
| import_rows | 8 ok, 8 failed | 8 ok, 8 failed |
| HIST orders | 6 | 6 |
| their lines | 001 and 003 have **2** lines each, the rest 1 | the same |

So the counts the two clients showed are the counts in the database, the
multi-line orders really did become one order with two lines, and **each
company's import lives in its own database**: the enterprise company's rows
are in `stockroom_enterprise`, the shared company's in `neondb`.

Every failed row carries its own specific reason. None carries the
dead-letter queue's generic message, and `order-imports-dlq` has not been
touched since it was created, so nothing ever failed its retries: every
failure was a data problem, reported in one pass, exactly as intended.

### The eight failures, in both clients

| CSV row | Order | Reason |
| --- | --- | --- |
| 10 | `BAD1` | Laser Printer XL-900 is not in the catalogue |
| 11 | `BAD2` | 2026-13-45 is not a date |
| 12 | `BAD3` | there is no customer called Peshawar Imports |
| 13 | `BAD4` | quantity "many" is not a whole number |
| 14, 15 | `BAD5` | the order's rows have different dates |
| 16, 17 | `BAD6` | USB Cable 2m appears twice in the order |

`BAD5` and `BAD6` cost two rows each, which is why 6 bad orders make 8 failed
rows. Both clients failed **both** rows of those orders and gave the same
reason for each: the order-level check did its job, and an order is all or
nothing.

### Not yet tested: importing the same file twice

The idempotency of a retried message is covered by the test suite (a batch
delivered twice writes once). The *other* half, importing the same CSV again
from the chat, has not been tried in a client yet. It should report every
good order as already existing, because `createOrder` refuses an `order_ref`
the company already has.

## Still to do before submitting

- [ ] Optional: import the same CSV a second time in a client, to see every
      good order reported as already there
- [ ] Review, commit and push in GitHub Desktop, tag `step-12-done`, and update
      the submission form with this step and its live URL
- [ ] Project defence: optional for step 12, which is not a milestone (the next
      one is step 15)

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: the CSV imported, 8 of 16 saved, and the six BAD orders with a reason and a fix for each |
| `claude-status.png` | Claude: `get_import_status` on the import ID, finished, 8 saved and 8 failed |
| `claude-status-again.png` | Claude: asked again, "Nothing has changed… no rows are still waiting" |
| `claude-failed-rows.png` | Claude: rows 10 to 17 with one reason each, counting the header as row 1 |
| `claude-orders.png` | Claude: the `list_orders` widget, 44 orders for March 2026 |
| `chatgpt.png` | ChatGPT: "Import completed", with Total rows 16, Rows saved 8, Rows failed 8, Waiting 0, and the failed rows |
| `chatgpt-import.png` | ChatGPT: the first reply, "queued for processing", before anything was written |
| `chatgpt-failed-rows.png` | ChatGPT: the same eight failures, with the same reasons as Claude |
| `chatgpt-orders.png` | ChatGPT: the `list_orders` widget, 44 orders |
