# Step 06 notes: Hyperdrive, writes and row-level security

**Live `/mcp` URL:** https://learn-mcp-step-06.maaz-mcp.workers.dev/mcp

## What changed from step 05

Step 05 read a well-designed schema. This step makes the data access safe for paying clients.

| Area | Step 05 | Step 06 |
| --- | --- | --- |
| Driver | `@neondatabase/serverless` over HTTP | `postgres` (postgres.js) over the Postgres wire protocol |
| Connections | A new one per query | Pooled by **Cloudflare Hyperdrive** |
| Database role | The owner | A least-privilege **connector** role |
| Tenant isolation | Every query remembered its `org_id` filter | The filters **plus** forced row-level security |
| Writes | None | `create_order`, validated and transactional |
| Reading many rows | A fixed `LIMIT` | Cursor pagination and summaries |

### Why the driver had to change

Two reasons, and neither is optional:

1. **Hyperdrive speaks the Postgres wire protocol.** The Neon HTTP driver never touches it, so there would be nothing to pool.
2. **Row-level security needs a real transaction.** The company is set with `set_config('app.tenant_id', $1, true)`, and the `true` means *for this transaction only*. Over HTTP every statement is its own transaction, so the setting would be gone before the next query ran.

## Two roles

| Role | Can | Cannot |
| --- | --- | --- |
| `neondb_owner` | Run migrations, create the connector role, seed | — (used only by `scripts/`) |
| `stockroom_connector` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `sales` | Change the schema, `TRUNCATE`, read `staging`, bypass a policy |

`TRUNCATE` is withheld deliberately: **row-level security does not apply to it**, so a role that can truncate can empty every company's table at once. The `staging` schema is off limits for the same kind of reason: the flat spreadsheet has no `org_id`, so no policy could protect it.

`npm run create:role` checks its own work and fails if the role ends up with `SUPERUSER` or `BYPASSRLS`. Neither attribute can be *written* by Neon's owner role (Postgres reserves both for superusers), so the script asserts rather than declares.

## Hyperdrive

Created with:

```powershell
npx wrangler hyperdrive create learn-mcp-step-06 --connection-string="<the step-06 branch, connector role>" --caching-disabled
```

Config `b272bd54a3204222a8251de0c1d62f27`, bound as `HYPERDRIVE`.

**Caching is off on purpose.** Hyperdrive's cache is keyed on the SQL text. It has no idea which company `app.tenant_id` was set to for the transaction that produced the rows, so with caching on, one company's result could be served to another. That is the single most dangerous default in this step.

Locally, `wrangler dev` and the tests use `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.dev.vars`, which points at the **dev** branch as the **connector** role. Local runs therefore have exactly the privileges and policies production has.

## Branch per environment

| Branch | Used by |
| --- | --- |
| `step-06` | production: Hyperdrive, and `npm run migrate:prod` |
| `step-06-dev` | local development and the tests |

Both were branched from `step-05`, which is still live and still graded.

## Row-level security

`db/migrations/0005_row_level_security.sql` turns it on for all five business tables:

```sql
ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON sales.orders
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
```

- **ENABLE** turns policies on. **FORCE** applies them to the table's owner too, which matters because the owner is the role that runs migrations and seeds.
- **USING** decides which rows a `SELECT`, `UPDATE` or `DELETE` can see. **WITH CHECK** decides which rows a write may leave behind, so a company cannot create a row for another company, nor move its own row across.
- `sales.current_tenant()` is `current_setting('app.tenant_id', true)`. The `true` means "null if unset", so a query that forgot to set the company matches nothing. **The design fails closed.**

Every tool goes through one helper in `src/db.ts`:

```ts
export function forTenant<T>(sql: Sql, orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    return work(tx as Tx);
  }) as Promise<T>;
}
```

The company comes from the **verified token**, never from tool input, and is bound as a parameter. Because the setting is transaction-local, the next request on the same pooled connection cannot inherit it.

The queries still carry their own `org_id` filters as well. Two guards, not one: the filter says what we meant, and the policy saves us the day a filter is forgotten.

## `npm run check:rls` (as the connector role)

| Case | Result |
| --- | --- |
| No company set | **0 rows in every table** |
| Company `demo` | 6 customers, 8 products, 244 orders, 486 lines |
| A company that does not exist | 0 rows |
| Insert a row owned by another company | `new row violates row-level security policy` |
| `CREATE TABLE` | `permission denied for schema sales` |
| `TRUNCATE` | `permission denied for table order_items` |

## What FORCE does not protect against: BYPASSRLS

Seeding the production branch failed with a duplicate-key error, and the cause turned out to be worth more than the fix.

Neon's `neondb_owner` role has **`rolbypassrls = true`**:

```
neondb_owner         rolsuper: false   rolbypassrls: true
stockroom_connector  rolsuper: false   rolbypassrls: false
```

`BYPASSRLS` beats `FORCE ROW LEVEL SECURITY`. Connected as the owner, `set_config('app.tenant_id', 'demo', true)` is simply ignored: a count of `sales.categories` returned **9 rows, every company's**, instead of demo's 3. The seed script then tried to copy all nine into one company and hit the primary key.

So the ordering is:

1. A role with `BYPASSRLS` sees everything, whatever the policies say.
2. Otherwise, `FORCE` decides whether the table's **owner** is subject to the policies.
3. Otherwise, the policies apply.

Two things follow, and both are already true here:

- **The connector role must never have `BYPASSRLS`.** `npm run create:role` asserts this, and the data matrix checks it again.
- **Administrative scripts should use the connector role too**, not the owner. `scripts/seed-company.ts` now does, which is why its two transactions mean what they say.

It also means a test that only exercises the owner connection can report that isolation works when it does not. The data matrix uses the connector role for every isolation check, and the owner only to inspect `pg_class`, `pg_policies` and `pg_roles`.

## The new tools

| Tool | Notes |
| --- | --- |
| `list_orders` | Date range, customer and product filters, **cursor** pagination |
| `get_sales_summary` | Totals by month, product or customer, with an optional date range |
| `create_order` | The first tool that writes |

**Why a cursor and not `OFFSET`.** `OFFSET 2000` makes the database walk and discard 2,000 rows on every call, and if an order is inserted meanwhile the next page silently repeats or skips a row. The cursor is the last row's `(order_date, order_id)`, and the query asks for everything strictly before that pair: stable, and the same speed on page 1 and page 100. The page asks for `limit + 1` rows, which is how it knows another page exists without a second `COUNT` over the table.

**Why summaries.** Twelve months of totals is a few hundred tokens; the orders behind them would be tens of thousands. Context budgeting is a design constraint, not an afterthought.

**`create_order`** runs inside the same `forTenant` transaction, so the order and all its lines land together or not at all. It copies the product's current `list_price` into `order_items.unit_price` — the copy on purpose from step 05. Its annotations are `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`: it adds data, removes none, and calling it twice records two orders, so the host asks before running it.

Step 05's `compare_designs` is **gone**. It read `staging.flat_sales`, a table with no `org_id`. A production tool has no business reading a table that cannot be scoped to a company.

## A design bug the clients found

`create_order` first took a required `customerEmail`. In both Claude and ChatGPT the order was never recorded: each model stopped and asked for the email instead.

Claude said it plainly: *"`create_order` needs Karachi Foods' email address and none of my tools show it. The customer list I can see has names and cities only, and I won't guess an email on a real order."*

It was right, and the fault was mine. No tool returns customer emails: `get_sales_summary` by customer and `top_customers` return the name and city. The input a tool demands must be something the model can actually obtain from the other tools, or the tool cannot be used at all. Two careful models both refused rather than inventing an address, which is the behaviour the tool descriptions and annotations are meant to produce, but they were refusing a tool that could never have worked.

The field is now `customer`, and it accepts **a name or an email**. A name is what a person actually says, and `UNIQUE (org_id, email)` plus a unique name per company makes it unambiguous; if two customers ever did match, the tool says so and asks for the email instead of guessing.

The lesson generalises: **check that every required input is reachable from your own read tools** before shipping a write tool.

## Identical errors

`create_order` returns exactly the same message whether a customer email does not exist anywhere or belongs to another company. A different message would answer a question the caller is not allowed to ask: *does this customer exist somewhere else?* The data matrix compares the two messages and requires them to match.

## The data matrix, and three bugs planted on purpose

`npm test` runs two suites. **22 tests, all passing.**

`test/node/data-matrix.test.ts` acts as one company against every table and every route:

- Each of the five tables: company A sees its own rows and none of company B's.
- No company set: **every table returns zero rows**.
- A company that does not exist: zero rows.
- Inserting a row owned by the other company: refused in all five tables.
- Updating or deleting the other company's rows: zero rows affected, and B's data is untouched.
- Moving one's own row to the other company: refused by `WITH CHECK`.
- Every table has RLS **enabled and forced**; every policy has both `USING` and `WITH CHECK`.
- No `SECURITY DEFINER` function, and no view that is not `security_invoker`.
- The connector role has neither `SUPERUSER` nor `BYPASSRLS`, cannot change the schema, cannot `TRUNCATE`, and cannot read `staging`.

`test/node/planted-bugs.test.ts` introduces each mistake, confirms the matrix sees the leak, then removes it and confirms the check passes again:

| Planted bug | What the matrix saw |
| --- | --- |
| A query with no company filter, with the policy switched off | Company A's query returned company B's row |
| A policy with `WITH CHECK (true)` | Company A successfully wrote a row owned by company B |
| A query outside `forTenant` | With the policy on: **zero rows** (failing closed). With it off: every company's rows |

**One thing worth correcting from the brief.** Leaving `WITH CHECK` out of a policy is *not* a hole: Postgres then reuses the `USING` expression to check writes as well. The real mistake is a `WITH CHECK` that is permissive, so that is what is planted.

The two database test files run one at a time (`fileParallelism: false`). They share one database, and the planted-bug suite switches a policy off for a moment; run in parallel, it made the data matrix fail for a reason that was not a real leak. That was a genuine false positive during development, and it is worth knowing that a security test suite can lie to you if it shares state.

## Run it locally

```powershell
npm install
copy .dev.vars.example .dev.vars    # then fill in your own values
npm run migrate                     # the dev branch
npm run create:role                 # the least-privilege role, and its local URL
npm run check:rls                   # see the policies working
npm test
npm run dev
```

## Deploy

```powershell
npm run migrate:prod
npm run create:role -- prod
npx wrangler hyperdrive create learn-mcp-step-06 --connection-string="<prod connector url>" --caching-disabled
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

Deployed on 2026-11-29 (version `033e2314-2ad6-4f33-8ada-254daa3a4bb9`), with bindings `DB` (D1), `HYPERDRIVE` and `BETTER_AUTH_URL`. Live check: `/mcp` without a token returns 401 with the right `resource_metadata` URL, and `/login` returns 200.

**Each step needs its own auth database and its own `BETTER_AUTH_SECRET`**, the lesson from step 05: Better Auth encrypts the token-signing private key in `jwks` with that secret. This step uses `learn-mcp-step-06-auth`, and its JWKS key id differs from step 05's, which is the quickest way to confirm they are properly separate.

## Prompts to try in Claude and ChatGPT

1. "Show me my most recent orders." → `list_orders`
2. "Show me the next page." → `list_orders` with the cursor
3. "Which customers spent the most?" → `get_sales_summary` by customer
4. "What did I sell in the first half of 2026, by month?" → `get_sales_summary` by month with a date range
5. "Record an order for Karachi Foods on 2026-12-01: 10 Thermal Receipt Rolls 80mm." → `create_order` (the client should ask before writing)

## Results in clients

Both clients use the live URL above, added as a custom connector named **Stockroom Step 06**.

Both clients use the live URL above, added as a custom connector named **Stockroom Step 06**.

| Client | Paged through orders | Created an order | Screenshots |
| --- | --- | --- | --- |
| Claude | Yes. `list_orders` returned the 10 newest orders, and "Show me the next page" called it again with the cursor `2026-06-26\|235`, visible in the tool-call line. Claude also noticed the June-to-November gap in the data on its own. | Yes, after the fix: `create_order` saved **ORD-20261128-9984** for Karachi Foods, one line, 10 × Thermal Receipt Rolls 80mm, total 1800 (10 × the 180 list price). | `claude.png` (second page with the cursor), `claude-2.png` (first page), `claude-3.png` (the refusal that found the bug), `claude-4.png` (the order created) |
| ChatGPT | Yes, through `get_sales_summary`. | Yes, after the fix: `create_order` saved **ORD-20261128-8593** for Karachi Foods, 10 × Thermal Receipt Rolls 80mm, total Rs. 1,800. | `chatgpt.png` (the order created), `chatgpt-2.png` (`get_sales_summary` by customer: Lahore Traders top with Rs. 1,869,078 across 49 orders) |

### On the write confirmation

`create_order` carries `readOnlyHint: false`, so the host *may* ask before running it. In the successful run Claude did not prompt, because this connector was already set to allow its tools in that chat (the earlier refusal and the retry had been approved). The annotation is a hint; the host decides, and a host is free to remember an earlier "allow". A server must never rely on the client to confirm a write; the hard confirmation, sealed and bound to the caller, is built with elicitation in step 16.
