# Step 18 notes: deploying and testing

**Live `/mcp` URL (production):** https://learn-mcp-step-18.maaz-mcp.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.maaz-mcp.workers.dev/mcp

How a release goes out and how to undo it: [RELEASE.md](RELEASE.md).
The cross-client checklist: [TEST-PLAN.md](TEST-PLAN.md). What changed: [CHANGELOG.md](CHANGELOG.md).

## What changed from step 17

| Area | Step 17 | Step 18 |
| --- | --- | --- |
| Environments | one Worker | **dev** (local), **staging** and **production** in one `wrangler.jsonc`, each with its own D1, Neon branch, Hyperdrive pair, KV, four queues, Workflow, rate-limit namespaces and secrets |
| Bare `wrangler deploy` | deployed production | **fails on purpose**: the top level has `local-dev-only` ids, so only `npm run deploy:staging` / `deploy:production` reach real resources |
| Queue routing | exact names (`events-step-17`) | by name shape (`events-*`, `*-dlq`), because each environment's queues have different names |
| Scripts | dev or `prod` | dev, `staging` or `prod` (`npm run migrate:staging`, `create:role -- staging`, `seed:company -- <id> --staging`) |
| CI | tests on every push | `.github/workflows/step-18-release.yml`: tests on every push → staging on merge to main → cross-tenant suite + smoke + evals **against staging** → manual approval → production → smoke → automatic rollback on failure |
| Eval gate | all-or-nothing exit code | `EVAL_MIN_PASS_RATE` (0.9 by default) |
| Tests | step 17's suites | the same, **plus 4** in `tests/release/environments.test.ts`: no shared data home between staging and production, every binding present with a real id, queues routable, dev ids local-only) |
| New packages | — | none |
| Neon migrations | none | none |

## Decisions

**Staging's Neon branch comes from `dev`, not from production.** Copying
production would put real customers' rows in staging. Staging holds only test
companies, so "no tenant data shared between environments" holds by
construction, not by cleanup.

**Custom domain: not used.** The account has no domain on Cloudflare. The
config shows where the `routes` entry goes (`wrangler.jsonc`, env.production).

**Neon migrations stay out of CI.** They need the owner role (`BYPASSRLS`),
which should not sit in GitHub secrets. They are run by hand before a release
and must be additive, which is also what makes a code-only rollback safe.

**The connector role's password is shared by the three Neon branches.** Branches
copy roles, so `stockroom_connector` arrives with the same password. Each
environment still has its own Hyperdrive config and its own app secrets
(`BETTER_AUTH_SECRET`, `CONFIRM_SECRET`). Rotating the password per branch is a
known follow-up.

## Resources

| Resource | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging`, version `6e51583f` | `learn-mcp-step-18`, live version `c440907f` (after the practice rollback) |
| D1 | `learn-mcp-step-18-staging-auth` (migrations applied) | `learn-mcp-step-18-auth` (migrations applied) |
| KV | `ef7af0e2…` | `817e2d9f…` |
| Queues | `order-imports-step-18-staging`, `events-step-18-staging`, each + `-dlq` | `order-imports-step-18`, `events-step-18`, each + `-dlq` |
| Workflow | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Neon branch | `step-18-staging` (from `dev`), ep-wandering-base | `step-18` (from `step-17`), ep-bitter-butterfly |
| Hyperdrive | `learn-mcp-step-18-staging` `58176e98…`, `-enterprise` `530cb58c…` | `learn-mcp-step-18` `459d88a3…`, `-enterprise` `c8f3ab61…` |
| | all four checked with `wrangler hyperdrive list`: right host, right database, connector role, caching disabled | |
| Secrets | `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`: new random values | the same two names, **different** new random values |
| Eval company (seeded, 244 orders) | `gc1dogFzYvM91HKBo9v6nUr1GI7tI3Vh` | `2XVAqPcoYQatBtwwikuoUUtlIcl2ZOEb` |
| Client companies (seeded, 244 orders each) | — | `b5S7z6osRIl8bSsrGFKMqt3TLnC48KIp` (signed up 07:38) and `AZeilKPGvMXequB0YZ0w3YoslPd77dIB` (07:39), one per client, 2026-12-06 |

Freed to stay on the Free plan (2026-12-05, with my yes): D1 of steps 10 and 11,
Hyperdrive pairs of steps 13 and 14. Those steps are no longer live.

## Which branch is which

The two Neon hosts came back unlabelled, so they were checked, not assumed: as
the connector role with `app.tenant_id` set to a step 17 client company,
ep-bitter-butterfly had **244** orders (copied from step-17, so production) and
ep-wandering-base had **0** (copied from `dev`, so staging).

The production enterprise database arrived **empty** (step 17 had already
offboarded its company), so no offboard was needed. Staging's holds `dev`'s
test companies, which is what staging is for.

## Results

| Check | Where | Result |
| --- | --- | --- |
| Type-check | local | ✅ |
| Environment config test | local | ✅ 4 / 4 |
| Workers suites (MCP, cross-tenant, security, observability) | local, `dev` branch | ✅ 11 files (one run before the Hyperdrive ids existed, so the config test was the only failure, as designed) |
| **Cross-tenant suite against staging** | local, `step-18-staging` branch | ✅ **8 files, 35 tests** |
| Smoke over OAuth + MCP | deployed staging | ✅ 4 / 4 tools |
| Smoke over OAuth + MCP | deployed production | ✅ 4 / 4 tools |
| Practice rollback | production | ✅ 18 s, smoke 4 / 4 after (logged in RELEASE.md) |
| **CI release run** (commit `b452895`) | GitHub Actions | ✅ test → deploy-staging → verify-staging → **approved** → deploy-production, all green. Live after it: staging `2716c969`, production `a5b426e1`, both with message "CI b452895" |
| Evals | — | ⏸ no OpenAI credit (as in step 17); the CI job says "skipped" instead of passing silently |

## In the clients (production, 2026-12-06)

Each client signed up a new user (step 18 has its own D1), each in its own
company, both seeded with 244 demo orders. Checked against `sales.audit_log`
in production, not only on screen:

| Client | Company | Tools seen in `sales.audit_log` |
| --- | --- | --- |
| Claude | `b5S7z6os…` | `list_orders` (orders table widget), `get_company_settings`, `get_sales_summary` (sales chart widget), `list_customers`, `find_products` ×2, `create_order` → ORD-20261206-1392, `view_draft`; all `ok` |
| ChatGPT | `AZeilKPG…` | `list_orders`, `get_sales_summary`, `list_customers`, `open_order_form`, `add_to_draft`, `create_order`, `clear_draft` → **`confirm_asked`** |

Claude's second draft test (08:10 to 08:14): `add_to_draft`, then
`clear_draft` four times: `confirm_asked`, one `error`, `confirm_asked`
twice more, and `ok` only after the user said yes. The draft was never
cleared without a confirmation. The one `error` is a confirmation call the
server refused; the log line carries no reason (by design: no arguments or
messages in logs), and the user simply asked again.

Each company holds exactly **one** order dated 2026-12-06: its own. Claude's
order is in Claude's company only, and ChatGPT's in ChatGPT's only.
Details per prompt are in [TEST-PLAN.md](TEST-PLAN.md).

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude calling `list_orders` on Stockroom step 18 (production), with the orders table widget |
| `claude-sales-chart.png` | Claude, `get_sales_summary` with the sales chart widget |
| `chatgpt.png` | ChatGPT calling `list_orders` on the same production server, same widget |
| `chatgpt-order-form.png` | ChatGPT, the order form widget after saving ORD-20261206-8127 |
| `chatgpt-clear-draft-confirm.png` | ChatGPT asking for confirmation before `clear_draft` |
| `ci.png` | _to add_: the green `step-18 release` run on `b452895` |

## Findings

**Queues hard-coded by name would have broken staging silently.** The
consumer routed `events-step-17` by exact name; with environments the names
differ, and staging's events would have gone to the import handler with no
error. Now routed by name shape, and the config test checks the shape.

**The newest compatibility date the toolchain knows is 2026-12-04.** With
2026-12-05 (the day the step was created) the Workers runtime refused to start
the tests. The date is set to 2026-12-04, with the reason in `wrangler.jsonc`.

**A fresh eval user has an empty company, and an empty `list_orders` is an
error.** The first smoke on staging failed 3 / 4 for that reason only. Seeding
the eval company fixed it, and the CI smoke now needs the seeded user's
credentials as secrets (`STAGING_EVAL_USER_*`, `PROD_EVAL_USER_*`).

## Still to do

- [x] Neon branches, Hyperdrive, secrets, deploy (staging and production)
- [x] GitHub: secrets, `staging` and `production` environments (me as required reviewer), green run on `b452895`
- [x] Practice rollback, logged in RELEASE.md
- [x] Cross-client tests in Claude and ChatGPT on production (sections 1 and 2 of TEST-PLAN.md, checked in `sales.audit_log`); `claude.png`, `chatgpt.png` and three more saved
- [ ] Save the green run as `ci.png`
- [ ] Claude Desktop pass, and test 5.1 on screen (ChatGPT listing orders after Claude's order); the database already shows each company holds only its own order
- [ ] **Project defence video: not recorded.** Step 18 is a milestone, and the defence is pass or fail (SUBMITTING.md section 10), so this step does not pass until it is recorded and linked here
- [ ] Commit, tag `step-18-done`, push, update the form
