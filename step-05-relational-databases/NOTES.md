# Step 05 notes: Relational databases and normal forms with Neon

**Live `/mcp` URL:** https://learn-mcp-step-05.maaz-mcp.workers.dev/mcp

## What changed from step 04

The notes tools, the `note://` resource, the `summarize_notes` prompt and the Workers KV binding are gone. In their place the server has a real business database on Neon Postgres, and three read-only tools over it. Auth is unchanged: D1 still holds users, companies and members, and every request still arrives with a verified token.

| Database | Holds | Used by |
| --- | --- | --- |
| Cloudflare D1 | users, sessions, companies, members, OAuth clients and tokens | Better Auth, and the role lookup on every request |
| Neon Postgres | customers, categories, products, orders, order_items | the three sales tools |

The Neon driver is `@neondatabase/serverless`. Workers cannot open raw TCP sockets, so the ordinary `pg` driver does not work; this one sends each query to Neon's SQL endpoint over HTTPS.

Migrations live in `db/migrations/` and are applied by `scripts/migrate.ts`, about forty lines that run each file once, in filename order, inside a transaction, and record it in a `schema_migrations` table.

## The spreadsheet we were given

`staging.flat_sales` is the "before" picture: one row per order line, with the customer's name, email and city and the product's name, category and margin repeated on every row. It is kept unchanged so `compare_designs` can keep showing what it gets wrong.

Run `npm run anomalies` to see the three problems it causes:

1. **Update anomaly.** A customer's city is stored on every one of their rows. Someone updated one row when Karachi Foods moved, so the sheet now says Karachi Foods is in both `Karachi` and `Karachi East`. Nothing in the table forbids it.
2. **Insert anomaly.** Stockroom starts stocking a new product. There is nowhere to record it, because every row needs an order, a date and a customer. A product cannot exist until somebody buys it.
3. **Delete anomaly.** Sukkur Supplies has one order. Delete it and the customer disappears, because their name, email and city were only ever stored on those order rows.

## Normalizing, one form at a time

### First normal form: one value per cell

**Rule:** every cell holds a single value, and there are no repeating groups.

**Broken by:** `flat_sales.products`, which in two rows holds two product names in one cell, such as `'Thermal Receipt Rolls 80mm, Printer Ribbon PR-9'`. While that is true, "how many ribbons did we sell?" has no answer: the ribbon is hidden inside a sentence.

**Fix:** `staging.sales_1nf`, one row per product, with `PRIMARY KEY (order_ref, product_name)`.

**What we could not recover:** the sheet recorded one price for the whole cell, so the split between the two products is lost for good. The migration divides it evenly and says so in a comment. This is the real cost of breaking 1NF: no later migration can restore a fact that was never stored.

### Second normal form: depend on the whole key

**Rule:** with a composite key, every other column must depend on the **whole** key.

**Broken by:** the key is `(order_ref, product_name)`, and two groups of columns depend on only half of it.

| Columns | Depend on | Consequence |
| --- | --- | --- |
| `order_date`, `customer_name`, `customer_email`, `customer_city` | `order_ref` alone | copied onto every line of the same order |
| `category`, `category_margin_pct`, the catalogue price | `product_name` alone | copied onto every line that ever sold that product |

**Fix:** `staging.orders_2nf`, `staging.products_2nf`, and `staging.order_items_2nf` keeping only what depends on both halves: quantity and the price paid.

The catalogue price is taken as `mode() WITHIN GROUP (ORDER BY unit_price)`, the most common price, so the promotional lines do not drag it down.

### Third normal form: no fact depends on another non-key fact

**Rule:** no non-key column may depend on another non-key column.

**Broken by:**

| Table | Dependency | Consequence |
| --- | --- | --- |
| `orders_2nf` | `customer_email` → `customer_name`, `customer_city` | the city is stored once per order instead of once per customer, which is exactly why Karachi Foods has two cities |
| `products_2nf` | `category` → `category_margin_pct` | change the Consumables margin and you must edit every consumable |

**Fix:** `sales.customers` and `sales.categories` become tables of their own, and the tables that copied those facts point at them with a foreign key.

### The copy we keep on purpose

`sales.order_items.unit_price` stays, even though `sales.products.list_price` exists. They are **different facts**:

- `list_price` is what the product costs today.
- `unit_price` is what this customer actually paid on that day.

In this data every seventh order ran at a 10% promotion, so the two genuinely differ. If we dropped `unit_price` and joined to the catalogue instead, every past order would silently change its total the next time a price changed. Keeping it is not a 3NF mistake; it is storing a fact the catalogue does not hold.

## The schema

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : "is sold as"

    CUSTOMERS {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    CATEGORIES {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
        numeric default_margin_pct
    }
    PRODUCTS {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE per company"
        numeric list_price
    }
    ORDERS {
        text org_id PK
        bigint order_id PK
        bigint customer_id FK
        text order_ref "UNIQUE per company"
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity
        numeric unit_price "the price paid, kept on purpose"
    }
```

### Multi-tenancy inside the database

Every row carries `org_id`, the company from step 04, and it is the **first column of every primary key and of every foreign key**:

```sql
FOREIGN KEY (org_id, product_id) REFERENCES sales.products (org_id, product_id)
```

Because `org_id` is inside the foreign key, an order line physically cannot point at another company's product. This is not a rule the application remembers to apply; Postgres refuses the row. A test proves it by trying exactly that insert and expecting it to fail.

Every index also starts with `org_id`, because every query filters by company first.

Constraints beyond the keys: `NOT NULL` everywhere, `CHECK` on quantities, prices and margins, and `UNIQUE (org_id, email)` on customers, which is what makes the update anomaly impossible from now on.

## The three tools

All three are read-only, and **none of them accepts SQL**. The model picks a name; the server runs a query we wrote, with the company id from the verified token bound as a parameter.

| Tool | What it does |
| --- | --- |
| `describe_schema` | Reads `information_schema` and returns the five tables with their columns, primary keys and foreign keys. Structure only, no data. |
| `answer_business_question` | Ten named questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `orders_per_month`, `average_order_value`, `recent_orders`, `customers_without_orders`, `products_never_sold`), each a fixed parameterized query. |
| `compare_designs` | Runs `customer_cities`, `product_catalogue` or `revenue_total` against both the flat sheet and the normalized tables, and explains the difference. |

`list_company_members` from step 04 is unchanged.

Two of the ten questions, `customers_without_orders` and `products_never_sold`, are questions the flat spreadsheet **could not answer at all**: those rows could not exist in it. They are the insert anomaly, fixed.

## Run it locally

```powershell
npm install
copy .dev.vars.example .dev.vars    # then fill in your own values
npm run migrate                     # applies db/migrations in order
npm run anomalies                   # shows the three spreadsheet problems
npm run typecheck
npm test
npm run dev
```

To see data from your own signed-in account, copy the demo rows into your company:

```powershell
npx wrangler d1 execute learn-mcp-auth --remote --command "SELECT id, name FROM organization"
npm run seed:company -- <your-org-id>
```

## Tests

`npm test` covers:

- **Tenant isolation:** two throwaway companies are given different customers and products; each company's questions return only its own rows, and the revenue figures never mix.
- **The database's own guard:** inserting an order line in company A that points at company B's product is rejected by the foreign key.
- **Schema:** `describe_schema` returns the five tables, and every primary key starts with `org_id`.
- **Comparison:** `compare_designs` finds the duplicate cities in the spreadsheet and none in the tables.
- **Safety:** a question that is not in the enum is refused; a member cannot call the admin tool; `/mcp` without a token returns 401; a removed member is refused on the next request.

The Neon tests skip themselves when `.dev.vars` has no `DATABASE_URL`, so the auth tests still run without a database.

## What the migrations actually loaded

| Table | Rows (demo company) |
| --- | --- |
| customers | 6 |
| categories | 3 |
| products | 8 |
| orders | 244 |
| order_items | 486 |

`npm run anomalies` on this data:

| Anomaly | What the spreadsheet says |
| --- | --- |
| Update | Karachi Foods: `Karachi` on 97 rows, `Karachi East` on 1 |
| Insert | "Receipt Printer RP-80" cannot be recorded at all (0 rows possible) |
| Delete | Sukkur Supplies has 1 order, `ORD-0244`; delete it and the customer is gone |

After normalizing, Karachi Foods has exactly one city, and `UNIQUE (org_id, email)` makes a second row for the same customer impossible.

Total revenue is **identical** in both designs (`5,910,247.00`), so normalizing lost nothing. What changed is what can be asked: only the normalized tables can break that revenue down by product, because the spreadsheet's two-product cells carry one combined price that was never split.

## Each step needs its own auth database

The first deploy of this step reused step 04's D1 database (`learn-mcp-auth`) but was given a **new** `BETTER_AUTH_SECRET`. Connecting from Claude then failed with "Authorization with Stockroom Step 05 failed".

The cause: Better Auth keeps the token-signing key pair in the `jwks` table. The public half is stored in the clear, which is why both servers' `/api/auth/jwks` returned the same key and looked healthy. The private half is **encrypted with `BETTER_AUTH_SECRET`**. Step 05 could read the key but not decrypt it, so it could not sign an access token, and the sign-in failed at the last moment.

Two ways out, and only one is safe here: reusing step 04's secret is impossible, because a Cloudflare secret cannot be read back, and deleting the `jwks` rows would break step 04 while it is still being graded. So step 05 got its own database, `learn-mcp-step-05-auth`, which is what "each step is self-contained" means in practice.

The rule to carry forward: **a Better Auth database and its `BETTER_AUTH_SECRET` belong together.** Change one and you must change the other, and every step that deploys separately needs its own pair.

Because the new database starts empty, the account used for step 04 does not exist here: step 05 needs its own sign-up, and its new company id is what `npm run seed:company` was given.

## A bug worth remembering

The first run of `npm run migrate` hung forever on migration 0004. The cause was a regex in the migration runner that decided whether a chunk was comments only:

```
/^(--[^\n]*\n?)+$/
```

Migration 0004 has about thirty comment lines in its header. A nested quantifier like this backtracks exponentially when the match finally fails, so the script never returned. It is now a plain line scan, which is linear and easier to read, with a comment saying why the regex was removed. `scripts/run-sql.ts` had the same bug and the same fix.

## Deploy

```powershell
npx wrangler secret put DATABASE_URL          # the Neon connection string
npx wrangler secret put BETTER_AUTH_SECRET    # a different, long random value
npm run deploy
```

Deployed on 2026-11-28 (version `bd1d3f1e-2abc-4091-aa35-1ebf106922ef`). Live check: `/mcp` without a token returns 401 with the right `resource_metadata` URL, the protected-resource document is correct, and `/login` returns 200.

The first deploy failed with `fetch failed`, a network error on this machine, and succeeded on the retry.

## Prompts to try in Claude and ChatGPT

Add the live URL as a custom connector and sign in, then:

1. "Explain how my sales data is organised." → `describe_schema`
2. "What was my revenue each month this year?" → `answer_business_question` with `monthly_revenue`
3. "Which five products made the most money?" → `top_products`
4. "Who are my best customers?" → `top_customers`
5. "The old spreadsheet gave Karachi Foods two different cities. Why, and why can't that happen now?" → `compare_designs` with `customer_cities`

## Results in clients

Both clients use the live URL above, added as a custom connector named **Stockroom Step 05**, with their own sign-in.

| Client | Explained the schema | Answered a business question | Screenshots |
| --- | --- | --- | --- |
| Claude | Yes. `describe_schema` ran ("Used Stockroom Step 05: Describe the sales schema") and Claude described all five tables, noticed on its own that **every key starts with `org_id` so each company's data stays separate**, traced the chain customer → order → order_items → product → category, and pointed out that `order_items.unit_price` is the price charged while `products.list_price` is the catalogue price. | Yes. `monthly_revenue` returned 2026 month by month: Jan 984,350 (40 orders) through Jun 983,352 (40), nothing in Jul–Oct, and 9,820 (4 orders) in November so far. | `claude.png` (schema), `claude-2.png` (monthly revenue) |
| ChatGPT | Yes. The same question returned the five linked tables "instead of one large spreadsheet", with the foreign keys called out. | Yes. `top_products` returned the top five by revenue: Label Printer LP-220 (180 units, 2,754,350), Handheld Scanner HS-2, Cash Drawer CD-410, Scanner Stand SS-1 and USB Cable 2m. | `chatgpt.png` (schema), `chatgpt-2.png` (top products) |

The gap from July to October is real, and the monthly figures are a good check on migration 0001. It generates 240 orders at `DATE '2026-01-02' + (o * 3 / 4)` for `o = 0..239`, so the last generated order lands on 30 June: that is the steady Jan–Jun block of about 40 orders a month. The four rows typed in by hand (the 1NF, update-anomaly and delete-anomaly rows) are dated 18–24 November, which is exactly the "Nov (so far): 4 orders" line. 240 + 4 = the 244 orders the migration loaded. The model reported the data as it is rather than smoothing the gap away.
