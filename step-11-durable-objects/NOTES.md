# Step 11 notes: per-user state in a Durable Object

**Live `/mcp` URL:** https://learn-mcp-step-11.maaz-mcp.workers.dev/mcp

## What changed from step 10

Some state has to outlive one tool call and still be exact: a draft order a
rep builds over several messages, and a count of their recent writes. The
Worker keeps nothing between requests (book lesson 17.4), KV can be a minute
out of date, and Neon is for business records, not half-built drafts. So this
step adds one Durable Object per user.

| Area | Step 10 | Step 11 |
| --- | --- | --- |
| Per-user state | none | **`UserState`** Durable Object (`src/user-state.ts`), one per user per company |
| New tools | — | `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` (`src/draft.ts`) |
| Write limits | none | **20 write calls per user per minute**, checked first in all 9 write tools |
| Clean-up | — | an **alarm** removes a draft untouched for 24 hours |
| Order logic | inside `create_order` | `placeOrder()`, shared by `create_order` and `submit_draft` |
| New packages | — | **none**. `DurableObject` comes from `cloudflare:workers` |
| Neon migrations | — | **none**. Drafts and counters never touch Neon |
| Tests | 46 | 48 |

## How the object works

**One name, one object.** Every request for the name
`org:<orgId>:user:<userId>` reaches the same single object, wherever the Worker
copy that asked is running. Its storage sits beside it (SQLite-backed, which
the Free plan requires, declared by the `new_sqlite_classes` migration in
`wrangler.jsonc`).

**The name comes only from the verified tenant.** `userStateFor(tenant)` builds
it with step 07's `tenantObjectName`. No tool takes a name, a user id or a
company id. If the model could choose the name, it could read someone else's
draft or spend their rate limit. The company is part of the name, so the same
person in two companies has two separate objects; the first new test proves
that with two tenants that share a user id.

**Why the limit is exact.** `takeWriteSlot()` reads the times of this user's
writes in the last 60 seconds, refuses if there are 20, otherwise adds one and
saves. All of one user's calls go to one object, and the object does not let
another call run between that read and that write. So two parallel calls can
never both see "19" and both get through, which is the problem a counter in KV
would have. It is a sliding window, so there is no reset moment to time a
burst against.

**The error is written for the model.** *"Rate limit reached: at most 20
changes per user per minute. Nothing was changed. Try again in N seconds, and
tell the user why you are waiting."* Both clients did exactly that (below).
The check runs before the role check, so refused calls count too.

**The alarm.** Each draft change sets the object's one alarm to 24 hours
ahead. When it fires, a draft touched since then gets a new alarm; otherwise
`deleteAll()` removes the draft and the write log. An idle object is not
running and costs nothing, but the alarm still wakes it.

**Submitting.** `submit_draft` reads the draft, saves it through `placeOrder`
(the same checks and errors as `create_order`), and only then clears it, so a
refused customer or product leaves the draft to fix. It clears with
`clearDraftIf(version)`: if another message changed the draft while it was
being submitted, the newer lines are kept instead of silently lost.

### Durable Objects versus the old McpAgent pattern

`McpAgent` made one Durable Object per MCP **session**. The 2026-07-28 spec has
no sessions and no `initialize`, and this server builds a fresh `McpServer` per
request with `createMcpHandler`. The `/mcp` handler stays stateless. The
object here holds **application** state, keyed by the verified user, not by a
connection: reconnecting, or using another chat, reaches the same draft.

### When a Durable Object is the wrong choice

Not for business records (orders are in Neon, under row-level security), not
for data read everywhere and changed rarely (settings stay in KV), and not for
a simple limit that does not need to be exact, where Cloudflare's rate-limiting
binding would do with no code. It fits small, per-key state that must be
exact.

### A known limit: a submit can be repeated

If the order is saved but the connection drops before the draft is cleared,
a second `submit_draft` records a second order. `create_order` has the same
property (it is marked not idempotent). The real fix is an idempotency key on
the order, which fits step 12, where queue consumers must be idempotent
anyway.

## Deploy

Deployed version `11402623-ba24-4600-aa1d-92d1a73531b7`, with the bindings
`USER_STATE` (Durable Object `UserState`), `SETTINGS`, `DB`, `HYPERDRIVE`,
`HYPERDRIVE_ENTERPRISE`, `AI` and `BETTER_AUTH_URL`, each a step 11 resource.
`BETTER_AUTH_SECRET` is a new 32 random bytes, sent straight to Cloudflare and
never printed.

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/.well-known/oauth-authorization-server/api/auth` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

Tests before the deploy: **48 / 48** on `step-11-dev` (the 46 from step 10
plus two new ones, in `tests/tenancy/user-state.test.ts`):

1. **Same user id, two companies, two objects.** A draft added in one company
   is not visible in the other, and the first is unchanged afterwards.
2. **Call 21 is refused.** Twenty `add_to_draft` calls pass, the next returns
   "Rate limit reached… Try again in N seconds", and the draft holds exactly
   20 units: the refused call changed nothing.

The cross-tenant suite from step 07 passes unchanged.

## Results in Claude

Claude's company is `FMmPgAc5…` (shared tier). Each prompt was its own message.

| Prompt | What happened | Result |
| --- | --- | --- |
| "Start an order for Karachi Foods." | Claude chose **`open_order_form`**, not `add_to_draft` | ⚠️ routing, see below |
| "Add 10 of the LP-220." | Claude said the form has no tools it can use and switched to `add_to_draft`: 10 × Label Printer LP-220 | ✅ |
| "Add 5 more of the LP-220." | `add_to_draft`: the draft now holds **15**, so quantities add up | ✅ |
| "What's in my order so far?" | `view_draft`: Karachi Foods, 15 × LP-220, 232,500.00 | ✅ state survived between messages |
| "Submit it." | `submit_draft`: **ORD-20261130-2757**, 232,500.00, dated today; "the draft is now empty" | ✅ |
| "Show me my latest orders" | `list_orders`: ORD-20261130-2757 at the top | ✅ the order is in Neon |
| "Add 1 LP-220 to my draft, 25 times, one call at a time." | Claude hit the limit, **waited about 10 seconds**, then finished: 25 × LP-220 in a new draft. "The draft allows only 20 changes per minute. Nothing was lost." | ✅ the error was recoverable, and the model acted on the retry time |

### Finding: "start an order" reaches the form, not the draft

The first prompt went to `open_order_form`. That is the description doing what
it says: since step 09 it claims requests to "enter, add or place an order",
"especially when the customer, products or quantities are not all given yet".
That is exactly what a draft is for too, so the two tools now overlap. Claude
recovered on its own at the next message, but a description should not leave
the choice to luck. (Same lesson as step 10: a description's job is routing.)

The form also shows ORD-20261130-5963 (6,400.00) as saved. The database says
it is 1 × Cash Drawer CD-410: an order made through the form's Save button, not
by the draft tools. ORD-20261130-2757 is 15 × Label Printer LP-220 at
15,500.00, exactly the draft.

The expanded tool call (`claude-rate-limit-error.png`) shows the server's own
words: *"Rate limit reached: at most 20 changes per user per minute. Nothing
was changed. Try again in 10 seconds, and tell the user why you are waiting."*
Claude did both: it told the user, waited, and finished.

## Results in ChatGPT

ChatGPT's company is `EoKQYIxy…` (enterprise tier, its own database).

| Prompt | What happened | Result |
| --- | --- | --- |
| "Start an order for Karachi Foods." | `open_order_form`, the same as Claude | ⚠️ routing |
| "Add 10 of the LP-220." / "Add 5 more of the LP-220." | `add_to_draft` twice: 10, then **15** | ✅ |
| "What's in my order so far?" | `view_draft`: Karachi Foods, 15 × LP-220, "Draft — not submitted" | ✅ |
| "Submit it." | **The draft was not submitted.** See below | ❌ |
| "Show me my latest orders" | ORD-20261130-1073 at the top: 1 line, 8,900.00 | — |
| "Add 1 LP-220 to my draft, 25 times, one call at a time." | 20 calls succeeded (15 → **35**), then "Stockroom rate limit reached (20 changes per minute)… I need to wait at least 13 seconds" | ✅ |

### Finding: "Submit it." did not reach submit_draft in ChatGPT

Two facts show it:

1. The only new order in the enterprise database today is ORD-20261130-1073,
   **1 × Handheld Scanner HS-2** at 8,900.00. The draft held 15 × LP-220.
2. The rate-limit test started from **15**, not 0. submit_draft empties the
   draft only after the order is saved, so the draft was never saved.

So the Durable Object did its job: the draft was kept, exactly, across every
message. What failed is the choice of tool. The order form opened by the first
prompt was still on screen, and "Submit it." can mean that form as easily as
the draft. This is the same overlap as the routing finding above, and it is
worse here, because the user believed the draft had been ordered.

### The fix: one job per tool, written into the descriptions

Redeployed as version `0a118bf4-6036-4fa2-99df-9b0a472259d1`, which is the
live version. Only descriptions changed, so the test suite was not rerun;
the type check passed:

| Tool | Now says |
| --- | --- |
| `open_order_form` | use it ONLY when the user asks for the form or wants to fill the order in by hand; "start an order for…" and "add 10 of…" go to `add_to_draft`; the form saves only on its own Save button, the model cannot submit it, and it is separate from the draft |
| `add_to_draft` | leads with the phrases that should reach it: "start an order for Karachi Foods", "add 10 of the LP-220", "5 more" |
| `submit_draft` | "submit it", "place it", "send it" after a draft means this tool, even with an order form on screen |
| `create_order`, `list_orders` | point to `add_to_draft` where they used to point only to the form |

The rule from step 10 holds: a description's job is routing, and when two
tools can do the same job, each description has to say which one is for
which case.

### Round 2, after the fix

- **Claude**, after reconnecting the connector and in a new chat: I report the
  flow ran correctly this time.
- **Checked in the database afterwards:** no new order for Claude's company
  after the fix; today's orders there are still ORD-20261130-2757 and
  ORD-20261130-5963. So round 2 confirms the routing, but not a submitted
  order. That was proven in round 1 (ORD-20261130-2757, 15 × LP-220).
- **ChatGPT** was not retested after the fix. Its round 1 showed the problem
  the fix is for.

## Resources

| Resource | This step's own |
| --- | --- |
| Neon | branches `step-11` (production, `ep-bitter-king`, from `step-10`) and `step-11-dev` (`ep-late-violet`, from `step-10-dev`), in the project steps 10 onward use |
| D1 (auth) | `learn-mcp-step-11-auth`, `7766fe97-34a3-4f17-b9b0-c46e58ea7514` |
| KV (settings and playbook cache) | `learn-mcp-step-11-settings`, `4a89af3f…` |
| Hyperdrive (shared) | `learn-mcp-step-11`, `c8662b36…` → `neondb` on `ep-bitter-king`, caching off |
| Hyperdrive (enterprise) | `learn-mcp-step-11-enterprise`, `2c7425a5…` → `stockroom_enterprise` on `ep-bitter-king`, caching off |
| Durable Object | `UserState`, binding `USER_STATE`, migration tag `v1` |

Both Hyperdrive configs were checked with `wrangler hyperdrive list` by host,
database, user (`stockroom_connector`) and caching.

To see the objects: Cloudflare dashboard → **Workers & Pages** →
`learn-mcp-step-11` → **Durable Objects** → `UserState`.

## Two traps in the setup

**1. The copied `.dev.vars` pointed half at step 10.** After copying it and
pasting the new branches into `DATABASE_URL` and `DATABASE_URL_PROD`, the four
connector strings (`CONNECTOR_URL_PROD`, `CONNECTOR_URL_ENTERPRISE_PROD` and
both `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_*`) still named step 10's
hosts. A Hyperdrive created from them would have connected step 11's server
to step 10's production database, with no error anywhere. They were moved to
the step 11 hosts before any Hyperdrive was made; the password stays the same,
because a Neon branch copies its parent's roles. Step 10 found the same trap
in `wrangler.jsonc`; this is its `.dev.vars` half. Check every connection
string by host, not just the ones you meant to change.

**2. The account's Hyperdrive limit.** The Free plan allows **10 Hyperdrive
configs per account**, and steps 06 to 10 had used 9. The enterprise config
failed with "This account has reached its limit… (10)". Step 06's config was
deleted to make room, so **step 06's deployed Worker can no longer reach its
database**. Step 12 needs two more, so step 07's pair was deleted as well
once step 11 was done: the account is at **8 / 10** (steps 08 to 11), and
**step 07's deployed Worker can no longer reach its databases either**. Their
code and Neon data are untouched; a new Hyperdrive config would bring either
step back.

## Production, loaded

D1 is new for this step, so both companies were signed up again and have new
ids. Which company belongs to which client was read from D1's `oauthConsent`
rows, not guessed: both are called "Muhammad Maaz's company".

| Company | Client | Tier | Database | Loaded |
| --- | --- | --- | --- | --- |
| `FMmPgAc5…` | Claude | shared | `neondb`, kept apart by row-level security | demo sales data, retailer policies (18 passages), 8 described products |
| `EoKQYIxy…` | ChatGPT | enterprise | `stockroom_enterprise` | demo sales data, distributor policies (18 passages), 8 described products |

The production branch was copied from step 10's, so its enterprise database
arrived holding step 10's enterprise company (`Dyhofh1J…`, 769 rows). That
database promises one company, so the rows were removed with
`npm run offboard:company -- Dyhofh1J… --enterprise --prod`, dry run first,
then `--yes`; the owner check reported 0 rows left. Step 10's own branch is
untouched. After seeding: *"the enterprise database holds EoKQYIxy…'s rows and
nothing else"*. Step 10's shared company (`7wKA…`) was left in the shared
database, where row-level security keeps it apart and no step 11 token can
name it.

No playbooks were written for these companies; the playbook tools and skills
work as in step 10 once an admin saves one.

## Still to do before submitting

- [ ] Optional: retest in ChatGPT after the description fix, and a Claude
      screenshot of round 2 submitting an order
- [ ] Review, commit and push in GitHub Desktop, tag `step-11-done`, and update
      the submission form with this step and its live URL
- [ ] Project defence: optional for step 11, which is not a milestone (the
      next one is step 15)

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | The draft viewed, then submitted as ORD-20261130-2757; the draft emptied |
| `claude-draft-add.png` | The draft built over two messages: 10, then 5 more, 15 in all |
| `claude-orders.png` | `list_orders` with the submitted order at the top |
| `claude-rate-limit.png` | 25 single adds: Claude paused at the 20-per-minute limit and continued |
| `claude-form-routing.png` | "Start an order" opening the order form instead of a draft |
| `claude-rate-limit-error.png` | The failed `add_to_draft` call expanded: the server's rate-limit error with "Try again in 10 seconds" |
| `chatgpt.png` | ChatGPT: 20 adds succeed (15 → 35), then the rate limit, "wait at least 13 seconds" |
| `chatgpt-draft-add.png` | ChatGPT: the draft built over two messages, 10 then 15 |
| `chatgpt-view-draft.png` | ChatGPT: `view_draft`, "Draft — not submitted", then "Submit it." |
| `chatgpt-orders.png` | ChatGPT: latest orders, with ORD-20261130-1073 (1 × HS-2) and no 15 × LP-220 order |
| `chatgpt-form-routing.png` | ChatGPT: "Start an order" opening the order form, as in Claude |
