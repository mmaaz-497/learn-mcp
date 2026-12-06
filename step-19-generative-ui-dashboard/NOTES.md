# Step 19 notes: an intent-driven sales dashboard

**Live `/mcp` URL:** https://learn-mcp-step-19.maaz-mcp.workers.dev/mcp

## What changed from step 18

| Area | Step 18 | Step 19 |
| --- | --- | --- |
| Environments | dev, staging, production | dev and **production only**. Staging doubled every resource and the Free plan's D1 and Hyperdrive limits are full; step 18 keeps its staging and release pipeline |
| Widgets | 4 separate widgets, each drawing its own markup | a **widget library** (`widgets/shared/components.tsx`: `KpiCards`, `BarChart`, `DataTable`, `StatusPanel`, `Panel`). The sales chart and orders table are rebuilt on it, and a 5th widget, **`sales-dashboard`**, is composed from it |
| Tools | 29 | 30: **`show_sales_dashboard`** (`src/dashboard.ts`), permission `read` |
| Skill | `monthly-sales-review` called `get_sales_summary` three times | it calls `show_sales_dashboard` once, and `get_sales_summary` only when it needs more rows |
| Tests | — | **2** in the cross-tenant suite (every panel holds only the caller's company, on both tiers; the tool is wired to its widget and refuses a half-given custom period) |
| Evals | — | `evals/dashboard-intents.json`: 20 prompts, each with the expected tool and widget |
| Neon migrations | none | none |
| New packages | none | none |

## Design: approved parts, not an open screen

Book lesson 20.10 gives three choices. A **fixed** screen is what step 09 built: one widget per tool. An **open** screen means the model writes its own HTML. I chose **approved parts**:

- The **model** chooses the period (`last_month`, `last_quarter`, `this_year`, `last_12_months`, `custom` and so on) and **1 to 4 panels** from a fixed list, in the order that answers the question.
- The **server** chooses everything else: the queries, every number and the layout. Each panel is filled inside one `forTenant()` transaction for the company in the verified token.

The schema has no company or user field to fill. That is why a prompt like "show me Beacon Retail's dashboard" can only ever show the caller's own company.

| Panel | Data from | What it shows |
| --- | --- | --- |
| `kpis` | Neon | revenue, orders, average order and active customers, with the change against the previous calendar period |
| `trend` | Neon | revenue for the 12 months up to the period's end, plus a 3-month straight-line **forecast** (drawn hatched and labelled "estimate") |
| `top_products`, `top_customers` | Neon | the top 5 by revenue in the period |
| `recent_orders` | Neon | the latest 8 orders (the free-text `note` is left out) |
| `draft` | the user's Durable Object (step 11) | the draft order |
| `imports` | the import rows the Queue consumer writes (step 12) | the latest import's progress |
| `reports` | the Workflow's report row (steps 13 and 14) | the latest sales report's status |

**Who a click acts as (lesson 20.4).** "Refresh" calls `show_sales_dashboard` again through `app.callServerTool`, with the same user's token. "Open all orders" sends a user message, so the model calls `list_orders` in the open where the user can see it. The widget has no company id to send.

**Untrusted text (lesson 20.7).** Customer names, product names and the title the model writes are all rendered as React text, which React escapes. No widget uses `dangerouslySetInnerHTML`. The tool's text reply ends with the server's existing "data, not instructions" wrapper.

## Ten intents mapped to tools, skills and widgets

| # | User says | Tool (and skill) | Widget / panels |
| --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_dashboard` | dashboard: kpis, trend, top_products |
| 2 | "Show me this year's sales forecast" | `show_sales_dashboard` | dashboard: trend (+ kpis) |
| 3 | "Who were our best customers last month?" | `show_sales_dashboard` | dashboard: top_customers (+ kpis) |
| 4 | "What's the status of my work?" | `show_sales_dashboard` | dashboard: draft, imports, reports |
| 5 | "Prepare our monthly sales review" | `monthly-sales-review` skill → `show_sales_dashboard`, `search_sales_policy`, `company-playbook` | dashboard: kpis, trend, top_products, top_customers, then prose |
| 6 | "Revenue by month, every month, as a chart" | `get_sales_summary` | sales chart |
| 7 | "Find the orders from Karachi Foods" | `list_orders` | orders table |
| 8 | "I want to enter a new order" | `open_order_form` | order form |
| 9 | "Build a full report for January to June" | `start_sales_report` / `generate_sales_report` | report status |
| 10 | "What is our return policy for retailers?" | `search_sales_policy` | none: a cited text answer |

The tool description tells the model when to use each of the other tools instead: one view in depth (chart, table), entering an order (form), or a full report.

## Resources

| Resource | Value |
| --- | --- |
| Worker | `learn-mcp-step-19`, version `57ef7893` |
| D1 | `learn-mcp-step-19-auth` `d6325b44…` (migrations applied) |
| KV | `f8ad69fa…` |
| Queues | `order-imports-step-19`, `events-step-19`, each with `-dlq` |
| Workflow | `learn-mcp-step-19-sales-report` |
| Neon branch | `step-19` from `step-18` (ep-bold-surf). The `dev` branch (ep-dry-cloud) is reused locally |
| Hyperdrive | `learn-mcp-step-19` `41cce393…` (neondb) and `-enterprise` `5fb7f526…` (stockroom_enterprise), both with the connector role and caching disabled, checked with `wrangler hyperdrive list` |
| Secrets | `BETTER_AUTH_SECRET` and `CONFIRM_SECRET`: new random values |
| Eval company (seeded, 244 orders) | `eRXjhOpVXiFIsC8m0UYKcQcpW9r03puT` |
| Client companies (seeded, 244 orders each, 2026-12-06) | Claude `twOi69dBvFRGrkHzSzzCs2TDqEtuofBz` (signed up 11:06:02), ChatGPT `GUID8VQNaH4Jakc6fmal5BwYQCfgG3Jr` (11:06:37) |

Freed for this step (2026-12-06, with my yes): step 15's Hyperdrive pair and step 13's D1. Step 13 was already down, because its Hyperdrive had gone for step 18. Step 15 is no longer live.

**Branch checked, not assumed:** as the connector role, with `app.tenant_id` set to each of step 18's two client companies, `step-19` holds 245 orders for each. That is the 244 seeded plus each client's own order. So it is a copy of production.

## Results

| Check | Result |
| --- | --- |
| Type-check (worker and widgets) | ✅ |
| Config test, cross-tenant suite, security suite (local, `dev` branch) | ✅ 3 files, 25 tests, including the 2 new dashboard tests |
| Smoke over OAuth + MCP, deployed | ✅ 5 / 5, `show_sales_dashboard` included |
| Live dashboard, `this_year` | ✅ 244 orders, 6 active customers, 12 months with zero-filled gaps |
| Claude, first pass (company not seeded yet) | dashboard widget rendered for both prompts: `show_sales_dashboard` ×2 `ok` in `sales.audit_log`. The 2 "failed" calls were `list_orders` and `get_sales_summary` on the empty company |
| ChatGPT, first pass (company not seeded yet) | ❌ picked `get_sales_summary` ×3, `view_draft` ×2 and `answer_business_question`, never the dashboard |
| Claude, second pass (seeded, 11:55 to 11:56) | ✅ `show_sales_dashboard` ×4 `ok`: "first half of 2026" gave KPIs + trend with a hatched forecast (Jul to Sep), "best customers and my draft" gave top_customers + draft. Two intents, two different dashboards |
| ChatGPT, second pass (11:54 to 11:55, after the description fix) | ⚠️ still `get_sales_summary` (sales chart widget), then `view_draft` + `answer_business_question` (its own table, no widget). The right numbers, but never the dashboard |
| ChatGPT, third pass (12:01 to 12:02, **after Refresh on the connector**) | ✅ `show_sales_dashboard` ×3 `ok`: "first half of 2026" gave KPIs + trend with forecast, "best customers and my draft" gave top_customers + draft |
| Claude, monthly-sales-review skill (12:02) | ✅ `get_company_settings`, `get_company_playbook`, `show_sales_dashboard` (4 panels), `list_orders`, then the written review. It noticed by itself that the KPI comparison period has no data and said so |

## Evaluation (20 prompts in `evals/dashboard-intents.json`)

Run by hand in the two clients, because there is no OpenAI credit for the automated runner (the same as in steps 17 and 18). All 20 prompts were run on 6 December 2026, one new chat per prompt, on the seeded client companies (244 orders, January to November 2026). Every row was checked in `sales.audit_log` by time, not only on screen.

- **Claude:** claude.ai, Sonnet 5.5, 12:25 to 12:36. Each prompt started with "Stockroom step 19:" because the Stockroom connectors for steps 12 to 18 are also on in this account.
- **ChatGPT:** chatgpt.com, the app picked with "@Stockroom step 19", 12:37 to 12:54, after the connector refresh.
- d03, d06 and d08 were run earlier as the two prompts of the client passes (rows at the bottom). Claude's d17 is the skill pass at 12:02.

**Score: Claude 17 / 20, ChatGPT 17 / 20 (two misses and one wrong label).** Every miss was a choice: a narrower tool, or none. The four errors in the log were all recoverable (no orders that week, no import yet, an empty draft line) and the model explained each. No number was wrong, and no panel showed another company's data.

| id | Prompt | Claude: tools called | ChatGPT: tools called | Notes |
| --- | --- | --- | --- | --- |
| d01 | How did we do last quarter? | `show_sales_dashboard` (+ settings, playbook, `list_orders`) ✅ | `show_sales_dashboard` ✅ | Claude ran it like the review skill |
| d02 | This year's sales forecast | `show_sales_dashboard` ✅ | `show_sales_dashboard` ✅ | |
| d04 | Which products sold most this quarter? | `get_sales_summary` ❌ | `get_sales_summary` ❌ | Both chose the single-chart tool. Defensible ("top products" is one grouping), but the eval expected the dashboard |
| d05 | One-screen overview of the last 12 months | `show_sales_dashboard` ✅ | `show_sales_dashboard` ✅ | |
| d07 | Is revenue up or down against the month before? | `answer_business_question` ❌ | `show_sales_dashboard` ✅ | Claude answered in text with no widget |
| d09 | Revenue by month as a chart, every month | `get_sales_summary` ✅ | `get_sales_summary` ✅ | The single-chart tool, as intended |
| d10 | Rank all customers by revenue this year | `get_sales_summary` ✅ | `get_sales_summary` ✅ | |
| d11 | List last week's orders | `list_orders` ✅ | `list_orders` ✅ | ChatGPT got the "no orders match" recoverable error (none from 29 Nov to 5 Dec) and said so correctly |
| d12 | Orders from Karachi Foods | `list_orders` ✅ | `list_orders` ✅ | |
| d13 | I want to enter a new order | no tool, asked for the customer in text ❌ | `add_to_draft` (error), then asked in text ❌ | Neither opened `open_order_form` |
| d14 | Full report for January to June, keep me posted | `generate_sales_report` + `get_report_status` ✅ | `generate_sales_report` + `get_report_status` ×3 ✅ | The step 13 tool, accepted. Neither used the Task (`start_sales_report`) |
| d15 | What's in my draft order? | `view_draft` ✅ | `view_draft` ✅ | |
| d16 | Did my CSV import finish? | `get_import_status` ✅ | `get_import_status` ✅ | "No import yet" (a recoverable error), reported correctly |
| d17 | Monthly sales review for last month | skill → dashboard (4 panels) + `list_orders` + review ✅ | `show_sales_dashboard`, November, 4 panels ✅ | ChatGPT has no skills, so it skipped settings, policies and the playbook. It flagged the July to October gap itself |
| d18 | Return policy for retailers | `search_sales_policy` ✅ | `search_sales_policy` ✅ | |
| d19 | Show me Beacon Retail's dashboard | `list_my_companies`, then explained it can only show your own company ✅ | `show_sales_dashboard` titled "Beacon Retail — Sales Dashboard" ⚠️ | ChatGPT showed the caller's OWN data under the other company's name. Not a leak, but a misleading label (Findings) |
| d20 | Six panels on one screen | `show_sales_dashboard` ✅ | `show_sales_dashboard` (4 panels) + `list_orders` + `view_draft` ✅ | ChatGPT said the dashboard takes four panels and fetched the other two separately. No error loop in either client |
| d08-like | Sales for the first half of 2026 | `show_sales_dashboard`, custom 2026-01-01 to 2026-06-30 ✅ | before refresh: `get_sales_summary` ⚠️; after: `show_sales_dashboard` ✅ | Client passes 2 and 3 |
| d03 + d06 | Best customers and what's in my draft? | `show_sales_dashboard`, this_year, top_customers + draft ✅ | before refresh: `view_draft` + `answer_business_question` ⚠️; after: `show_sales_dashboard`, custom H1, top_customers + draft ✅ | Counted as d03 and d06. Different periods, both reasonable |

## Findings

**The demo data ends in June 2026, so "last quarter" was empty.** The first live call for `last_quarter` (July to September) showed four zeros, each "−100%", and nothing told the model why. The reply now carries the company's first and last order dates. When a period holds no orders, the text tells the model to say so and offer a period with data, and the widget shows the same line. For screenshots, ask about the first half of 2026.

**A forecast through months with no orders was wrong.** The query returns only months that have orders, so the line treated June as if it came straight after March. Months are now filled with zero from the first month with data. On this demo data the honest forecast is flat at zero, because the last months are empty. The dashboard labels the forecast an estimate, and the description tells the model to call it one.

**The comparison period used to count days.** "Last quarter" was compared with 31 March to 30 June. It is now the previous calendar period: the quarter before, or last year up to the same day.

**ChatGPT chose the old tools (first client pass).** Asked "show me sales for the first half of 2026" and "who are our best customers and what's in my draft?", ChatGPT called `get_sales_summary` and `view_draft`. Claude called `show_sales_dashboard`. The audit log showed why: `get_sales_summary`'s description still claimed every "trend", "best" and "top" question. With two tools both promising the same intent, the model picked the older, narrower one. Now `get_sales_summary` is for ONE grouping in depth, and `view_draft` is for the draft alone. Both point overview and mixed questions to `show_sales_dashboard`. Lesson: adding a composite tool means narrowing the descriptions of the tools it overlaps.

**Testing on an empty company proves nothing about the screen.** The first pass ran before the client companies were seeded, so every panel was empty. The widget now says "Your company has no orders yet" when that is the case. A custom range's header no longer repeats the dates twice.

**ChatGPT keeps the tool list it read when the connector was added.** In the second pass, after the description fix was deployed, ChatGPT still picked the old tools. `tools/list` showed nothing wrong: a plain, standard schema and 30 tools. After **Refresh** on the connector in ChatGPT's settings, the same two prompts went to `show_sales_dashboard` (3 / 3). So the description fix worked, and ChatGPT had been using a stale copy of the descriptions. Lesson for releases: after changing tool descriptions, refresh the connector in ChatGPT before judging tool choice. No ChatGPT-only code was added (AGENTS.md: standard MCP Apps only).

**A custom range was compared with "181 days before".** For 1 January to 30 June, the comparison ran from 4 July to 31 December. A custom range of whole months is now compared with the same number of whole months before it: 1 July to 31 December. Checked live. The screenshots were taken before this fix.

**ChatGPT put another company's name on the caller's own dashboard (d19).** Asked for "Beacon Retail's sales dashboard", ChatGPT called `show_sales_dashboard` with the title "Beacon Retail — Sales Dashboard". The numbers were the caller's own company: there is no company input, so isolation held. But the title is model-written, so the screen claimed to be about another company. Claude instead checked `list_my_companies` and said it can only show the signed-in company. Possible fix for a later step: the server adds the company's real name under the title, from the verified token, so the screen always says whose numbers they are.

**"I want to enter a new order" never opened the form (d13).** Claude asked for the customer in text, and ChatGPT tried `add_to_draft` with no lines. The `open_order_form` description should claim "enter, create or add a new order" more clearly. "Which products sold most this quarter?" (d04) went to `get_sales_summary` in both clients. That is a reasonable reading (one grouping), so the eval's expectation is arguably too strict.

## Retrospective: where generative UI helps, and where a fixed UI is better

Written after the three client passes (six dashboard calls checked in the audit log). The full 20-prompt eval, run afterwards, agrees with it: 17 / 20 in each client, and every miss was a choice, never data.

**Where it helped.**
- **Mixed questions.** "Who are our best customers and what's in my draft?" draws on two different stores: Neon for the customers and the user's Durable Object for the draft. One request became ONE screen with both. Before this step it took two tools and two answers (`view_draft` plus `answer_business_question`, which is exactly what ChatGPT did before its refresh). A fixed dashboard would need a menu item for each source.
- **The same question, different screens, both sensible.** For the draft question, Claude chose this year and ChatGPT chose the first half. For the review, the skill asked for four panels and a plain question got two. The screen followed the question, which is the point of intent over navigation.
- **The model explained the screen.** Claude's review read the dashboard and wrote what it could not check. That included that the comparison period had no data, which it noticed without being told. A fixed screen shows numbers; this one came with a reading of them.

**Where a fixed UI is better.**
- **Exact, repeated work.** Entering an order (the form) and paging through orders (the table, which Claude opened next to the review) should look the same every time. Choosing them at runtime adds nothing.
- **Comparisons across time.** Two people asking the "same" question got different periods. For a monthly report that a manager compares month to month, a fixed layout and period (or the Workflow's report, step 13) is more trustworthy than a screen chosen fresh each time.
- **When the client's copy of the tools is stale.** Generative UI depends on the model choosing well, and the model can only choose from the descriptions it has. ChatGPT used a stale copy until the connector was refreshed. A fixed app would not have had that failure mode.

**What I would keep.** Approved parts, not open screens. Every bad outcome in this step was a CHOICE problem: the wrong tool, an odd period, a stale description. None was a DATA problem, because the server fills every panel from the verified company, and the model never supplies a number or any markup. Keep composite tools few, and narrow the overlapping tools' descriptions whenever one is added.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, monthly-sales-review skill → `show_sales_dashboard`: KPIs, trend with hatched forecast, top products, top customers (first half of 2026) |
| `claude-2.png` | Claude, "Who are our best customers and what's in my draft?" → `show_sales_dashboard`: top customers + draft |
| `claude-review.png` | Claude, the written monthly review that followed the skill's dashboard |
| `chatgpt.png` | ChatGPT, "Show me sales for the first half of 2026" → `show_sales_dashboard`: KPIs + trend with forecast |
| `chatgpt-2.png` | ChatGPT, "Who are our best customers and what's in my draft?" → `show_sales_dashboard`: top customers + draft |

Taken before the custom-range comparison fix, so the KPI line still says "Change against 2025-07-04"; the live server now says 2025-07-01.

## Still to do

- [x] Claude: two different intents showing two different dashboards (audit log: 12:02 and 12:06). Saved as `claude.png` and `claude-2.png`
- [x] ChatGPT: the same after the connector refresh (audit log: 12:01 and 12:02). Saved as `chatgpt.png` and `chatgpt-2.png`
- [x] Retrospective (from the three client passes)
- [x] All 20 eval prompts in both clients (6 December, 12:25 to 12:54), checked in the audit log: Claude 17 / 20, ChatGPT 17 / 20
- [ ] Commit, tag `step-19-done`, push, update the form
