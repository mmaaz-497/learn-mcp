# Step 07 notes: multi-tenancy by design

**Live `/mcp` URL:** https://learn-mcp-step-07.maaz-mcp.workers.dev/mcp

## What changed from step 06

Step 06 made one company's data safe. This step makes *many companies* the architecture of the server.

| Area | Step 06 | Step 07 |
| --- | --- | --- |
| Isolation model | Shared tables with row-level security, for everyone | Shared tables by default, **a dedicated database** for an enterprise tier, chosen per company |
| Databases | One (the branch's `neondb`) | Two: `neondb` (shared) and `stockroom_enterprise`, both with the same migrations |
| Which company a token speaks for | The user's **first** company, picked for them | The user **chooses** it while signing in, when they belong to more than one |
| Tenant context | `{ userId, orgId, role }` | `{ userId, orgId, role, tier, dbBinding, requestId }` |
| Picking the database | One Hyperdrive binding, hard-coded | A tenant router, from the catalog in D1, that fails closed |
| Pagination cursor | `date\|id` | `v1\|orgId\|userId\|date\|id`, refused for anyone else |
| Per-company settings | None | `sales.company_settings` under row-level security, cached in Workers KV |
| Members | `list_company_members` (read only) | plus `invite_member`, `remove_member`, `list_my_companies` |
| Names for later steps | None | `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` |
| Tests | 22 | 39, including a cross-tenant suite over both tiers |

The decision record, the comparison of the three isolation models and the suite's results are in [TENANCY.md](TENANCY.md).

## The tenant catalog lives in D1, not in Neon

This is the decision I expect to be asked about, so: **the router has to know a company's tier before it can choose a database.** If the catalog lived in one of the databases it chooses between, the router would have to connect somewhere to find out where to connect.

So `tenant` (`org_id`, `tier`, `db_binding`) is a table in D1, beside Better Auth's `organization` and `member`. It is routing data about the company, not business data; no sales row ever goes in D1. It also costs nothing extra to read, because it is joined into the query that already re-checks membership and role on every request:

```sql
SELECT m.role, t.tier, t.db_binding
  FROM member m
  LEFT JOIN tenant t ON t.org_id = m.organizationId
 WHERE m.organizationId = ? AND m.userId = ?
```

`LEFT JOIN`, so a company with no row is simply on the shared tier. No row to forget to create.

## The router fails closed

```ts
export function chooseBinding(tenant: Pick<Tenant, "tier" | "dbBinding">): DbBinding {
  if (tenant.tier === "shared") return "HYPERDRIVE";
  if (tenant.dbBinding !== "HYPERDRIVE" && Object.hasOwn(DATABASES, tenant.dbBinding)) {
    return tenant.dbBinding as DbBinding;
  }
  throw new TenantRoutingError(...);
}
```

Three deliberate choices:

- A **shared** company always goes to the shared database, whatever its catalog row says. A typo in the catalog cannot move a company.
- An **enterprise** company must name a binding the Worker actually has, and it must not be the shared one. Otherwise the request is refused with a 503, not quietly answered from the shared database. The wrong answer here is not an error message, it is a silent data leak.
- `Object.hasOwn`, not `tenant.dbBinding in DATABASES`: `in` also finds inherited properties, so a catalog row saying `toString` would have passed. There is a test for exactly that.

`src/index.ts` now opens the database connection **after** the tenant is resolved, because the tenant decides which database it is.

## The company picker, and why the server does not trust it

A token speaks for one company for its whole life. There is no switch-company tool, because a tool that changed the company would make every other tool's answer depend on an earlier call. To work in another company, the user reconnects and picks it.

Better Auth's `postLogin` does the asking: `shouldRedirect` returns true for anyone in more than one company, and they land on `/choose-company`.

The part worth keeping: that page sends the "continue" request itself, so **the request proves nothing**. Better Auth's own types say so. The server therefore re-reads the user's companies from D1 and accepts the choice only if it is a real membership:

```ts
function chosenCompany(session, companies) {
  const active = session.activeOrganizationId;
  return typeof active === "string" && companies.includes(active) ? active : null;
}
```

If it is not, `shouldRedirect` sends them back to choose. Company names on that page are written with `textContent`, never as HTML, because a company name is user data.

## The cursor carries the company now

Step 06's cursor was `2026-06-26|235`. Row-level security already stopped it from showing another company's rows, but it was still a value that meant something in another conversation. Book lesson 18.12 says a pagination handle should be stamped, so:

```
v1|<orgId>|<userId>|<date>|<id>
```

A malformed cursor, a step 06 cursor and someone else's cursor all get **the same answer**: start again from the first page. A different message for "this is not yours" would tell the caller that the cursor was real.

## Better Auth's member endpoints cannot be called from a tool

I planned to call `auth.api.inviteMember(...)`. It cannot work, and the reason is interesting: `invite-member` and `remove-member` are declared with `requireHeaders: true` and `orgSessionMiddleware`, so they identify the caller from a **session cookie**. An MCP request carries a verified access token instead. There is no session for them to read.

So the tools check the caller's role themselves — the tenant context has already re-read it from the database — and write the same rows the plugin would: `invitation` and `member`. Accepting still goes through the plugin, at `/api/auth/organization/accept-invitation`, from the invited person's browser on the new `/accept-invitation` page.

One detail that would have been a silent bug: Better Auth stores dates as **ISO strings** on SQLite (`supportsDates: false` in the Kysely adapter, which calls `toISOString()`), so the `expiresAt` the tool writes has to be an ISO string or the plugin's own accept would read it wrong.

## `remove_member` takes an email, not an id

Step 06's lesson, applied before shipping this time: **every required input must be reachable from the server's own read tools.** `list_company_members` returns names, emails and roles, so the only identifier a model can actually obtain is the email. That is what the tool takes.

Three refusals, and the reason for each:

| Refused | Why |
| --- | --- |
| Removing yourself | An admin who removes themselves may leave nobody able to undo it |
| Removing the last admin | A company with no admin can never invite or change anything again |
| Removing someone in another company | Same message as for an email that exists nowhere, so the reply cannot answer "does this person exist elsewhere?" |

## Settings: cached in KV, invalidated by deleting

Settings are read on many calls and changed rarely, which is exactly what Workers KV is for. The key is built with `tenantKey(ctx, "settings")`, so it starts with the company (`org:<orgId>:settings`) and one cache can serve every company.

An update **deletes** the entry rather than overwriting it. If a write to KV failed after a successful write to Neon, an overwrite would leave the old values in place for every reader until the entry expired; a delete cannot. The next read fills it from the database, which is the source of truth.

`tenantKey()` also rejects a part containing a colon. The colon separates the parts of a key, so `tenantKey(alphaCtx, "x:org:beacon")` would otherwise produce a key ending exactly like Beacon's.

## No silent defaults

Book lesson 19.11 says no shared default should apply silently. `get_company_settings` therefore returns `setByCompany`, and says in the text whether the values are the company's own or the server's defaults (PKR, July, 100,000). The defaults are still useful — a brand-new company's tools work — but nobody is left thinking an admin chose them.

## One migration command, every database

There is deliberately **no way to migrate a single database**. `npm run migrate` walks the list in `scripts/tenant-databases.ts` and applies every pending file to each, with its own `schema_migrations` table. A migration that reached the shared database but not a dedicated one would leave one company on an older schema, and the same tool code would then break for that company only — the worst kind of bug to reproduce.

`npm run create:role` walks the same list. In Postgres a role belongs to the whole server (here, the Neon branch) but **grants belong to one database**, so the role is created once and granted in each.

## Three things that went wrong, and what they taught

**1. The database was not where I thought it was.** `npm run migrate` kept failing with `database "stockroom_enterprise" does not exist` even after I had created it in the Neon console. Listing `pg_database` through the connection strings in `.dev.vars` showed only `neondb` and `postgres` on both endpoints: the database had been created on a different branch than the one this step points at. The fix is now a script, `npm run create:databases`, which creates it through the same connection string the migrations use. **If a tool and a console disagree about where something is, trust the connection string.**

**2. Row-level security caught my own test fixture.** A test's `beforeAll` deleted the previous run's settings row with a plain `DELETE FROM sales.company_settings`, outside `forTenant`. With no company set, the policy matched zero rows, the old row survived, and the test that expected "no settings yet" failed. The fixture had to go through `forTenant` like everything else. Failing closed applies to my own code too, not only to a leak.

**3. `Missing Host header`.** The tool tests call the MCP handler directly, and every call came back 403. The handler checks the `Host` header as protection against DNS rebinding, and a `Request` built inside a test carries none. Setting `Host: localhost:8787` was the whole fix — and a reminder that the handler has protections I had never had to think about.

## Loading the two companies, and a copy that had to be cleared

The deployed server was loaded with two companies, one on each tier:

| Company | Tier | Database | Data |
| --- | --- | --- | --- |
| `G1rJkHip…` | shared | `neondb` | 6 customers, 3 categories, 8 products, 244 orders, 486 lines |
| `aehu0j5O…` | enterprise | `stockroom_enterprise` | the same, and `seed:company --enterprise` proved it was the only company in that database |

Checking the result found something worth writing down. Counting orders per company **as the owner**, which bypasses every policy, the shared database held six companies: both of today's, `demo`, and three ids that are in no auth database this step has. Those three are from steps 05 and 06: the `step-07` Neon branch was branched from `step-06`, so their rows came along with it. They are unreachable — a token can only name a company that exists in this step's D1, and those do not.

The one that mattered was the enterprise company having a copy of its rows in the **shared** database as well. Not a leak: its requests route to `stockroom_enterprise`, so it cannot read that copy, and no other company can either. But it contradicted the claim that an enterprise company's data lives in its own database, and it is the first thing a tenancy review would ask about. So it was deleted as the **connector** role with that company set, which is what confines the delete to its rows:

```
Deleted from the shared database: order_items 486, orders 244, products 8, categories 3, customers 6
Verified as the owner: shared → 0 rows of that company; enterprise → 747 rows, and it is still the only company there
```

Two lessons, and the first one is about me rather than the code. **My first check looked like a leak and was not.** Setting one company's id against the shared database and getting rows back is not evidence of a leak; the shared database is *supposed* to hold many companies' rows, and the policy is what keeps them apart. The honest check is to count per company as the owner and compare that with what each tier is supposed to hold. Second: deleting by company, as the connector, and then proving zero rows remain as the owner, is the offboarding pattern from book lesson 19.11 — and the reason `seed:company --enterprise` already does exactly that for the `demo` rows the migrations leave behind.

## The data matrix now has two table lists

Adding `company_settings` broke step 06's data matrix, which asserts that the tables in the `sales` schema are *exactly* the five it knows. That is the check working: a new table that nobody guarded would fail the suite. So the list is now split:

- `TABLES` — the five tables the fixtures fill, for the row-by-row checks.
- `RLS_TABLES` — every table that must have a policy, which the schema checks compare against.

## Run it locally

```powershell
npm install
copy .dev.vars.example .dev.vars    # then fill in your own values
npm run create:databases            # stockroom_enterprise on the dev branch
npm run migrate                     # every tenant database
npm run create:role                 # the least-privilege role, in each database
npm run check:rls                   # see the policies working
npm test
npm run dev
```

## Deploy

```powershell
npm run create:databases -- prod
npm run migrate:prod
npm run create:role -- prod
npx wrangler hyperdrive create learn-mcp-step-07 --connection-string="<CONNECTOR_URL_PROD>" --caching-disabled
npx wrangler hyperdrive create learn-mcp-step-07-enterprise --connection-string="<CONNECTOR_URL_ENTERPRISE_PROD>" --caching-disabled
npx wrangler d1 migrations apply learn-mcp-step-07-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

Both Hyperdrive configs are created with `--caching-disabled`, for step 06's reason: the cache is keyed on the SQL text and knows nothing about which company `app.tenant_id` was set to, so with caching on it could hand one company another's rows.

| Resource | This step's own |
| --- | --- |
| D1 (auth) | `learn-mcp-step-07-auth`, `d28ad5ed-a1d9-4777-95c7-1f5761bbf5eb` |
| KV (settings cache) | `learn-mcp-step-07-settings`, `758035cc…` |
| Hyperdrive (shared) | `learn-mcp-step-07`, `6f8f9e21…` |
| Hyperdrive (enterprise) | `learn-mcp-step-07-enterprise`, `6fe7c012…` |
| Neon branches | `step-07` (production) and `step-07-dev`, each with `neondb` and `stockroom_enterprise` |

Every step needs its **own** auth database and its **own** `BETTER_AUTH_SECRET`: Better Auth encrypts the token-signing private key in `jwks` with that secret, so a step whose secret and database do not match would read the key, fail to decrypt it, and fail every sign-in.

Deployed on 2026-11-29, version `7913f1bc-69fd-4f4f-b701-5f0b85b539a4`, with five bindings: `SETTINGS`, `DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE` and `BETTER_AUTH_URL`. Live checks:

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, and `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

The two new pages being reachable matters: without `/choose-company` a user in two companies could not connect at all, and without `/accept-invitation` nobody could join a second company in the first place.

## Prompts to try in Claude and ChatGPT

As one user, in one company:

1. "Which companies do I belong to, and which one am I working in?" → `list_my_companies`
2. "What currency are these amounts in?" → `get_company_settings` (and it should say the values are defaults)
3. "Set our currency to PKR and our large-order threshold to 50,000." → `update_company_settings` (refused for a member, allowed for an admin)
4. "Show me my most recent orders, then the next page." → `list_orders`, then the cursor
5. "Invite ops@example.com as a member." → `invite_member` (admins only)

As two users in different companies, which is what the screenshots must show:

6. Both ask "show me my orders" → each sees only their own company's.
7. Ask for the other company's customer by name → "no orders match".
8. The member asks to change settings → a 403-style refusal naming their role.
9. Sign out, reconnect, choose the other company at `/choose-company`, and ask again → different data, same account.

## Results in clients

Both clients use the live URL above, added as a custom connector named **Stockroom Step 07**, with a different account in each:

| Client | Account's company | Tier | Database |
| --- | --- | --- | --- |
| Claude | `G1rJkHip…` | shared | `neondb`, kept apart by row-level security |
| ChatGPT | `aehu0j5O…` | enterprise | `stockroom_enterprise` |

### Making isolation visible

The first attempt proved nothing, and that is worth recording. Both companies had been loaded from the same `demo` data, so both had the same six customers. Asking one company for the other's customer returned *its own* copy, and the two clients showed identical screens. Isolation was working; nothing on screen showed it.

So the enterprise company's six customers were renamed (`npm run rename:demo`, an `UPDATE` inside `forTenant`, nothing deleted). Now the two companies are visibly different, and the same question gets opposite answers in the two clients:

| Company | Customers |
| --- | --- |
| Shared (Claude) | Karachi Foods, Lahore Traders, Multan Mills, Faisalabad Mart, Quetta Wholesale, Sukkur Supplies |
| Enterprise (ChatGPT) | Peshawar Mart, Sialkot Supplies, Gujranwala Depot, Bahawalpur Stores, Rawalpindi Traders, Hyderabad Foods |

| Asked | Claude (shared company) | ChatGPT (enterprise company) |
| --- | --- | --- |
| "Show me orders for **Peshawar Mart**" | *"There's no customer called Peshawar Mart in this company"* — and it listed the six customers it does have, with order counts (Karachi Foods 50, Lahore Traders 49, …) that match the shared database exactly | would succeed: it is their own customer |
| "Show me orders for **Karachi Foods**" | succeeds | *"no orders were found matching that customer name"* |

Each client could only ever see its own company's data, and the refusal is a plain "not found" that says nothing about the other company.

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | The shared company refusing "Peshawar Mart", and the six customers it does have, with order counts that match the shared database row for row |
| `chatgpt.png` | The enterprise company refusing "Karachi Foods" |
| `chatgpt-2.png` | The enterprise company's own ten most recent orders: Hyderabad Foods, Peshawar Mart, Sialkot Supplies, Rawalpindi Traders, Bahawalpur Stores, Gujranwala Depot — not one name from the other company |
| `chatgpt-3.png` | **Before** the rename: the model answering an empty result by dropping the filter, described below |

Put `claude.png` and `chatgpt-2.png` side by side and the point is immediate: two accounts, two companies, two completely different sets of customers, from one deployment and one `/mcp` URL.

### Two client behaviours worth knowing

**A model will widen a search that comes back empty.** Before the rename, ChatGPT was asked for "Peshawar Mart", got "no orders match", and then called `list_orders` again **with no filter at all** and showed everything. That looked alarming for a moment. It was not a leak: the rows it showed were its own company's, because the company comes from the token and that account's requests reach only its own database. It is still a useful reminder that a tool's empty result is a suggestion to the model, not an instruction, and that a tool which returns "nothing matched" should not be assumed to end the conversation.

**A model remembers across connectors.** Asked about Karachi Foods, ChatGPT added that an order for that customer had been requested "recently" — 10 Thermal Receipt Rolls 80mm, dated 1 December 2026. That was the step 06 write, in an older chat against a different server. The step 07 server returned nothing of the kind. The data was in the client's own memory, not in the answer. Worth remembering when judging what a screenshot proves: not everything on screen came from the server.
