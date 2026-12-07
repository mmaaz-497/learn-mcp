# Step 20 notes: billing and distribution

**Live `/mcp` URL:** https://learn-mcp-step-20.maaz-mcp.workers.dev/mcp

## What changed from step 19

| Area | Step 19 | Step 20 |
| --- | --- | --- |
| Tools | 30 | 32: **`get_my_plan`** (permission `read`, 0 units, with a widget) and **`upgrade_plan`** (permission `admin`, 0 units) |
| Plan check | none | in `src/guard.ts`, on **every** tool call, after the permission check |
| Durable Objects | `UserState` (per user) | plus **`UsageMeter`**, one per company, named `org:<orgId>` (migration tag `v2`) |
| Neon | migrations up to 0014 | **0015_billing.sql**: schema `billing` with `company_plans`, `checkout_sessions` and `stripe_events`, all under forced row-level security |
| Routes | `/mcp`, auth pages | plus `POST /stripe/webhook` (Stripe's signature, no user token) and `GET /billing/done` (the page Stripe sends the user back to; it changes nothing) |
| Widgets | 5 | 6: **`plan-usage`** (plan, units used and left, the plans on offer). It has no checkout and no Stripe link |
| Background work | role re-checked at run time | the **plan** is re-checked too: a report or import started on Pro stops if the company has dropped to Free |
| Tests | 25 in the cross-tenant, security and config suites | plus **6 billing tests** (`tests/billing/billing.test.ts`) |
| Packages | — | none. Stripe is called with `fetch`, and the signature is checked with Web Crypto |

## Plans (src/plans.ts)

| Plan | Units a month | Price | Stripe lookup key |
| --- | --- | --- | --- |
| Free | 50 | $0 | none |
| Pro | 2,000 | $29 | `stockroom_pro_monthly` |
| Team | 10,000 | $99 | `stockroom_team_monthly` |

**What a call costs.** A plain tool call is 1 unit. `show_sales_dashboard` and `search_sales_policy` (Workers AI embeddings) cost 2, `add_policy_document` 10, and `bulk_import_orders` 20. A sales report costs **20 units per month** it covers (a year is 240). `get_my_plan` and `upgrade_plan` cost 0, so a company that has hit its limit can still see why and fix it.

**Note on the units counts in the screenshots.** A refused report still costs 1 unit: the guard spends the call's unit first, and then the report's own 120-unit check refuses. ChatGPT also used 10 units on its own when the connector was first added (probing calls on the empty company), which is why it showed 13 used and Claude 2.

**Why units and not "calls".** A dashboard or a year-long report costs us far more than `list_customers`. Units let the price follow the cost. On Cloudflare Workers Paid and Neon Launch, one unit is well under a tenth of a cent, so even a Team company using all of its units costs a few dollars to serve.

**Large actions are confirmed.** Anything that uses 10% or more of the month's units asks first (a form-mode elicitation: "type YES"), using step 16's sealed `requestState`, with the two-call fallback. On Pro, a full-year report (240 of 2,000 units, 12%) asks; January to June (120 units, 6%) does not. On Free, any report of 3 months or more is over the limit straight away.

## How it works

**1. The plan check on every call (`src/guard.ts`).** After the permission check, the guard asks the company's `UsageMeter` to spend the tool's units. The meter does it all or nothing, inside one Durable Object, so twenty calls arriving at once cannot all see "49 of 50" and go through. If the units do not cover the call, the tool does not run and the reply says:
- how many units are left and when the count restarts;
- for an owner or admin, a fresh **Stripe Checkout link** that opens outside the chat;
- for a member, to ask an owner or admin.

**2. Upgrading (`upgrade_plan`, `src/billing.ts`).** Only an owner or admin can upgrade. The guard checks this, and the tool checks it again. The server creates the Checkout session for the company in the verified token, and records `session_id → org_id` in Neon **before** handing out the link.
- In a client that declares **URL-mode elicitation**, the tool returns `input_required` with `elicitUrl`, so the client opens Stripe's page itself.
- Otherwise the result carries the plain link for the model to pass on.

Card details never enter the chat or any form of ours.

**3. The webhook (`src/stripe.ts`).** It checks four things, in order:
1. **Signature.** HMAC-SHA256 over the exact bytes received, with the endpoint's `whsec_` secret. The signature must be under 5 minutes old, and is compared in constant time.
2. **Which company.** Found from **our** record: the stored Checkout session, or the stored subscription id. It is never taken from `metadata` or `client_reference_id`, which anyone who can create a session could fill in. The webhook has no tenant, so migration 0015 gives it a narrow SELECT-only policy (`webhook_lookup`): its transaction sets the Stripe id it holds and can then see that one row and nothing else.
3. **Once only.** `billing.stripe_events` is keyed by the event id, so a second delivery changes nothing.
4. **In order.** `company_plans.last_event_at` holds the time Stripe created the last applied event. An older event is recorded as `stale` and ignored.

Neon is written first, then the result is copied to the company's `UsageMeter`. A duplicate delivery repeats the copy, which repairs a copy that failed the first time.

**4. Cancellation stops queued work.** Report params and import messages now carry the plan they were started on. `checkStarter` (the Workflow's first step) and each import batch compare it with the company's plan **now**. If the plan has dropped (Pro to Free after a cancellation), the work is marked refused with the reason "the company's plan changed from Pro to Free after this was started".

**Where billing lives.** In the shared database, for every company on both tiers. The webhook has to know where to look before it knows the company. The migration runner applies 0015 everywhere, so the enterprise database has the tables too, empty.

## Billing tests (`tests/billing/billing.test.ts`)

| # | Attack | How it is stopped | Result |
| --- | --- | --- | --- |
| 1 | A member who is not an owner or admin tries `upgrade_plan` | The guard (`admin` permission), and the tool's own check | ✅ refused, plan stays Free |
| 2 | A webhook for a session recorded against A, with metadata naming B | The company comes from `billing.checkout_sessions`. The test also checks the signature, and that tampering breaks it | ✅ A becomes Pro, B stays Free with no row |
| 3 | The same event delivered twice | The `stripe_events` primary key | ✅ `applied`, then `duplicate`, and one row |
| 4 | An old "active" update arrives after the newer cancellation | `last_event_at` | ✅ `stale`, and the plan stays Free / canceled |
| 5 | Twenty calls at once with 10 units left | The `UsageMeter` Durable Object | ✅ exactly 10 refused, used = 50 |
| 6 | Cancellation while a report is queued | `checkStarter` re-checks the plan | ✅ refused: "plan changed from Pro to Free" |

The earlier suites make far more than 50 calls for one company, so `tests/tenancy/mcp-call.ts` now puts every test company on Team first, **except** the billing suite's own companies (`bill-...`), which start on Free like a real customer.

## Resources

| Resource | Value |
| --- | --- |
| Worker | `learn-mcp-step-20`, version `0f089385` |
| D1 | `learn-mcp-step-20-auth` `977d62e6…` (migrations applied) |
| KV | `SETTINGS-step-20` `68d1ad51…` |
| Queues | `order-imports-step-20`, `events-step-20`, each with `-dlq` |
| Workflow | `learn-mcp-step-20-sales-report` |
| Durable Objects | `UserState`, `UsageMeter` |
| Neon branch | `step-20` from `step-19` (ep-flat-mud). The `dev` branch (ep-dry-cloud) is reused locally |
| Hyperdrive | `learn-mcp-step-20` `42307c82…` (neondb) and `-enterprise` `69f3b0e1…` (stockroom_enterprise), both with the connector role and caching disabled, checked with `wrangler hyperdrive list` |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET` (new random values). `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are set by `npm run stripe:setup` |
| Eval company (seeded, 244 orders) | `DukTBWwrCZBzFsvUwGCF7yVtI3oyG7PB` |
| Client companies (seeded, 244 orders each, 7 December 2026) | Claude `vEGzIKoX2x2cPOBj43vmVNZbPNrXgHIK`, ChatGPT `BUzMpJP8YLhHsrO3Z7VfMw7PD3jdpRwr` (told apart by their `sales.audit_log` rows) |

Freed for this step (6 December 2026, with my yes): step 16's Hyperdrive pair and step 12's D1. Step 16 is no longer live.

**Branch checked, not assumed:** as the connector role, with `app.tenant_id` set to step 19's Claude client company, `step-20` holds its 244 orders. The enterprise database arrived empty, so nothing had to be offboarded.

## Results

| Check | Result |
| --- | --- |
| Type-check (worker and widgets) | ✅ |
| Worker and config suites (local, `dev` branch) | ✅ 13 files, 55 tests, including the 6 billing tests |
| Database suite (row-level security, planted bugs) | ✅ 2 files, 22 tests |
| Migration 0015 | ✅ dev and step-20, shared and enterprise databases |
| Smoke over OAuth + MCP, deployed | ✅ 6 / 6, `get_my_plan` included (after seeding the eval company) |
| Unsigned POST to `/stripe/webhook` | ✅ 400 |
| Claude, Free plan, "Build a sales report for January to June 2026" (05:13 UTC) | ✅ `generate_sales_report` refused: needs 120 units, 49 of 50 left, nothing created. Claude offered to upgrade, and said it would not start a paid plan without the user's yes. Then `get_my_plan`: Free, 1 of 50 used |
| ChatGPT, the same (05:13 UTC) | ✅ the same refusal (120 needed, 39 left: on connecting, ChatGPT had first made 10 probing calls on the still-empty company). For "What plan are we on?" it answered from the refusal's text and did **not** call `get_my_plan` (none in the audit log) |
| Upgrade link in the limit message (first pass) | ⚠️ no link: there was no Stripe key yet, so the message fell back to "call upgrade_plan" (as designed when billing is not set up) |
| `npm run stripe:setup` (7 December) | ✅ Pro ($29) and Team ($99) monthly prices, webhook endpoint `we_1UjvCYRj…` for the three events, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set in production (never printed) |
| `upgrade_plan` on the deployed server (eval company, admin, no URL elicitation) | ✅ fallback reply with a `checkout.stripe.com` link, and the session recorded against the company |
| Claude, second pass (06:25 to 06:33 UTC) | ✅ the report was refused (120 needed, 48 left) and the reply carried a `checkout.stripe.com` link. Paid with Stripe's test card 4242. At 06:32 `checkout.session.completed` was **applied** by the webhook, and the session was marked complete. `get_my_plan`: **Pro, active, 2 of 2,000 used** |
| ChatGPT, second pass (06:26 to 06:35 UTC) | ✅ the same refusal (37 left), shown in a card ChatGPT drew itself with an "Upgrade to Pro" button, not one of our widgets. Paid with the test card. At 06:35 the webhook **applied** the event. `get_my_plan` (named in the prompt) opened the plan-usage widget: **Pro, active, 13 of 2,000 used** |
| Checkout sessions | ChatGPT has 2 sessions: each limit message makes a fresh one (06:25 and 06:34). The user paid the second, so the first stays open and expires unused at Stripe after 24 hours. Neither company has a duplicate or stale event |

## Directory submission

See [DISTRIBUTION.md](DISTRIBUTION.md): the completed checklist, a privacy policy and terms draft, the reviewer test account plan, the screenshots each directory needs, and what is still missing before a real submission. The main gaps are the hosted policy pages, a support email, `annotations.title`, widget polish (`color-scheme`, 44pt buttons) and OpenAI verification.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, Free plan: the January to June 2026 report refused (120 units needed, 48 left), with the Stripe Checkout link (test mode) |
| `claude-2.png` | Claude, after the test-mode payment: `get_my_plan` says Pro, active, 2 of 2,000 units used |
| `chatgpt.png` | ChatGPT, Free plan: the same report refused (120 needed, 37 left), in a card ChatGPT drew itself |
| `chatgpt-2.png` | ChatGPT, after the test-mode payment: `get_my_plan` with the plan-usage widget, Pro, active, 13 of 2,000 used |

## Still to do

- [x] Stripe: test key in `.dev.vars`, then `npm run stripe:setup` (products, prices, webhook endpoint, both secrets)
- [x] Sign up the Claude and ChatGPT client companies, then seed them (seeded after the first pass)
- [x] Claude: Free limit reached, upgraded with the test card, `get_my_plan` shows Pro (audit log and `billing.stripe_events` checked)
- [x] ChatGPT: the same
- [x] Screenshots saved (see the table above)
- [ ] Commit, tag `step-20-done`, push, update the form
