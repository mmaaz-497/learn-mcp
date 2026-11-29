# Tenancy decision record: Stockroom sales server (step 07)

**Status:** decided, 2026-11-29. **Results of the cross-tenant suite:** at the end of this file, filled in once the suite runs.

## The problem

Stockroom is signing many small distributors on a shared plan, and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve all of them, and no company may ever see, change or learn about another's data.

Steps 4 to 6 already give us three guards: the company comes from the verified token, every business row carries `org_id`, and row-level security (RLS) is forced on every business table. This record decides how far to go beyond that, and for which customers.

## The three isolation models

| | **Shared tables + RLS** (pool) | **Schema per company** (bridge) | **Database per company** (silo) |
| --- | --- | --- | --- |
| How a company is kept apart | Every row has `org_id`; a forced policy filters every query to `app.tenant_id`, set per transaction | The connection's `search_path` picks the company's schema | The connection's target picks the company's database (on Neon: a database, or a whole project) |
| Isolation | Strong *if* the policy and roles are right; one missing policy or one `BYPASSRLS` role exposes everyone | A forgotten `WHERE` cannot cross companies, but a wrong `search_path` on a pooled connection can | Strongest. A bug in a query cannot reach another company's data, because it isn't on that connection |
| Cost | Lowest: one database, one compute | Low, but no saving over many databases on Neon | One database each; a Neon project each adds its own compute (scale-to-zero keeps idle ones cheap) |
| Migrations | Run once | Run once per schema; thousands of schemas strain the catalog | Run once per database, and must be looped and tracked |
| Noisy neighbours | One heavy company slows the shared tables for all | Same compute, same problem | A project per company has its own compute, so a spike stays with its owner. A database in a shared project still shares compute |
| Backups and restore | One restore point for everyone; restoring one company means extracting its rows | Same, per schema | Per company: a project can be restored to a point in time without touching anyone else |
| Compliance and residency | Hard to show an auditor one company's data alone; one region for all | Same | A project can live in the region the client requires, and its data can be exported or deleted whole |

What the sources say:

- **The book (lesson 19.7)** starts every company in shared tables and moves one out only for a written reason, such as data residency, size or a separate backup schedule. The application decides which company a request is for; the database never does.
- **Neon's multitenancy guide** recommends a **project per tenant** when you do isolate, for its own compute, region and point-in-time restore. It generally advises against schema per tenant on Neon, because it saves no operating cost over separate databases and complicates restores.

## The decision

1. **Shared tables with forced RLS is the default tier (`shared`).** Every new company starts here. It is what steps 5 and 6 built and tested, it costs nothing per company, and migrations run once.
2. **A dedicated Neon database is the `enterprise` tier.** It is for a company with a written reason: a contract that requires its own database, residency, or a separate backup schedule. The large retailer is the first one.
3. **No schema-per-company tier.** On Neon it has the costs of separate databases without their restore and compute benefits, and it adds a pooled-connection risk (`search_path`) that the other two models don't have.

### Where the dedicated database lives

- **For a real enterprise client:** its own Neon project, in the region it requires, so it gets its own compute, its own point-in-time restore and a clean export or deletion. This is Neon's recommendation.
- **In this bootcamp:** a second database, `stockroom_enterprise`, inside this step's Neon branch (`step-07`, and `step-07-dev` for local work). It branches with each later step like everything else, needs no new account or plan, and costs nothing extra. It shares compute with the shared database, so it proves *data* isolation and routing, not noisy-neighbour isolation.

Moving the enterprise company to its own project later changes one Hyperdrive config's connection string and nothing in the code. The tenant router only knows "which Hyperdrive binding", never where that binding points.

### The tenant catalog

The router has to know a company's tier **before** it can pick a database, so the catalog cannot live inside a database it chooses. It lives in **D1**, in a small `tenant` table (`org_id`, `tier`, `db_binding`) next to Better Auth's `organization` and `member` tables, for two reasons:

- It is identity and routing data about the company, not business data. No sales row goes in D1.
- It is read in **the same query** that already re-checks membership and role on every request, so routing costs no extra round trip.

A company with no `tenant` row is treated as `shared`. A company whose `db_binding` names a binding the Worker doesn't have is refused, not sent to the shared database: the router fails closed.

### What stays the same on both tiers

- The enterprise database gets **exactly the same numbered migrations**, including `0005_row_level_security.sql`, and the same least-privilege `stockroom_connector` role. RLS stays on inside a dedicated database, because it costs nothing and is a second wall if a row is ever loaded with the wrong `org_id`.
- Every query still runs inside `forTenant()`, with the company set for one transaction.
- Hyperdrive query caching stays **off** for both configs (book lesson 19.9).
- Tools never know which tier they use: they receive a database client from the router.

## Where the server touches company data, and how each gets the tenant context

The tenant context `{ orgId, userId, role, tier }` is resolved once per request in `src/index.ts`, from the verified token (`sub`, `org_id`) plus a fresh read of `member` and `tenant` in D1. Nothing below takes a company or user ID as tool input.

| Place | Today (step 06) | Step 07 |
| --- | --- | --- |
| Choosing the company at connect time | `src/auth.ts` puts the user's **first** company in the token | A company picker after sign-in for anyone in more than one company. The chosen company becomes the token's `org_id` for the token's whole life |
| Membership and role | Re-read from D1 `member` on every request | Same, plus `tier` and `db_binding` in the same query |
| `list_orders`, `get_sales_summary`, `list_customers`, `create_order`, `answer_business_question`, `describe_schema` | `forTenant(sql, orgId, …)` on the one shared Hyperdrive | `forTenant(db, orgId, …)` on the client the router returns for this tenant |
| `list_orders` cursor | `date\|id`, not tied to a company | Stamped with the company, and refused if it comes back under a different company (lesson 18.12) |
| `list_company_members` | D1 `member` filtered by the token's `orgId`; admin only | Unchanged |
| Company settings (new) | — | `sales.company_settings` in the tenant's own database, under RLS, cached in KV at `org:<orgId>:settings` and cleared on update |
| `list_my_companies`, `invite_member`, `remove_member` (new) | — | D1 through Better Auth's organization plugin, scoped to the token's company; invite and remove are admin only |
| Resources and prompts | None registered since step 05 (the notes left with KV) | None. The suite checks that `resources/list` and `prompts/list` stay empty, so nothing can be read by URI |
| KV | Not used | Settings cache only, always through `tenantKey(ctx, …)` |
| Logs | Workers observability only, no tenant fields | Nothing new here; structured per-call logs with company and user come with OpenTelemetry in step 17 |
| Later steps | — | `tenantKey()`, `tenantObjectName()` and `TenantEnvelope` are ready for Durable Objects (11), Queues (12), Workflows (13), Tasks (14) and Events (15) |

## How we will prove it

One suite in `tests/tenancy/`, run by `npm test`, with two companies: **Alpha** (shared tier) and **Beacon** (enterprise tier). Acting as one company, each test tries to reach the other, and passes only if the attempt fails:

1. An order ID that belongs to the other company is not found, with the same message as an ID that doesn't exist.
2. A query with its `WHERE org_id` removed still returns only the caller's rows (RLS).
3. Beacon's rows are not in the shared database at all, and Alpha's are not in Beacon's.
4. A KV key built for one company can never equal one built for another.
5. A tool argument that names another company (`org_id: "<other>"`) changes nothing: no input schema has such a field, so it is dropped, and the result is still the caller's own data.
6. A token whose company the user is not a member of is refused (403).
7. A removed member is refused on their next call; a demoted admin is refused an admin tool.
8. A cursor from one company is refused under the other.

### Per-company sign-on (SSO): not built

The step's SSO instruction is optional, and it is not built here. Linking a company's own OIDC provider needs a real identity provider to test against, and nothing in this server's behaviour depends on it: a user who signs in through a provider still lands in a company through the same `member` table, and the token still carries one `org_id`. The design leaves room for it — Better Auth's `@better-auth/sso` plugin attaches a provider to an organization — and the company picker already handles someone who belongs to two companies, which is the case SSO makes common.

## Results

`npm test` runs **39 tests in 6 files, all passing** (2026-11-29, against the `step-07-dev` branch and the `stockroom_enterprise` database on it).

| Suite | What it covers |
| --- | --- |
| `test/node/data-matrix.test.ts` | Step 06's matrix, now including `company_settings` in the tables that must have row-level security enabled and forced |
| `test/node/planted-bugs.test.ts` | Step 06's three deliberate bugs, each still caught |
| `test/worker/auth-schema.test.ts` | The committed D1 migrations match what Better Auth needs |
| `tests/tenancy/tenant.test.ts` | The tenant context, the router's choices, the tenant-scoped names, the company-stamped cursor |
| `tests/tenancy/company.test.ts` | The company tools through the real MCP handler: admin-only settings, the KV cache and its invalidation, `remove_member`'s refusals |
| `tests/tenancy/cross-tenant.test.ts` | The cross-tenant suite below |

### The cross-tenant suite

Two companies, one on each tier: **Alpha** (shared tables, row-level security) and **Beacon** (its own `stockroom_enterprise` database through `HYPERDRIVE_ENTERPRISE`). Every attempt below must fail, and does.

| Attempt, as one company against the other | Result |
| --- | --- |
| `list_orders` filtered by the other company's real customer, and by its real product | "No orders match", both directions |
| `get_sales_summary` by customer | Lists only the caller's own customers |
| `create_order` for the other company's real customer | Refused, with a message identical to one for a customer who exists nowhere |
| `org_id` / `orgId` passed as a tool argument | No input schema has such a field, so the answer is unchanged. The company's own id never appears in a reply |
| `resources/list` and `prompts/list` | Both empty: nothing on this server is addressable by a URI or a name a model could guess |
| A `SELECT` with its `org_id` condition removed | Only the caller's rows (row-level security) |
| The same query with no company set | Zero rows: it fails closed |
| The other company's id set against the shared database, and against the dedicated one | Zero rows both ways, and `current_database()` confirms the two really are different databases |
| An `INSERT` naming the other company as `org_id`, on either tier | Refused by the policy's `WITH CHECK` |

Two checks that belong to the tenant context rather than the data: a removed member's next request resolves to no tenant at all, and a demoted admin's role is read fresh, so neither waits for a token to expire. Both are in `tests/tenancy/tenant.test.ts`.

### What the suite does not cover

- **Noisy neighbours.** Both databases live in one Neon branch and share its compute, so the dedicated tier proves data isolation and routing, not isolation from another company's load. A real enterprise client would get its own Neon project (see the decision above).
- **Tokens.** The tool tests build the tenant context the way `src/index.ts` does after a token is verified, and skip the verification itself. What a forged or expired token does is Better Auth's `requireMcpAuth`, tested in step 04.
- **The sample data in the dedicated database.** The numbered migrations put step 05's `demo` rows into every database they run on. `npm run seed:company -- <org-id> --enterprise` removes them when a real company is loaded there, and proves none is left; until then the dedicated database still holds that copy.
- **Rows left behind by a company that moves tier.** Nothing stops a company's old rows from staying in the database it used to be on. They are unreachable — its requests go to the other database, and the policy hides them from everyone else — but a tier change should still be followed by deleting them by company and proving none remain, the way `seed:company --enterprise` does. This happened on the production branch while loading the enterprise company, and is written up in [NOTES.md](NOTES.md).

### The state of the production branch

Checked as the owner, which bypasses every policy, after both companies were loaded:

| Database | Companies present |
| --- | --- |
| `neondb` (shared) | the shared-tier company, `demo`, and three companies from steps 05 and 06 that came with the branch and exist in no auth database here |
| `stockroom_enterprise` | the enterprise company, and nothing else |
