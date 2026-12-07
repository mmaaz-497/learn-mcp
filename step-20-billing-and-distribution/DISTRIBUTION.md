# Stockroom: directory submission pack

What a reviewer at Anthropic (Claude's Connectors Directory) or OpenAI (ChatGPT's plugin directory) needs to list the Stockroom sales assistant, checked against this step's server. Stockroom has **not** been submitted: this is the pack to submit from, plus the honest list of what is still missing.

- **Server:** `https://learn-mcp-step-20.maaz-mcp.workers.dev/mcp` (Streamable HTTP, MCP 2026-07-28)
- **Auth:** OAuth 2.1 through Better Auth, with Client ID Metadata Documents (CIMD) and dynamic registration as a fallback. Every tool call needs a token.
- **Tools:** 32 (30 from step 19, plus `get_my_plan` and `upgrade_plan`). **Widgets:** 6 MCP Apps widgets, all on the standard `@modelcontextprotocol/ext-apps` API.
- **Billing:** Stripe (test mode). Plans and usage are checked on the server for every call. Checkout happens on Stripe's own page, never in the chat or a widget.

## 1. Public listing or a custom connector?

| | Public directory listing | Custom connector (share the URL) |
| --- | --- | --- |
| Who it suits | Stockroom itself, sold to many small distributors who find it in the directory | One client's private server (for example a dedicated deployment for a single enterprise customer) |
| Review | Anthropic or OpenAI reviews it, and it gets the directory badge | No review. The client's admin adds the URL |
| What it needs | Everything in this file | OAuth, the server URL and a short setup guide |
| Billing | Self-serve plans through Stripe (this step) | Usually an invoice under a contract, with no Checkout at all |

**Decision:** list Stockroom publicly, because Stockroom sells one product to many companies. A client who buys a private build gets a custom connector instead, and billing goes on their contract.

## 2. Review checklist

✅ done · ⚠️ partly done · ❌ not done

| Area | Requirement (Claude review criteria, OpenAI submission guide, `build-mcp-app` checklist) | Stockroom | Status |
| --- | --- | --- | --- |
| Transport | Remote server over Streamable HTTP, reachable over HTTPS | `/mcp` on Cloudflare Workers | ✅ |
| Auth | OAuth (DCR or CIMD), no static tokens | Better Auth OAuth provider with CIMD and DCR. Audience-bound tokens. No token passthrough (step 16) | ✅ |
| Tenant safety | One customer can never see another's data | Company only from the verified token, row-level security on every business table, cross-tenant suite in CI (steps 7 and 16) | ✅ |
| Tool names | 64 characters or fewer, snake_case | All 32 tools (the longest is `answer_business_question`) | ✅ |
| Tool descriptions | Say what the tool does and when to use it. No instructions aimed at other servers, no promotion | Narrowed in step 19 so overlapping tools point to each other | ✅ |
| Annotations | `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` set correctly on every tool | Set on every tool. `upgrade_plan` is `openWorldHint: true`, because it reaches Stripe | ✅ |
| Annotation titles | `annotations.title` on every tool | Tools set the top-level `title`, but not `annotations.title` | ⚠️ add before submitting |
| Destructive actions | The user confirms first | Form-mode elicitation with a sealed `requestState`, plus a two-call fallback (step 16). Large report costs are confirmed too (step 20) | ✅ |
| Payments | No payment details in the chat. Payment on the provider's page | URL-mode elicitation to Stripe Checkout, or a plain link as the fallback. The plan changes only through the signed webhook | ✅ |
| Rate limits and abuse | Protection against a noisy client | Per-user MCP limit (120 a minute), per-IP sign-in limit, per-user write limit, per-company monthly units | ✅ |
| Errors | Recoverable messages, with no stack traces or internal hosts | `toolError` everywhere. Faults give a reference id only (step 16) | ✅ |
| Widget theming | Transparent background, `color-scheme` meta, the host's CSS variables | Host variables through `useHostStyleVariables`. **No** `color-scheme` meta in the widget HTML, and no explicit transparent `body` | ⚠️ add before submitting |
| Widget layout | Inline height 500px or less, no nested scroll areas, 44pt touch targets, WCAG AA contrast in both themes | Widgets auto-resize. The orders table scrolls sideways inside its panel, and the buttons are smaller than 44pt | ⚠️ needs a pass |
| External links | Opened with `app.openLink`, and the origin declared | No widget links out. The Checkout link is opened by the client (URL elicitation) or by the user from the chat | ✅ |
| Privacy policy | Public URL | Draft in section 3. **Not hosted yet** | ❌ |
| Terms of service | Public URL | Draft in section 4. **Not hosted yet** | ❌ |
| Support contact | An email address or page | Not yet. Needs a real Stockroom address | ❌ |
| Test account | Credentials and seeded data for the reviewer | Plan in section 5 | ⚠️ create on submission |
| Screenshots | 3 to 5 PNGs, at least 1000px wide, cropped to the app's reply with no prompt text | List in section 6. `claude.png` and `chatgpt.png` are for grading and include the prompt, so they are not directory screenshots | ⚠️ |
| Logo and description | Icon, short and long description, category | Text below. No icon yet | ⚠️ |
| Production readiness | Live, monitored, stable URL | Workers Logs and traces on (step 17). Still on `workers.dev`; a custom domain would be better | ⚠️ |
| OpenAI: identity | Verified organization or individual in the OpenAI platform | Not done (this needs the business's own verification) | ❌ |
| OpenAI: plugin metadata | Name, description, MCP URL, auth, test prompts with expected results | Text below, and the 20 test prompts in `evals/dashboard-intents.json` (step 19) | ✅ |

### Listing text

- **Name:** Stockroom
- **Short description:** Sales, orders and reports for small distributors, in your chat.
- **Long description:** Stockroom connects Claude and ChatGPT to your company's sales records. Ask how last quarter went and get a dashboard, find a customer's orders, build an order over a few messages, import a CSV of orders, or run a year-end report that an admin approves. Every answer comes from your own company's data only. Admins manage members, settings and the sales playbook, and owners choose a plan (Free, Pro or Team) through Stripe.
- **Category:** Business / Productivity

## 3. Privacy policy (draft)

> **Stockroom privacy policy** (draft, last updated 6 December 2026)
>
> **Who we are.** Stockroom ("we") provides an AI sales assistant that connects to AI chat apps such as Claude and ChatGPT through the Model Context Protocol.
>
> **What we collect.**
> - *Account data:* your name, email address, the company (organization) you belong to and your role. Used to sign you in and to decide what you may do.
> - *Business data your company puts in:* customers, products, orders, imports, reports, policy documents, the playbook and settings. It is stored for your company only.
> - *Usage and audit data:* which tool was called, by whom, when, the outcome and how long it took. We do **not** log tool arguments or results. This data is kept to run, secure and bill the service.
> - *Billing data:* your plan, your subscription status and Stripe's customer and subscription ids. **Card details go to Stripe and never reach us.**
>
> **What we do not do.** We do not sell personal data. We do not use your business data to train AI models. We do not share one company's data with another company.
>
> **Processors.** Cloudflare (hosting, logs, AI embeddings), Neon (database), Stripe (payments). The AI chat app you connect (Anthropic or OpenAI) receives the results of the tools you or the assistant call, under that provider's own privacy policy.
>
> **Where and how long.** Data is stored with the processors above. Business data is kept while your company's account is active and deleted within 30 days of a closure request. Audit records are kept for 12 months.
>
> **Security.** OAuth sign-in, encryption in transit, isolation of every company's data at the database (row-level security), and least-privilege access.
>
> **Your rights.** You can ask to access, correct, export or delete your data at **[support email, to be set]**. Your company's admin can also remove members.
>
> **Changes.** We will announce material changes in the product and update the date above.

## 4. Terms of service (draft)

> **Stockroom terms of service** (draft)
>
> 1. **The service.** Stockroom provides tools that an AI assistant calls for your company. AI answers can be wrong: check important figures before you act on them.
> 2. **Accounts.** You are responsible for your company's members and their roles. Owners and admins may invite or remove members and change the plan.
> 3. **Plans and payment.** Free, Pro ($29 a month) and Team ($99 a month), each with a monthly allowance of units. Paid plans renew monthly through Stripe until they are cancelled. When the allowance is used up, tools stop until the next month or an upgrade. Cancelling moves the company to Free at the end of the subscription, and work queued on a paid plan may be stopped.
> 4. **Acceptable use.** No attempts to reach another company's data, no automated abuse beyond the rate limits, and no unlawful content.
> 5. **Your data.** Your company owns its business data. We process it only to provide the service (see the privacy policy).
> 6. **Availability.** We aim for high availability but do not guarantee it on the Free plan.
> 7. **Liability.** To the extent the law allows, our liability is limited to the fees paid in the last 12 months.
> 8. **Changes and contact.** We may update these terms with notice. Contact: **[support email, to be set]**.

## 5. Test account for reviewers

Reviewers need to see real data without touching a customer's. The plan:

1. Sign up a reviewer user (for example `reviewer@stockroom.example`) with a strong, single-use password. The company is created at sign-up.
2. Seed the company with demo data: `npm run seed:company -- <orgId> --prod` (244 orders from January to June 2026, 6 customers, the catalogue and the policy documents).
3. Make the reviewer the company's **owner**, so they can try the admin tools and `upgrade_plan`.
4. Leave the company on **Free**, so they can see a usage limit. Give them Stripe's published test card `4242 4242 4242 4242` for the upgrade. Stripe runs in test mode, so nothing is charged.
5. Put the credentials only in the submission form's private field. Never put them in this repository.
6. Give example prompts: "How did we do in the first half of 2026?", "Show me Karachi Foods' orders", "What plan are we on?", "Build a sales report for January to June 2026", "Upgrade us to Pro".
7. Revoke the account after the review: `npm run offboard:company`, then delete the user.

## 6. Screenshots the directories need

3 to 5 PNGs, at least 1000px wide, cropped to the app's reply with no prompt text:

1. The sales dashboard (KPIs, trend with forecast, top products) for the first half of 2026
2. The orders table, filtered to one customer
3. The order form widget
4. The sales report's progress and totals (task status widget)
5. The plan and usage widget after a test-mode upgrade to Pro

The graded screenshots (`claude.png`, `chatgpt.png`) show a usage limit being reached and `get_my_plan` after an upgrade, with the prompt in view, so they stay separate from these.

## 7. Still missing before a real submission

1. Host the privacy policy and terms at public URLs, and set up a support email address.
2. Add `annotations.title` to every tool.
3. Widget polish: add `<meta name="color-scheme" content="light dark">` and a transparent `body`, make buttons 44pt, and check contrast in both themes.
4. An icon, and the five cropped directory screenshots.
5. A custom domain instead of `workers.dev` (change `BETTER_AUTH_URL`, then reconnect the clients).
6. Stripe in **live** mode: activate the account, create live prices and a live webhook, and put the live keys in a production-only account (outside this bootcamp).
7. OpenAI organization verification, and the reviewer account from section 5.
