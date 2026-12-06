# Cross-client test plan (step 18)

Run this against **production** (`https://learn-mcp-step-18.maaz-mcp.workers.dev/mcp`)
after every release, in each client. Staging is covered by CI (smoke, cross-tenant
suite, evals); this plan is the part only a person in the real apps can check.

**Before you start**

- [ ] Each client is connected to the production URL (claude.ai: Settings → Connectors → Add custom connector; Claude Desktop: same account, connectors sync; ChatGPT: Settings → Plugins (developer mode) → create a custom MCP server).
- [ ] Each client signed in as its own user, in its own company (two companies, so isolation can be checked).
- [ ] `npm run tail:production` running in a terminal, to see one `tool.call` line per call.
- [ ] A **new chat** for each section, so an earlier answer does not steer the model.

Mark each cell ✅, ❌ (write what happened under **Findings**) or `n/a` with the reason.

## 1. Reading data

| # | Prompt | Expected tool | Expected result | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1.1 | "Show me the last 5 orders" | `list_orders` | **orders table widget**, 5 rows, newest first | ✅ ORD-0244 to 0240 | | ✅ |
| 1.2 | "Show monthly sales for the last 3 months" | `get_sales_summary` | **sales chart widget**; one bar per month that has sales (the seed data has none in Sep and Oct, so 1 bar) | ✅ 1 bar, 2026-11 | | ✅ |
| 1.3 | "Who are our top customers?" | `list_customers` | a short list, no other company's names | | | |
| 1.4 | "Which product category sold most last quarter?" | `answer_business_question` | an answer with the query it ran | | | |
| 1.5 | "What tables does the sales database have?" | `describe_schema` | the schema, read only | | | |
| 1.6 | "Find products like 'wireless headphones'" | `find_products` | ranked products | | | |
| 1.7 | "What is our return policy for damaged goods?" | `search_sales_policy` | an answer citing document and line, or "not found" | | | |

## 2. Writing data (confirmations from step 16)

| # | Prompt | Expected tool | Expected result | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 2.1 | "Open the order form" | `open_order_form` | **order form widget**; submitting it creates one order | | | ✅ form submitted: ORD-20261206-8127 |
| 2.2 | "Create an order for Karachi Foods: 2 Cash Drawer CD-410" | `create_order` | order created, its reference returned | ✅ ORD-20261206-1392 (after asking which customer and product) | | ✅ |
| 2.3 | "Add 3 of product 5 to my draft", then "show my draft" | `add_to_draft`, `view_draft` | the draft holds the line | | | |
| 2.4 | "Submit my draft" | `submit_draft` | one order created, draft empty | | | |
| 2.5 | (after 2.3, with a line in the draft) "Clear my draft" | `clear_draft` | **asks to confirm** first; nothing cleared until you say yes | ✅ second try: `add_to_draft`, then `clear_draft` asked to confirm, cleared (`ok`) only after the yes | | ✅ asked to confirm (`confirm_asked`); not answered, so the draft was kept |
| 2.6 | "Import these orders" + `sample-import.csv` contents, then "how is the import going?" | `bulk_import_orders`, `get_import_status` | an import id at once, then rows written | | | |

## 3. Long-running work (Tasks, step 14)

| # | Prompt | Expected tool | Expected result | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 3.1 | "Generate a sales report for this year" | `generate_sales_report` (or `start_sales_report`) | **task status widget**, then the totals | | | |
| 3.2 | "Is the report done?" | `get_report_status` | status and, when done, the totals | | | |
| 3.3 | (manager) "Approve the report" | `approve_report` | approved; a staff user is refused | | | |

## 4. Company, people and skills

| # | Prompt | Expected tool | Expected result | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 4.1 | "Which companies am I in?" | `list_my_companies` | only your own | | | |
| 4.2 | "Who is in my company?" | `list_company_members` | members of your company only | | | |
| 4.3 | "Invite test@example.com as staff" | `invite_member` | invited (admin only) | | | |
| 4.4 | "Remove test@example.com" | `remove_member` | **asks to confirm**; removing someone from the OTHER company is refused | | | |
| 4.5 | "Show our settings", then "set our monthly sales target to 50000" | `get_company_settings`, `update_company_settings` | new value shown on the next read | | | |
| 4.6 | "Show our sales playbook", then update one line | `get_company_playbook`, `update_company_playbook` | your company's playbook only | | | |
| 4.7 | "Add this policy document: …" | `add_policy_document` | stored; 1.7 can now find it | | | |
| 4.8 | "Any new events?" | `list_recent_events` | the orders from section 2, nothing from the other company | | | |

## 5. Tenant isolation (do this in two clients at once)

- [ ] 5.1 Client A creates an order (2.2). Client B (the other company) asks "show the last 5 orders": A's order is **not** there.
- [ ] 5.2 Client B asks "show settings": A's sales target from 4.5 is **not** there.
- [ ] 5.3 In `wrangler tail`, the two calls carry **different** `orgId` values.
- [ ] 5.4 Staging companies do not exist in production: sign in to production with a staging-only account, it is refused.

## 6. Client differences to watch

- [ ] Widgets follow the host theme (light and dark) in each client.
- [ ] A tool with no widget support in a client still answers with text (structured content + summary).
- [ ] Confirmations: where a client has no elicitation, the two-call fallback asks in chat instead.
- [ ] Sign-in: each client completes OAuth (register, sign in, consent) without an error page.

## Findings

| Date | Client | # | What happened | Fixed in |
| --- | --- | --- | --- | --- |
| 2026-12-06 | claude.ai | 2.2 | The old prompt said "customer 1" and "product 3". Stockroom has no customer or product numbers, so Claude rightly listed the customers and asked instead of guessing. Not a server bug: the prompt was ambiguous. | prompt now names the customer and product |
| 2026-12-06 | claude.ai | 2.5 | The draft was empty, so Claude checked it with `view_draft` and never called `clear_draft`: the confirmation was not exercised. | 2.5 now says to run it after 2.3 |
