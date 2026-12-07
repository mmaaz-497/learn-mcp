# Step 21 notes: Stockroom Inventory (capstone)

**Live `/mcp` URL:** https://learn-mcp-step-21.maaz-mcp.workers.dev/mcp

Staging: https://learn-mcp-step-21-staging.maaz-mcp.workers.dev/mcp

**Demo video (up to 3 minutes):** _link to add_

**Project defence (up to 10 minutes):** https://drive.google.com/file/d/1XT1AG_aNubKVyd9eOwhIhVq7VSnOk0to/view?usp=sharing

## The product

Stockroom's customers (small distributors and retailers in Pakistan) use the sales assistant every day, and now they want inventory and purchasing too. **Stockroom Inventory** lets their staff run the stockroom by asking Claude or ChatGPT:

- **Staff** check stock, record sales, receipts and count corrections, build purchase orders over several messages, and receive deliveries.
- **Managers** approve or cancel purchase orders, set the auto-approve limit, manage members and the plan.

The right screen appears in the chat for the question asked: a stock table, a reorder form, a purchase-order card or a KPI dashboard.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[claude.ai / Claude Desktop]
    G[ChatGPT]
  end
  C & G -- "OAuth 2.1 + Streamable HTTP /mcp" --> W
  subgraph W[Cloudflare Worker learn-mcp-step-21]
    A[Better Auth<br/>organization plugin] --> T[resolveTenant<br/>org from token, role from D1]
    T --> R[rate limits] --> GD[guard: permission,<br/>plan units, audit, trace]
    GD --> TL[24 tools + 5 widgets]
  end
  A --- D1[(D1<br/>auth only)]
  T --- D1
  TL -- "forTenant: set_config app.tenant_id" --> H[Hyperdrive<br/>caching off] --> N[(Neon Postgres<br/>inventory + billing<br/>forced RLS)]
  TL --- KV[(KV<br/>settings cache<br/>org:&lt;id&gt;:settings)]
  TL --- US[[Durable Object UserState<br/>org:&lt;id&gt;:user:&lt;id&gt;<br/>PO draft, write limit]]
  GD --- UM[[Durable Object UsageMeter<br/>org:&lt;id&gt;<br/>monthly units]]
  S[Stripe test mode] -- "signed webhook" --> W
```

### Tenants and roles

- A **company** is a Better Auth organization. Each user gets a personal company on sign-up and can be invited to others. The company a token speaks for is chosen when connecting (`org_id` claim) and never changes; no tool takes a company or user id.
- **Roles:** `admin` / `owner` = **manager**, `member` = **staff**. Re-read from D1 on every request, so a removal or demotion takes effect on the next call.
- **One isolation tier:** shared tables with forced row-level security (see "Extras left out").

### Neon tables (schema `inventory`, 3NF), `db/migrations/0001_inventory.sql`

| Table | Key | Notes |
| --- | --- | --- |
| `suppliers` | (org_id, supplier_id) | name unique per company, lead time, terms (free text, bounded) |
| `products` | (org_id, product_id) | SKU and name unique per company; supplier is a foreign key (org_id, supplier_id) |
| `stock_movements` | (org_id, movement_id) | opening, receipt, sale, adjustment; **append-only**; links a receipt to its PO |
| `purchase_orders` | (org_id, po_id) | PO-1001… numbered per company; pending_approval → approved → received, or cancelled |
| `purchase_order_lines` | (org_id, po_id, product_id) | quantity and the unit cost agreed at the time |
| `company_settings` | org_id | currency, auto-approve limit |
| `audit_log` | (org_id, audit_id) | one row per tool call; **append-only** |
| view `stock_levels` | | on hand = sum of movements (`security_invoker`, so RLS applies) |

Why stock on hand is not a column: it would be a second copy of the movement history, and the two could disagree (an update anomaly). The sum is always right, and a product's history explains its number.

Billing lives in schema `billing` (`0002_billing.sql`, from step 20).

### Tools (24)

| Tool | Permission | Annotations | Screen |
| --- | --- | --- | --- |
| `show_stock` | read | read-only | **stock table** |
| `get_product` | read | read-only | |
| `list_suppliers` | read | read-only | |
| `open_reorder_form` | read | read-only | **reorder form** (raises POs through `create_purchase_order`) |
| `list_purchase_orders` | read | read-only | |
| `show_purchase_order` | read | read-only | **PO card** |
| `show_inventory_dashboard` | read | read-only | **KPI dashboard** |
| `view_po_draft` | read | read-only | |
| `get_my_plan` | read | read-only | plan and usage |
| `list_my_companies`, `get_company_settings` | read | read-only | |
| `record_stock_movement` | write | destructive (write-off is confirmed) | |
| `add_to_po_draft` | write | not idempotent | |
| `clear_po_draft` | write | destructive, confirmed | |
| `submit_po_draft`, `create_purchase_order` | write | not idempotent | |
| `receive_purchase_order` | write | once per order | |
| `approve_purchase_order` | admin | confirmed (type the PO number) | |
| `cancel_purchase_order` | admin | destructive, confirmed | |
| `list_company_members`, `invite_member`, `remove_member` (confirmed) | admin | | |
| `update_company_settings`, `upgrade_plan` | admin | | |

Every tool returns a short text summary (database rows inside `<untrusted-data>`) plus `structuredContent`, so a client without MCP Apps still gets the answer.

## Extras chosen (2)

### 1. Durable Objects: purchase-order drafts (and the per-user write limit)

- **Need.** Staff build an order the way they talk: "start an order for Lahore Packaging", "add 20 tape", "10 more cartons", "send it". The draft must survive between messages and be exactly right after each one.
- **Why something simpler isn't enough.** The Worker keeps nothing between requests. KV can be up to a minute stale, so "10 more" could land on an old draft. Neon is the record of real orders; half-built drafts there would need clean-up and would show up in reports. A Durable Object is one strongly consistent object per user, named `org:<orgId>:user:<userId>` from the verified token, with a 24-hour alarm that deletes an idle draft.
- **Running cost.** Workers Paid includes 1 million Durable Object requests and 400,000 GB-s a month; a draft is a few requests and a few hundred bytes. In practice $0 above the $5 Workers plan.

### 2. Self-serve plans and billing (Stripe test mode)

- **Need.** Stockroom sells this to many small companies, not one bespoke client, so each company must be able to start free and upgrade on its own, and a heavy company must not run up costs the others pay for.
- **Why something simpler isn't enough.** Invoicing by hand works for one client, not for dozens of companies signing up through Claude and ChatGPT. A plan check in the model's instructions can be talked around; it has to be enforced by the server on every call (the `UsageMeter` Durable Object, all-or-nothing).
- **Running cost.** Stripe takes about 2.9% + 30¢ per payment and nothing per month. The webhook and meter are a handful of requests per company per month.

### Extras left out (one line each)

- **Resources and prompts:** staff ask in their own words; tools with good descriptions cover "weekly stock check" without a prompt list.
- **Company SSO:** small distributors have no identity provider; email and password with invitations is enough.
- **Enterprise tier (dedicated database):** no customer requires one; leaving it out also saves a Hyperdrive config per environment.
- **Search by meaning:** the product answers from stock and order rows, not from documents.
- **KV beyond settings:** only per-company settings are cached (part of the core tenant row); nothing else is read often enough.
- **Skills over MCP:** reorder rules are one setting (auto-approve limit) plus reorder points per product; no procedure to teach yet.
- **Queues (CSV import):** catalogues are 10 to 200 products, entered once; the seed script covers onboarding.
- **Workflows (approval with waiting):** approval is one manager's confirmed call; nobody asked for reminders or a wait for delivery.
- **Tasks:** no job here runs longer than a tool call.
- **Events:** low stock is shown on the dashboard and stock table when asked; no client needs a push yet.
- **Directory listing:** sold directly to Stockroom's existing customers first.

**Fallbacks.** No Skills, Tasks or Events were chosen. For the features used: a client without MCP Apps gets the text content of every tool; a client without form elicitation gets the two-call `confirmationToken` fallback; a client without URL elicitation gets the Stripe Checkout link as plain text.

## Setup for a new client company

1. The owner adds the connector `https://learn-mcp-step-21.maaz-mcp.workers.dev/mcp` in Claude (Settings, Connectors) or ChatGPT (Settings, Apps, custom MCP server) and signs up. A personal company is created and they are its manager.
2. Load their suppliers and products (for the demo: `npm run seed:company -- <org-id> --prod`; the org id comes from `npx wrangler d1 execute learn-mcp-step-21-auth --env production --remote --command "SELECT id, name FROM organization"`).
3. The manager asks "Invite ali@example.com as staff" and sends the link.
4. The manager sets the auto-approve limit ("auto-approve orders up to 20,000 rupees").

## Release checklist (with rollback)

1. `npm run typecheck` and `npm test` pass locally (Neon `dev` branch).
2. Neon schema first: `npm run migrate:staging`, then `npm run migrate:prod` (owner role, by hand, never in CI).
3. Push to `main`: CI runs the tests, deploys staging, checks it answers 401 without a token.
4. Try staging in Claude with a staging account.
5. Approve the `production` environment in GitHub: CI deploys, smoke-tests and **rolls back by itself** if the smoke fails. By hand: `npm run rollback:production`.

## Price

**Suggested price: Pro $39 a month per company** (3,000 units), with a Free tier (100 units) to try it and Team at $129 (15,000 units) for larger stockrooms. A plain tool call is 1 unit; the dashboard and reorder form are 2. Checking the plan and upgrading cost 0, so a company at its limit can always see why and fix it.

What it costs to run (check the current [Workers](https://developers.cloudflare.com/workers/platform/pricing/) and [Neon](https://neon.com/docs/introduction/plans) pricing pages before quoting a client):

| Item | Cost | Notes |
| --- | --- | --- |
| Cloudflare Workers Paid | $5 a month for the account | includes 10 million requests, Durable Objects, KV and D1 allowances far above this app's use |
| Neon (paid plan, usage-based) | roughly $15 to $25 a month at this size | three small branches that scale to zero when idle |
| Stripe | about 2.9% + 30¢ per payment | nothing per month |
| Per company on Pro | well under $1 a month | 3,000 calls of a few milliseconds and a few queries each |

**Reasoning.** Fixed costs are about $20 to $30 a month, so the first Pro customer covers them and every later one is mostly margin. $39 is less than one day of a stock clerk's wages in Pakistan, and one avoided stock-out (a lost order of tape or cartons) is usually worth more than the month. A bespoke build for a single client would instead be quoted as a fixed setup fee plus a monthly support retainer.

**Three-minute demo script.**

1. (0:00) "Stockroom's customers asked for inventory. Here is the same Claude they already use." Ask: *How is the stockroom doing this week?* → the **dashboard** (stock value, low and out, orders waiting).
2. (0:30) *What's running low?* → the **stock table** with Low and Out pills.
3. (0:50) *Let's reorder.* → the **reorder form**; change a quantity, press Raise → PO raised, waiting for a manager.
4. (1:30) As the manager: *Approve PO-1003* → the confirmation asks me to type the PO number → approved; *show PO-1003* → the **PO card**.
5. (2:00) *The Lahore Packaging delivery arrived* → received, stock goes up.
6. (2:20) The same question in **ChatGPT**, signed in as a different company: different data, same screens. "Each company only ever sees its own stockroom: the company comes from the sign-in token, and the database refuses any other."
7. (2:45) *What plan are we on?* → plan and units; "upgrade happens on Stripe's own page, never in the chat."

**Known limits.** One warehouse per company; no barcode scanning; purchase orders are not e-mailed to suppliers (the app gives the address); no CSV import (see Extras left out); the dashboard counts sales only from movements recorded in the app.

## Resources

| Resource | Value |
| --- | --- |
| Workers | `learn-mcp-step-21` (production, version `6ef16a83`), `learn-mcp-step-21-staging` |
| D1 | `learn-mcp-step-21-auth` `4bf5c29b…`, `learn-mcp-step-21-staging-auth` `2e9ef3f6…` |
| KV | `SETTINGS-step-21` `d5e8476c…`, `SETTINGS-step-21-staging` `d0ae0d21…` |
| Hyperdrive | `learn-mcp-step-21` `2f8cedb9…` (main), `learn-mcp-step-21-staging` `dc928a57…` (staging); connector role, **caching disabled** (checked with `wrangler hyperdrive get`) |
| Neon | new project `stockroom-inventory`: `main` = production (ep-little-dream), `staging` (ep-crimson-frog), `dev` (ep-solitary-sky), each migrated with 0001 and 0002 |
| Durable Objects | `UserState` (per user), `UsageMeter` (per company) |
| Stripe (test mode) | Pro $39 `inventory_pro_monthly`, Team $129 `inventory_team_monthly`, webhook `we_1UjwqSRj…`; `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set in production only |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`: new random values per environment, never printed |
| Eval company (production, distributor demo data) | `iXUbJriejaQcYyc7swEpj1QamprtkOJe` |
| Client-test companies (production) | `IQt3zE1r…` distributor (3 suppliers, 10 products, 2 POs) and `J29nlGUe…` retailer (2 suppliers, 6 products, 1 PO), one per test account, so Claude and ChatGPT show different data |

Freed for this step (7 December 2026, with my yes): step 17's Hyperdrive pair, and the D1 databases of steps 14 and 15. Step 17 is no longer live.

## Results

| Check | Result |
| --- | --- |
| Type-check (worker and widgets) | ✅ |
| Tests (local, Neon `dev` branch) | ✅ 4 files, 15 tests: cross-tenant 6, security 4, billing 2, environments 3 |
| Neon migrations | ✅ dev, staging and main |
| Connector role | ✅ no SUPERUSER, no BYPASSRLS, no rights in `public` (checked by the script) |
| `/mcp` without a token | ✅ 401 with the OAuth discovery document, staging and production |
| Smoke over OAuth + MCP, production | ✅ 7 / 7 after seeding the eval company |
| Write tools, production | ✅ `create_purchase_order` raised PO-1003 (pending approval), `show_purchase_order` shows it, `cancel_purchase_order` asked for confirmation first and changed nothing |
| Claude (claude.ai) | ✅ distributor company: the model chose `show_inventory_dashboard` ("how is the stockroom doing"), `show_stock` ("what's running low", 5 low/out), `open_reorder_form` ("reorder from the supplier"); Raise in the form created PO-1003, PO-1004 and PO-1005, each waiting for a manager. Screenshot `claude.png` |
| ChatGPT | ✅ retailer company, after a connector Refresh: same three prompts chose the same three widgets with different data (6 products, PKR 69,105, 3 low); Raise created PO-1002 and PO-1003. Screenshot `chatgpt.png` |
| Eval, 25 prompts (`npm run evals`) | ⏸️ not run: the OpenAI API key expired (HTTP 401 `expired_secret_key`, 2026-12-07) and no new key is available. The 25 cases in `evals/tool-selection.json` and the script are ready; the manual pass above (three intents in Claude and ChatGPT, each choosing the expected tool) stands in for now |

## Still to do

- [x] Connect Claude and ChatGPT (two different companies), seed them, test three screens in each, save `claude.png` and `chatgpt.png`
- [ ] `npm run evals` and record the result (needs a valid `OPENAI_API_KEY` in `.dev.vars`)
- [ ] CLIENT.md from a real 30-minute interview and demo
- [ ] Demo video and project defence, links at the top
- [ ] Commit, tag `step-21-done`, push, update the form
