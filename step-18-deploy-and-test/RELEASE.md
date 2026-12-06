# Release checklist (step 18)

How Stockroom's sales server goes from a commit to production, and how to undo
it. CI (`.github/workflows/step-18-release.yml`) does most of it; the boxes
below are what a person checks.

| Environment | Worker | URL | Neon branch | D1 |
| --- | --- | --- | --- | --- |
| dev | (local) | `http://localhost:8787/mcp` | `dev` | local |
| staging | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.maaz-mcp.workers.dev/mcp` | `step-18-staging` (from `dev`) | `learn-mcp-step-18-staging-auth` |
| production | `learn-mcp-step-18` | `https://learn-mcp-step-18.maaz-mcp.workers.dev/mcp` | `step-18` (from `step-17`) | `learn-mcp-step-18-auth` |

## 1. Versioning and changelog

- [ ] Bump `version` in `package.json` (semver: a new tool or field is **minor**, a fix is **patch**, a renamed or removed tool is **major**, because clients and saved prompts depend on tool names).
- [ ] Bump the same number in `new McpServer({ name, version })` in `src/server.ts`.
- [ ] Add a line to `CHANGELOG.md`: version, date, what changed **for the user**, and any migration.
- [ ] The commit message names the version, so the Worker version in Cloudflare (`--message "CI <sha>"`) leads back to it.

## 2. Before merging to main

- [ ] CI green on the branch: type-check, environment config test, all Workers-runtime suites (cross-tenant included).
- [ ] A Neon migration? Run it on staging by hand first: `npm run migrate:staging`. Migrations must be **additive** (new column nullable or with a default, never a rename or drop in the same release), so the previous Worker version still works on the new schema. That is what makes a rollback safe.
- [ ] A new secret? Set it in BOTH environments first: `npx wrangler secret put NAME --env staging`, then `--env production`. Never the same value in both.

## 3. Staging (automatic on merge to main)

CI: D1 migrations → deploy staging → **release gate**:

- [ ] Cross-tenant suite against the staging branch passed.
- [ ] Smoke test (four read-only tools over OAuth + MCP) passed on deployed staging.
- [ ] Evals passed at ≥ 90 %, or the job says **skipped** (no OpenAI key) and you ran the manual pass in `evals/results.md` instead.
- [ ] Spot check in one client on the staging URL: the changed tool, end to end.

## 4. Production

Pick one:

**A. Normal release (CI).** Approve the `production` environment in the Actions run. CI runs D1 migrations, deploys, smoke-tests production and **rolls back by itself** if the smoke fails.

**B. Gradual rollout (by hand), for a risky change.**

```powershell
npm run migrate:prod                     # only if there is a Neon migration
npm run release:upload                   # uploads a new version, serves 0 % of traffic
npx wrangler versions deploy --env production
#   choose the new version at 10 %, the current one at 90 %
#   watch for 15 minutes (section 5), then run it again at 100 %
```

- [ ] After deploying: `npm run smoke` with `EVAL_SERVER_URL` unset (it targets production).
- [ ] Run `TEST-PLAN.md` in claude.ai, Claude Desktop and ChatGPT (at least sections 1, 2 and 5 for a minor release; all of it for a major one).

## 5. What to watch after a release (first 30 minutes)

| Where | What | Bad sign |
| --- | --- | --- |
| Workers Logs, `event = tool.call` | `outcome` per tool | any `outcome = error` that was not there before; a new `errorType` |
| Workers Logs | `durationMs` per tool | p95 clearly above the last release's (compare in the query builder) |
| Metrics tab of `learn-mcp-step-18` | requests, errors, CPU time | error rate above 1 %, CPU time jump |
| Traces | `db.transaction`, `hyperdrive_connect` | spans much longer than before: a slow query or a cold connection pool |
| Queues dashboard | the `-dlq` queues | anything arriving in a dead-letter queue |
| `npm run tail:production` | live lines | `auth` errors right after deploy: secrets or `BETTER_AUTH_URL` wrong |

If any of these turns bad and the cause is not obvious in 10 minutes: **roll back first, investigate second.**

## 6. Rollback

```powershell
npm run release:list                     # find the version that was live before
npm run rollback:production              # back to the previous version (asks for a reason)
# or a specific one:
npx wrangler rollback <version-id> --env production --message "why"
```

- A rollback swaps **code only**. D1, Neon, KV, queues and secrets stay as they are, which is why migrations are additive (section 2).
- A gradual rollout in progress: `npx wrangler versions deploy --env production` and put the old version back at 100 %.
- After a rollback: smoke test, note it in `CHANGELOG.md`, and open an issue in the fork for the fix.

## Practice rollback log

| Date | From version | To version | Command | Time to recover | Smoke after |
| --- | --- | --- | --- | --- | --- |
| 2026-12-06 | `835f8dbd` (practice release, same code) | `c440907f` (the live version before it) | `npx wrangler rollback c440907f-… --env production --message "practice rollback, step 18" --yes` | 18 s | ✅ 4 / 4 tools |
