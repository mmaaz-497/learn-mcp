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
| Evals | — | ⏸ no OpenAI credit (as in step 17); the CI job says "skipped" instead of passing silently |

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
- [ ] GitHub: secrets (see the workflow header) and the `staging` and `production` environments, with me as required reviewer on `production`; then a green run, screenshot `ci.png`
- [x] Practice rollback, logged in RELEASE.md
- [ ] Cross-client test plan in claude.ai, Claude Desktop and ChatGPT; `claude.png`, `chatgpt.png`
- [ ] Project defence video (milestone step) and its link here
- [ ] Commit, tag `step-18-done`, push, update the form
