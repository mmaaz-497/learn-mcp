# Step 09 notes: screens in the chat with MCP Apps

**Live `/mcp` URL:** https://learn-mcp-step-09.maaz-mcp.workers.dev/mcp

## What changed from step 08

Step 08 taught the server to answer from a company's writing. This step gives
three of its answers a screen.

| Area | Step 08 | Step 09 |
| --- | --- | --- |
| How an answer looks | Text and JSON | Text and JSON, **plus a React widget** in clients that support MCP Apps |
| `list_orders` | text | **OrdersTable**, with a Show more button |
| `get_sales_summary` | text | **SalesChart**, horizontal bars |
| Entering an order | the model calls `create_order` | also **OrderForm**, which calls `create_order` itself |
| New tools | — | `open_order_form` (read-only) |
| Resources | none | three `ui://stockroom/*.html` resources, MIME type `text/html;profile=mcp-app` |
| New packages | — | `@modelcontextprotocol/ext-apps` 2.0.4, React 19.3.1; Vite 8.3.8 with `vite-plugin-singlefile` to build |
| Tests | 41 | 43 |

## How a tool gets a screen

Two halves, both standard MCP Apps, nothing Claude-only or ChatGPT-only:

1. **The resource.** `src/widgets.ts` registers each built widget as a resource
   at a `ui://` address, with the MIME type `text/html;profile=mcp-app`. That
   MIME type is what tells the host "render this in a sandboxed iframe" rather
   than "show this text".
2. **The link.** Each tool is registered with `registerAppTool` instead of
   `registerTool`, with `_meta.ui.resourceUri` pointing at its widget.

When the model calls the tool, the host reads the resource, renders it, and
passes in the tool's arguments (`ontoolinput`) and result (`ontoolresult`). The
widget reads `structuredContent`, the typed data, never the text, because the
text is written for the model and its wording may change.

**Every tool still returns its text.** A host without MCP Apps ignores
`_meta.ui` and shows that text, so nothing breaks in a client with no screens
(book lesson 20.9).

## Why every widget is one self-contained HTML file

The iframe's Content Security Policy blocks scripts from other origins by
default. A widget that loads React from a CDN, or even from our own Worker with
`<script src>`, renders as a blank box. So `npm run build:widgets` builds each
widget with Vite and `vite-plugin-singlefile` into **one** HTML file with React,
the ext-apps `App` class, our code and our CSS inlined. The Worker imports the
file as a string (Wrangler bundles `.html` as text) and serves it.

Each widget is built on its own, not as one multi-page build: a multi-page build
shares chunks between pages, and a shared chunk cannot be inlined into two files.

### What it costs: 460 KB per widget

| Widget | Size | gzip |
| --- | --- | --- |
| OrdersTable | 460 KB | 130 KB |
| SalesChart | 460 KB | 130 KB |
| OrderForm | 462 KB | 131 KB |

Almost all of it is the same two things in every file: about 300 KB is the
ext-apps `App` class with the zod it uses to validate host messages, and about
140 KB is React. Our own code is a few KB. I measured before deciding, and kept
it, because:

- The widget HTML is fetched once per resource and cached by the host. What is
  sent on **every** call is the tool result, and that stays small: at most 50
  rows, the same payload as step 08.
- Cutting it would mean replacing the standard SDK with hand-written
  postMessage code, which is exactly the client-specific drift this bootcamp
  avoids.

The SalesChart uses plain HTML bars, **not a chart library**, for the same
reason in reverse: a library would add tens of KB for a picture this simple,
and HTML bars stay readable by screen readers.

## The order form: why a new tool, and why it is still safe

The README asks for "an OrderForm widget that calls create_order from inside the
widget". Linking the form to `create_order` would show the form **after** an
order had been created, which is backwards. So:

- `open_order_form` is a new **read-only** tool. It changes nothing; it hands
  the form the company's customers and catalogue (50 of each) and an optional
  pre-selected customer.
- The form calls `create_order` back through the host with
  `app.callServerTool`, when the user presses Save.

That call is the two-way part of MCP Apps, and it is where a tenancy mistake
could hide. It does not, because:

- The call reaches `/mcp` through the host with the **signed-in user's token**.
  `create_order` resolves the company from that token, as for any call the
  model makes, and row-level security confines the write.
- The form sends no company id. It has none to send, and `create_order` takes
  none.
- `create_order` re-validates everything (customer exists, exact product names,
  quantities). The form's own checks are only for quick feedback.
- **Save is disabled while saving and after success.** `create_order` is not
  idempotent: a double click would otherwise record two orders.
- After saving, the form tells the model quietly with `updateModelContext`, so a
  follow-up question about "the order I just entered" has an answer without a
  visible chat message. A host without that feature still saved the order.

The table's **Show more** uses the same mechanism for a read: it calls
`list_orders` again with the filters the model chose (from `ontoolinput`) plus
the cursor. The cursor is already stamped for its owner (step 06), so a cursor
from another user is refused.

## Letting the model choose

Each description now says which screen it shows and when to use it:

| Tool | Description leads with | Should be picked for |
| --- | --- | --- |
| `list_orders` | "…show them as a table…" | "show me last week's orders", "orders from Karachi Foods" |
| `get_sales_summary` | "…show them as a bar chart…" | "how are sales trending?", "which products sell most?" |
| `open_order_form` | "Show an order-entry form…" | "I want to add an order", "new order for Karachi Foods" |
| `create_order` | "Call this directly only when the user has already given…" | an order dictated in full in one message |

This is book lesson 20.10's **fixed** screen: the model picks one of three
screens we wrote and fills it with data. Composing a screen from approved parts
is step 19.

## Theme and accessibility

`useHostStyleVariables` copies the host's colours, fonts and light or dark
theme into CSS variables. Every colour in `widgets/shared/styles.css` reads the
host's variable first and falls back to our own value, with a dark set under
`[data-theme="dark"]`, so a host that sends nothing still looks right. Inputs
have labels, the bars have text values, errors use `role="alert"`, and focus is
visible.

## Tests, kept few on purpose

Two new tests, both in the cross-tenant suite:

1. **Wiring:** `list_orders`, `get_sales_summary` and `open_order_form` each
   point at a `ui://` resource, and reading it returns HTML with the MCP Apps
   MIME type.
2. **Isolation:** `open_order_form` lists Alpha's own customers and products and
   none of Beacon's, and the other way round. It first proves it sees its own
   rows, so "not theirs" means something.

**One step 07 test had to change, and the change is the point.** It said
"there are no resources at all", because a resource is addressed by a URI a
model can guess, and so must not hold company data. Widgets are resources. The
rule is now stated as what it always meant: **the only resources are `ui://`
widgets, and reading one returns exactly the same bytes for Alpha and for
Beacon.** A widget holds code, never data; the data comes in the tool result,
which always runs inside the caller's company.

Result: **43 / 43 pass.** Vitest prints "close timed out… something prevents
the main process from exiting" after the run; the tests have finished by then.

## Resources

| Resource | This step's own |
| --- | --- |
| D1 (auth) | `learn-mcp-step-09-auth`, `f84d3b4b-000f-4bb0-99e6-65937731db21` |
| KV (settings cache) | `learn-mcp-step-09-settings`, `8c91a3e4…` |
| Hyperdrive (shared) | `learn-mcp-step-09`, `3a2be5e1…` → `neondb` |
| Hyperdrive (enterprise) | `learn-mcp-step-09-enterprise`, `f94086e4…` → `stockroom_enterprise` |
| Neon branches | `step-09` (production, from `step-08`) and `step-09-dev` (from `step-08-dev`) |

### A copied `.dev.vars` points at the old branch

`.dev.vars` was copied from step 08 and its hosts changed by hand. Four values
still pointed at step 08's branches: the two local Hyperdrive strings and
`CONNECTOR_URL_PROD` / `CONNECTOR_URL_ENTERPRISE_PROD`. Those last two are what
`wrangler hyperdrive create` reads, so step 09 in production would have read and
written **step 08's** database, with no error anywhere. Comparing the hosts of
every URL in both files, without printing the passwords, caught it before any
Hyperdrive config existed. Both configs were then checked in
`wrangler hyperdrive list` by host, user, database and caching, not by name.

## Deploy

```powershell
npx wrangler d1 migrations apply learn-mcp-step-09-auth --remote
npm run deploy                        # builds the widgets first
npx wrangler secret put BETTER_AUTH_SECRET
```

No `migrate:prod`: this step adds no database migration.

Deployed on 2026-11-29, version `059f9fee-f71c-4d49-8998-61ca93ce7db2`, with
the bindings `SETTINGS`, `DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI` and
`BETTER_AUTH_URL`. `BETTER_AUTH_SECRET` is a fresh 32 random bytes, generated
for production and piped straight to Cloudflare, not the value in `.dev.vars`.

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

## Production, loaded

| Company | Client | Tier | Database | Customers |
| --- | --- | --- | --- | --- |
| `s29HrR0I…` | Claude | shared | `neondb`, kept apart by row-level security | Karachi Foods, Lahore Traders, … |
| `4SFKrPUX…` | ChatGPT | enterprise | `stockroom_enterprise` | Peshawar Mart, Sialkot Supplies, … (renamed with `npm run rename:demo`) |

Each has 6 customers, 3 categories, 8 described products, 244 orders, 486
lines and 18 policy passages (retailer for the shared company, distributor for
the enterprise one). The enterprise company's customers were renamed so the two
screenshots show different tables; with identical demo data, isolation would
work but a screenshot could not show it.

### The same branch problem as step 08, handled the same way

`npm run seed:company -- 4SFK… --enterprise --prod` wrote its rows and then
refused to finish:

```
Error: The enterprise database still holds 747 row(s) of another company.
```

Counted per company as the owner, they were `Nat3ZuAqjd…`, **step 08's
enterprise company**: 6 + 3 + 8 + 244 + 486 = 747, plus 3 policy documents and
18 passages the seed's check does not count. The `step-09` branch was made from
`step-08`, so they came with it. Not a leak (that company exists only in step
08's D1, so no step 09 token can name it), but it broke the one promise a
dedicated database makes: one company and nothing else.

Removed as the **connector** with that company in `app.tenant_id`, so row-level
security confined the delete (book lesson 19.11), and verified as the
**owner**, the only role that can see every company:

```
Deleted as stockroom_connector, with app.tenant_id = Nat3ZuAqjd…:
  policy_passages 18, policy_documents 3, order_items 486, orders 244, products 8, categories 3, customers 6
Verified as the owner: other companies rows = 0 | kept company: { orders: 244, lines: 486 }
```

Then the seed again:

```
Checked as the owner: the enterprise database holds 4SFKrPUXVZ…'s rows and nothing else.
```

and the embeddings after it, since the seed resets the products' descriptions
(`described 8 of 8` for each company).

**For next time:** every step that branches from the last one carries the
last step's companies. Offboarding the old enterprise company should be part of
the copy prompt's checklist, not a surprise at seed time.

## Prompts to try

Each should produce a different widget:

1. "Show me our orders from June 2026." → `list_orders` → **OrdersTable**. Press
   Show more for the next page.
2. "Which products sell the most?" → `get_sales_summary` by product →
   **SalesChart**.
3. "Chart our sales by month." → `get_sales_summary` by month → **SalesChart**,
   oldest month on the left.
4. "I want to add a new order for Karachi Foods." → `open_order_form` →
   **OrderForm** with Karachi Foods selected. Pick two products, Save.
5. Straight after 4: "What was the order I just entered?" → the model should
   know it from `updateModelContext`, or find it with `list_orders`.
6. "Record an order for Karachi Foods today: 2 Label Printer LP-220." → all the
   details are given, so `create_order` directly, no form.

Isolation, across the two clients:

7. In ChatGPT (enterprise): "Show orders from Karachi Foods." → no orders; that
   customer belongs to the Claude company. In Claude: "Show orders from Peshawar
   Mart." → the same, the other way round.

## Test checklist

✅ seen, with the screenshot that shows it. Blank: not tested yet.

| Check | Claude | ChatGPT |
| --- | --- | --- |
| OrdersTable renders with the tool's rows | ✅ `claude.png` | ✅ `chatgpt.png` |
| Each client shows only its own company's customers | ✅ Karachi Foods, Lahore Traders… | ✅ Rawalpindi Traders, Peshawar Mart… |
| The model picks the form when products are missing | ✅ `claude-2.png` | |
| Save in the form creates the order (widget → `create_order`) | ✅ `ORD-20261129-2517`, 320.00 | |
| The other company's customer is not reachable | | ✅ `chatgpt-2.png` |
| Show more loads the next page (widget → `list_orders`) | ✅ | |
| A double click on Save creates one order | ✅ | |
| Light and dark theme both readable | ✅ | |
| SalesChart renders ("Which products sell the most?") | ✅ | |
| Claude Desktop, as well as the web | not tested | — |

Note: Claude Desktop caches widget HTML. After a redeploy, quit it fully and
reopen it, or it shows the old widget.

## Results in clients

Both clients use the live URL above, added as a custom connector named
**Stockroom Step 09**, with a different account in each:

| Client | Account's company | Tier | Its customers |
| --- | --- | --- | --- |
| Claude | `s29HrR0I…` | shared | Karachi Foods, Lahore Traders, Multan Mills… |
| ChatGPT | `4SFKrPUX…` | enterprise | Peshawar Mart, Sialkot Supplies, Rawalpindi Traders… |

**The same words in both: "Show me our orders from June 2026."**

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | `list_orders` rendered as the **OrdersTable** widget inside the chat: "40 orders shown, newest first", `ORD-0240` on 2026-06-30 for **Quetta Wholesale** |
| `chatgpt.png` | the **same widget, unchanged code**, in ChatGPT ("Opened List orders"): `ORD-0240` on 2026-06-30 for **Rawalpindi Traders** |
| `claude-2.png` | "I want to add a new order for Karachi Foods." → `open_order_form` → the **OrderForm**, then **Order saved: ORD-20261129-2517 for Karachi Foods, 1 line, total 320.00** |
| `chatgpt-2.png` | "Show orders from Karachi Foods" in ChatGPT → **No orders found for Karachi Foods** |

Put `claude.png` and `chatgpt.png` side by side and the step is in one picture:
one deployment, one `/mcp` URL, one widget bundle built only on the standard
`@modelcontextprotocol/ext-apps` API, rendering in both clients, each with its
own company's customers.

### What the clients showed

**One widget, two hosts, no client-specific code.** The OrdersTable rendered in
Claude and in ChatGPT from the same `ui://stockroom/orders-table.html`. Each
host draws its own frame around it: Claude labels it "Stockroom Step 09 ·
list_orders" with expand and view-source buttons; ChatGPT says "Opened List
orders", using the tool's `title` rather than its name.

**The model chose the form for the reason the description gives.** Claude
wrote *"Opening the order form with Karachi Foods pre-selected, since you
haven't given products or quantities yet"*, nearly the wording of
`create_order`'s description ("…when details are missing, use
open_order_form instead"). It also passed `customer`, so Karachi Foods was
pre-selected.

**The form's save went widget → host → server.** `ORD-20261129-2517` was
recorded by `create_order` called from the form, not by the model. The model's
text under the form still says "Nothing is recorded until you do": it was
written when the form opened, before the user pressed Save. A widget's state
moves on after the model's reply, which is why the form also tells the model
with `updateModelContext`.

**Isolation held from the other side.** Karachi Foods is a customer of the
Claude company only; asked from the ChatGPT account, ChatGPT searched the
orders and reported "No orders found for Karachi Foods". Row-level security
filters the other company's rows before the customer filter ever sees them.

**ChatGPT offered something that does not exist.** It ended with *"Would you
like me to check Karachi Foods' sales notes instead?"* Step 09 has no notes
tools; the notes server was steps 02 to 04, and this ChatGPT account has older
connectors and chats. The same lesson as steps 07 and 08: a client has context
the server never sent, so a screenshot proves what the **tool** returned only
when the tool call is visible in it.

**The two companies' orders differ only in customer.** Both were seeded from
the same demo data, so `ORD-0240` is 6,430.00 in both, with a different
customer. Order refs are unique **per company**, by the step 05 constraint
`UNIQUE (org_id, order_ref)`, so the same ref in two companies is correct, not
a collision.

## Still to do before submitting

- [ ] Claude Desktop (tested on claude.ai only so far). Not required by the
      checklist, which asks for claude.ai **or** Claude Desktop.
- [ ] `scripts/rename-enterprise-customers.ts` says to delete it once run: it
      has been run for this step's production data.
