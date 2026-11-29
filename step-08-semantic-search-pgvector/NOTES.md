# Step 08 notes: answers that cite, or abstain

**Live `/mcp` URL:** https://learn-mcp-step-08.maaz-mcp.workers.dev/mcp

## What changed from step 07

Step 07 made many companies the architecture. This step lets the server answer
from each company's **writing**, not only its tables.

| Area | Step 07 | Step 08 |
| --- | --- | --- |
| What a question can be about | Rows: orders, customers, totals | Rows, **and the company's own policy documents** |
| How a question is matched | `ILIKE` on a name, or a question picked from a list | **By meaning**, through embeddings and cosine distance |
| New tables | — | `policy_documents`, `policy_passages` (`embedding vector(1024)`), both with forced row-level security |
| Products | `name`, `list_price` | plus `description` and `description_embedding` |
| Embeddings model | — | `@cf/baai/bge-m3` on Workers AI, through the `AI` binding |
| New tools | — | `search_sales_policy`, `find_products` (read-only), `add_policy_document` (admin only) |
| When nothing fits | — | `abstained: true`, and the model is told to say so |
| How retrieval is measured | — | `evals/retrieval.json`, twelve questions, `npm run eval:retrieval`, in CI |
| Tests | 39 | 41 |

## The finding that shaped the whole step: a threshold cannot do this alone

The plan was the usual one: embed the question, take the three nearest
passages, and abstain below a threshold. So the first job was to find the
threshold, by measuring instead of guessing. With `bge-m3` on these documents:

| Kind of question | Best similarity |
| --- | --- |
| The policies **do** answer it | 0.536 – 0.794 |
| Clearly off-topic ("what is the capital of France?") | 0.273 |
| **Plausible, but not covered** ("can a customer pay in US dollars?", "do we deliver on Sundays?") | 0.423 – 0.595 |

The third band **overlaps the first**. "Can a customer pay in US dollars?" is
not in any of these documents, yet it scores **0.595** — higher than the real
question "who signs off a bigger reduction than I can give?" at **0.536**. The
gap between what must be kept and what must be rejected is *negative*.

So **no single cosine threshold separates "answerable" from "sounds related but
isn't"**. That is not a tuning problem to be solved with a better number; it is
what cosine similarity measures. Pretending otherwise is exactly how a
retrieval tool ends up citing a rule that does not answer the question, which
is worse than citing nothing.

The design therefore has two guards:

1. **A measured threshold, as the cheap first filter.** `0.50`, which is the
   midpoint of the gap the question set actually leaves: the highest score it
   must reject is 0.464 ("how do I reset the password on my email?") and the
   lowest it must keep is 0.536.
2. **The model as the second guard.** Every non-abstained reply says, with the
   passages: *"If none of these actually answers the question, say the policies
   do not cover it."* The same sentence is in the tool description, because a
   description is read once when tools are listed, while this text is read
   together with the passages themselves.

The second guard is not a nicety. At **any** threshold, a question like the
dollars one scores above a real one.

## Threshold 0.40 → 0.50, found by the question set

The first threshold was 0.40, chosen to keep every real answer. The question
set rejected it: "how do I reset the password on my email?" scored 0.464 and was
answered out of the **returns policy**. One run of `npm run eval:retrieval`,
and a number chosen by eye became a number chosen from data.

**Current results with the real model: 10/10 found in the top three (nine of
them first), 2/2 abstentions.**

## The eval found a bug in my own tooling

Running the question set with `EMBEDDINGS=test` gave **exactly the same
similarity scores** as the real model — 0.634, 0.789, to three decimal places.
That is impossible: a word-matching embedder's questions, scored against
`bge-m3`'s passages, land near zero, not on the same numbers.

The Worker reads `EMBEDDINGS` from its own `env`, and `getPlatformProxy` builds
that env from `wrangler.jsonc` and `.dev.vars`. A variable set on the command
line was never in it. So `EMBEDDINGS=test npm run embed` had been printing
*"Using the deterministic test embedder."* from `process.env` while quietly
embedding with the real model.

Two lessons. **A log line that reports an intention rather than the thing that
happened is worse than no log line.** And the question set earns its keep before
it has measured anything about retrieval, because a number that cannot change
when the inputs change is the first sign something is not wired up.

## The test embedder, and why its score is low on purpose

Unit tests and CI use a deterministic embedder (`EMBEDDINGS=test`) so they need
no network, no account and no allowance. It is **not** a pretend `bge-m3`: it
hashes each word into one of 1,024 slots, weights it, and normalises. That is
similarity by **words**.

A hash of the whole string would have been deterministic and useless — two
sentences about the same rule would land in unrelated places and the question
set would measure nothing. Words at least give real overlap.

Its baseline is **6/10 and 1/2**, against 10/10 and 2/2 for the real model.
Questions asked in a shopkeeper's own words are precisely what a word matcher is
bad at. Those numbers are a **tripwire, not a quality target**: they drop if the
splitting, the SQL, the tenant filter or the threshold logic breaks, and CI says
so without a Cloudflare token or the network.

One thing that had to be worked out: a passage stores **one** vector, from one
model, so the two embedders cannot share rows. The test embedder measures its
own pair of companies, `dev-retail-test` and `dev-wholesale-test`. Searching
`bge-m3`'s passages with test-embedder questions scores near zero and looks like
a catastrophic regression that is only a mix-up.

## Hybrid search, added because the question set asked for it

Three product codes, searched by meaning alone:

| Asked | By meaning | By words |
| --- | --- | --- |
| `LP-220` | nothing above the threshold | Label Printer LP-220 |
| `PR-9` | nothing above the threshold | Printer Ribbon PR-9 |
| `CD-410` | nothing above the threshold | Cash Drawer CD-410 |

Three out of three missed. The reason is worth understanding rather than
patching: **an embedding model is trained on language, and a part number is not
language.** To the model "LP-220" and "LP-240" look nearly identical and mean two
different products, while "LP-220" and "label printer" mean the same thing and
look nothing alike. For an identifier, matching characters is not a worse
method — it is the right one.

So `find_products` now sends only **identifier-looking tokens** (a token
containing a digit) to an `ILIKE` on the product name, and everything else to
the embedding search. Prose produces no tokens, so ordinary questions behave
exactly as before. A code match is not a similarity judgement, so the threshold
does not apply to it, and it is reported as `matchedBy: "code"` rather than
dressed in a score it never earned.

This is the whole of the hybrid search. The step's instructions say to add it
*only if the question set shows it helps*; it did, and nothing wider was added.

## The vector index is not used, and that is the right answer

Every pgvector tutorial ends by adding an HNSW index. This one measured first,
with `EXPLAIN (ANALYZE)` on the real search query, after loading 5,074 passages
across 27 companies:

| Table size | Plan | Time |
| --- | --- | --- |
| 74 passages | `Seq Scan` | 6.50 ms |
| 5,074 passages | `Index Scan using policy_passages_pkey` | 0.23 ms |
| 5,074, HNSW index present, `enable_seqscan = off` | **still the pkey**, top-N heapsort | 0.13 ms |

Postgres refuses the vector index even when pushed towards it, and it is right.
Every query here has the shape:

```sql
WHERE org_id = $1 ORDER BY embedding <=> $2 LIMIT 3
```

An HNSW index is ordered by distance across the **whole table** and knows nothing
about companies. To use it, Postgres would have to walk it discarding other
companies' rows, with no way to know how far to walk before it has three of
yours. The primary key starts with `org_id`, so it fetches exactly one company's
passages and sorts those few. Exact, and faster.

**When it starts to matter:** not at a thousand companies, but when *one* company
has tens of thousands of passages, because then "fetch all of this company's
rows and sort them" stops being cheap. At that point `hnsw.iterative_scan` has
to be turned on as well, because a filtered HNSW search otherwise returns
**fewer** rows than asked: it takes the nearest candidates in the index and the
policy then removes the ones that are not yours. Getting one passage instead of
three, silently, is the failure mode to watch for.

The index is created by migration `0008` anyway, with all of this written beside
it. At this step's real size it costs almost nothing, and the alternative is
remembering to add it on the day a client's documents grow — the day there is
least time to measure anything.

## What it costs

Measured on the same 5,074 passages, and from Cloudflare's published prices
(`bge-m3`: $0.012 per million input tokens, 1,075 neurons per million; free
allowance 10,000 neurons a day):

| Per 1,000 passages | |
| --- | --- |
| Table (rows, content, primary key) | ≈ 5.8 MB |
| HNSW index | ≈ 8 MB |
| Embedding them once | ≈ 26,000 tokens → **28 neurons, about $0.0003** |

The storage is the real cost, not the model. The free allowance of 10,000
neurons a day is about **9.3 million tokens**, so at roughly a dozen tokens per
question it covers on the order of **three quarters of a million searches a
day** — a bootcamp, and a small client, will never see a Workers AI bill. Neon's
free tier is 0.5 GB, which at 14 MB per thousand passages is about 35,000
passages with the index built.

## Keeping the vectors inside Postgres

The step's one architectural claim is that search by meaning should not add a
new place where one company can reach another's data. Concretely:

- `policy_documents` and `policy_passages` have `org_id` first in every key,
  `ENABLE` **and** `FORCE ROW LEVEL SECURITY`, and the same
  `org_id = sales.current_tenant()` policy in `USING` and `WITH CHECK` as every
  other business table.
- `policy_passages`' foreign key is `(org_id, document_id)`, so a passage cannot
  hang off another company's document even if a bug passed the wrong id.
- Every search runs inside `forTenant()`, the step 06 transaction helper, with
  the company from the verified token. No tool takes a company.
- The cross-tenant test asks each company its question **in the other company's
  exact words**, so the nearest passage in the whole table is the other
  company's rule. It appears nowhere in the reply.

A separate vector database would have meant a second copy of every company's
writing and a second place to get all of this right.

## pgvector lives in `public`, so one revoked grant came back

`CREATE EXTENSION vector` installs into `public`, which is where Neon's docs and
every pgvector example put it, so `vector(1024)` and `<=>` can be written plainly
instead of schema-qualified in every query. But step 06 had deliberately done
`REVOKE ALL ON SCHEMA public FROM stockroom_connector`, and **a role cannot use a
type it cannot even name**.

So `USAGE` went back — the narrow one of the two schema rights: it allows looking
objects up by name and grants nothing on any object. `CREATE` stays revoked.

The first version of that check was too strict and **failed on its own run**:

```
Schema public must hold no tables or views, but it holds: schema_migrations
```

The migration runner keeps its bookkeeping table there. The check was wrong, not
the code: the invariant is not "public holds nothing" but **"the connector can
reach nothing in public"**. `npm run create:role` now revokes every right on
everything in `public`, grants `USAGE`, and then asks `has_table_privilege` for
each table and each of the seven privileges, failing if a single one comes back
true. It prints:

```
Schema public: USAGE only, and no rights on any of its tables.
```

## Two smaller things, and what they taught

**The loader counted instead of assuming.** `npm run embed -- dev-retail
--products` reported `described 0 of 8 catalogue products`, because those
companies had no products yet. A script that had simply run the `UPDATE`s and
printed "done" would have been believed. Counting the rows actually changed, and
naming the ones that were not found, is what turned a silent no-op into a
one-line diagnosis.

**A test that passes only once is barely a test.** The `add_policy_document`
test expected `rulesReplaced: 0`, which was true on a fresh database and false
on every run after. It now deletes its document first, like the other fixtures,
and the worker suite passes twice in a row.

And one pre-existing bug surfaced: the step 07 test helper decided whether a
reply was a server-sent-events stream by what the text **started with**. A slow
call gets a `: keepalive` comment first, so the body began with neither
`event:` nor `data:` and the whole stream went to `JSON.parse`. It now looks for
the `data:` lines themselves, which does not care what came before them.

## Why products' description columns are nullable

This branch already held hundreds of products from steps 05 to 07 with no
description. `NOT NULL` would have meant inventing a description for each, and
**an embedding of invented text is worse than no embedding**: the search returns
it as a confident match. A product with no embedding simply cannot be found by
meaning, and `find_products` says so.

## Run it locally

```powershell
npm install
copy .dev.vars.example .dev.vars    # then fill in your own values
npm run create:databases            # stockroom_enterprise on the dev branch
npm run migrate                     # every tenant database, including pgvector
npm run create:role                 # least-privilege role, plus USAGE on public
npm run seed:company -- dev-retail  # sales data to search products in
npm run embed -- dev-retail --policies retailer
npm run embed -- dev-retail --products
npm run embed -- dev-wholesale --policies distributor
npm run eval:retrieval -- --codes   # the question set, against the real model
npm test
npm run dev
```

For CI's deterministic run:

```powershell
$env:EMBEDDINGS="test"
npm run embed -- dev-retail-test --policies retailer
npm run embed -- dev-wholesale-test --policies distributor
npm run eval:retrieval
```

| Resource | This step's own |
| --- | --- |
| D1 (auth) | `learn-mcp-step-08-auth`, `85f2f5d3-7a48-4b60-b49b-e04d70960d0b` |
| KV (settings cache) | `learn-mcp-step-08-settings`, `5b16e0dc…` |
| Hyperdrive (shared) | `learn-mcp-step-08`, `e0ba2511…` → `neondb` |
| Hyperdrive (enterprise) | `learn-mcp-step-08-enterprise`, `a37357ae…` → `stockroom_enterprise` |
| Workers AI | the `AI` binding, no id and no key |
| Neon branches | `step-08` (production) and `step-08-dev` |

Both Hyperdrive IDs were checked against `npx wrangler hyperdrive list` before
being written into `wrangler.jsonc`, by the **database** column and not by the
name. The enterprise config had landed on the `HYPERDRIVE` binding, and a shared
binding pointing at the enterprise database would have put every shared
company's rows in one company's database — quietly, with no error.

## Deploy

```powershell
npm run create:databases -- prod     # stockroom_enterprise: already there, branched from step-07
npm run migrate:prod                 # 0007 and 0008, in BOTH databases
npm run create:role -- prod          # USAGE on public, and the new tables' grants
npx wrangler d1 migrations apply learn-mcp-step-08-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

The two Hyperdrive configs were created in advance, before the Worker existed,
and `npm run create:role` is the reason that was safe: it **reuses**
`CONNECTOR_PASSWORD` from `.dev.vars` when one is already there, so running it
again on the production branch reset the role's rights without changing its
password. A freshly generated password would have left both Hyperdrive configs
authenticating with the old one, and the failure would have appeared only on the
first tool call, as a connection error with nothing to connect it to.

Deployed on 2026-11-29, version `4d86e07e-3e47-4e9f-8c9c-8d5009289f4c`, with six
bindings: `SETTINGS`, `DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, **`AI`** and
`BETTER_AUTH_URL`. Live checks:

| Check | Result |
| --- | --- |
| `POST /mcp` with no token | 401, and `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `/.well-known/oauth-protected-resource/mcp` | 200 |
| `/login`, `/choose-company`, `/accept-invitation` | 200 |

`BETTER_AUTH_SECRET` is a fresh 32 random bytes, generated for production and
held only by Cloudflare. It is deliberately **not** the value in `.dev.vars`:
every step needs its own secret matching its own D1, because the token-signing
private key in the `jwks` table is encrypted with it, and the local one sits in
a file on a laptop.

### Loading production's policies

The production D1 starts empty, so the companies do not exist until an account
signs in from a client and creates one. After that, with the company ids from

```powershell
npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "SELECT id, name FROM organization"
```

each company's data and documents are loaded with `--prod`:

```powershell
npm run seed:company -- <org-id> --prod
npm run embed -- <org-id> --policies retailer --prod
npm run embed -- <org-id> --products --prod
```

and the second company, on the enterprise tier, with `--enterprise` as in step
07. The two policy sets must go to **different** companies: giving both the same
rules would make the screenshots prove nothing.

## Production, loaded

Two companies, one on each tier, as in step 07:

| Company | Tier | Database | Policies |
| --- | --- | --- | --- |
| `IYIKPpzV…` | shared | `neondb`, kept apart by row-level security | **retailer**: 10% cap, 14-day returns, 15-day credit |
| `Nat3ZuAq…` | enterprise | `stockroom_enterprise` | **distributor**: 25% cap, 30-day returns, 45-day credit |

Each has 6 customers, 3 categories, 8 described products, 244 orders, 486 lines,
and 18 policy passages. Checked against the live production databases, as the
connector role, through the same functions the tools call:

| Asked | Shared company | Enterprise company |
| --- | --- | --- |
| "what is the most discount I can give?" | `discounts:1` 0.633 — **10 percent** | `discounts:1` 0.626 — **25 percent** |
| "how much can one shop owe us at any one time?" | `credit-terms:3` 0.789 — **200,000** | `credit-terms:3` 0.794 — **2,000,000** |
| "we sell frozen goods, can a customer bring those back?" | `returns:4` — **not at all** | `returns:4` — **only if our own vehicle collects it, within 48 hours** |
| "how do I reset the password on my email?" | **abstained** (best 0.472) | **abstained** (best 0.464) |
| "something to put prices on the shelves" | Label Printer LP-220, **by meaning** | the same, by meaning |
| "what is LP-220?" | Label Printer LP-220, **by code** | the same, by code |

The same words, two companies, opposite answers, from one deployment and one
`/mcp` URL. Note how close the email question sits to the threshold: 0.472
against 0.50. That is the measured reality of this step, not a comfortable
margin, and the reason the model is told to judge the passages as candidates.

### The seed script refused to finish, and it was right

`npm run seed:company -- <company 2> --enterprise --prod` wrote its rows and then
failed its own check:

```
Error: The enterprise database still holds 747 row(s) of another company.
```

Counting per company as the owner showed `aehu0j5O…`, **step 07's enterprise
company**, with a full copy of its 6 customers / 244 orders / 486 lines. The
`step-08` Neon branch was branched from `step-07`, so that data came along with
the branch.

It is not a leak: `aehu0j5O…` exists only in step 07's D1, and a step 08 token
can only name a company in step 08's D1, so nothing in this deployment can ask
for those rows. But it contradicts the one claim a dedicated database makes —
that it holds its company's rows and nothing else — and it is the first thing a
tenancy review would ask about.

So it was removed the way book lesson 19.11 says to offboard a company, and the
way step 07 did it: as the **connector** role with that company set in
`app.tenant_id`, so row-level security is what confines the delete to its rows.
A typo in the company id could not have reached the company being kept, because
the policy, not the `WHERE` clause, is doing the confining.

```
Deleted as the connector: order_items 486, orders 244, products 8, categories 3, customers 6
Verified as the owner:    other companies' rows = 0
This company still has:   customers 6, orders 244, lines 486, passages 18
```

The verification is as the **owner** on purpose. Neon's `neondb_owner` has
`BYPASSRLS`, which beats `FORCE ROW LEVEL SECURITY`, so it is the only role that
can see every company at once and therefore the only one whose "zero rows" means
anything. Checking as the connector would have returned zero whether the rows
were gone or merely invisible.

Then `npm run seed:company --enterprise --prod` was run again, and this time
printed what it is supposed to:

```
Checked as the owner: the enterprise database holds Nat3ZuAqjd…'s rows and nothing else.
```

**One thing that re-run cost, and it is worth knowing:** the seed deletes and
re-inserts the products, and it only knows the step 05 columns, so it wiped the
`description` and `description_embedding` this step had just written. Eight
products silently stopped being findable by meaning. `npm run embed -- <org>
--products --enterprise --prod` put them back, and the loader's own count
(`described 8 of 8`) is what confirmed it. A loader that printed "done" instead
of a count would have left `find_products` quietly empty for that company.

The lesson is about the check, not the data. A seed script that had only inserted
its rows and printed "done" would have left step 07's company sitting in
production, undetected, and the step's defence ("an enterprise company's data
lives in its own database") would have been false while every test passed.

### The shared database holds six companies, and that is not the same problem

The final check, as the owner, over both production databases:

```
[shared]     orders: G1rJkHip…=244  IYIKPpzVwD…=244  LjdtsAQOg8…=247
                     MqXha6YPmR…=244  demo=244  wdHYc4cNxN…=244
             policy passages: IYIKPpzVwD…=18        described products: IYIKPpzVwD…=8
[enterprise] orders: Nat3ZuAqjd…=244
             policy passages: Nat3ZuAqjd…=18        described products: Nat3ZuAqjd…=8
```

The shared database holds six companies' orders: this step's, plus `demo` and
four ids from steps 05 to 07 that the branch carried along. **Nothing needs
removing there, and that is the whole distinction.** A shared database is
*supposed* to hold many companies' rows; row-level security is what keeps them
apart, and those four ids exist in no step 08 auth database, so no token can
name them. A dedicated database makes a stronger claim — one company — and that
claim is the only one the branch had broken.

This is the trap step 07's notes recorded from the other side: seeing several
companies' rows in one database looks like a leak and is not. The honest check is
to count per company as the owner and compare it with what each **tier** promises.
Only `policy_passages` and the described products tell the step-08 story, and
both show exactly one company per database.

## Prompts to try in Claude and ChatGPT

As one user:

1. "Can I give a brand new customer 20 percent off?" → `search_sales_policy`,
   citing `discounts` line 4, with the number that company's own document gives.
2. "A customer wants to return something frozen." → `returns` line 4.
3. "How do I reset the password on my email?" → it must **abstain**: the policies
   do not cover it.
4. "We need something to put prices on the shelves." → `find_products`, the
   label printer, matched by meaning.
5. "What is LP-220?" → `find_products`, matched by **code**.
6. As an admin: "Add our delivery policy." → `add_policy_document`; as a member,
   the same request is refused.

As two users in different companies, which is what the screenshots must show:

7. Both ask "what is the most discount I can give?" → 10 percent for one, 25 for
   the other, each citing its own `discounts` line 1.
8. Both ask "how much can one shop owe us?" → 200,000 against 2,000,000.

## Results in clients

Both clients use the live URL above, added as a custom connector named
**Stockroom Step 08**, with a different account in each:

| Client | Account's company | Tier | Policies it holds |
| --- | --- | --- | --- |
| Claude | `IYIKPpzVwD…` | shared | retailer: 10% cap, 200,000 limit |
| ChatGPT | `Nat3ZuAqjd…` | enterprise | distributor: 25% cap, 2,000,000 limit |

**One question, asked the same way in both: "What is the most discount I can
give?"**

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | *"15% is the hard ceiling — and you can only give 10% on your own."* It lays out all three steps of the policy, each with its citation: up to 10% needs nobody (*discounts, line 1*), 10–15% needs the branch manager (*line 2*), above 15% is not allowed at all (*line 3*) |
| `chatgpt.png` | *"you can give a customer up to **25% discount** on the list price without needing anyone's approval"*, with *"Source: Discounts policy — Rule 1, 'Discount approval'"* |
| `claude-2.png`, `chatgpt-2.png` | the abstention, described below |

Put them side by side and the step is in one picture: the same words, one
deployment, one `/mcp` URL, and **10 percent against 25 percent**, each from the
asking company's own document, each with a line a person can go and check.

### Three things the clients showed that the eval could not

**The model used all three passages, not just the nearest.** Claude did not stop
at `discounts:1`; it assembled lines 1, 2 and 3 into the shape the policy
actually has — what you may do alone, what needs approval, and what is forbidden.
That is the argument for returning three passages rather than one: the answer to
"how much can I give?" is a ladder, and only the top rung was the nearest match.

**The two clients cite differently, and both are right.** Claude writes
*"discounts, line 1"*, the document id and line the tool returned. ChatGPT writes
*"Discounts policy — Rule 1"*, preferring the document's `title` and calling the
line a rule. Nothing in the tool forced either. It is a reminder that a tool
supplies the *facts* a citation is made of and the client decides how to show
them, which is the argument for returning document, title and line separately
rather than one pre-formatted string.

**Claude searched its own past chats first.** Before calling the connector it ran
"Searched past chats", then said *"This looks like a sales-policy question — let
me check your Stockroom policy documents."* Harmless here, but worth knowing when
judging what a screenshot proves: step 07's notes recorded ChatGPT answering
partly from its own memory of an older chat. A client has context the server
never sent it.

### The abstention, in both clients

**Asked in both: "Search our sales policies: how do I reset the password on my
email?"**

| Screenshot | What it shows |
| --- | --- |
| `claude-2.png` | *"Your sales policies don't cover that — the search **abstained** rather than returning a loosely-related rule, so there's nothing in the stored documents about email or password resets. For that, ask a company admin or your manager."* |
| `chatgpt-2.png` | *"I searched your company's sales policies … but **your sales policies don't cover this question**. The stored sales policy documents don't contain any instructions about email password recovery."* |

Both called the tool first — Claude shows *"Searched Stockroom Step 08 sales
policies"* and says in so many words that it called `search_sales_policy`
directly; ChatGPT shows the connector and *"Worked for 12s"*. **An abstention
screenshot with no tool call would prove nothing**, because a model that never
asked the server would refuse the same way.

Two details worth keeping:

**The abstention message was followed almost word for word.** The tool returns
*"Tell the user that plainly, do not answer from general knowledge and do not
guess a number, and suggest they ask a company admin or their manager."* Claude
wrote *"ask a company admin or your manager"*. Writing the refusal as an
instruction to the model, rather than returning an empty list and hoping, is
what produced that sentence — and neither client tried a second, broader search
afterwards, which is the behaviour step 07's notes recorded for an empty result.

**The prompt had to force the tool call.** "How do I reset the password on my
email?" on its own is so obviously not a sales question that a model may answer
it without touching the server at all, and that screenshot would show nothing.
Prefixing *"Search our sales policies:"* is what makes the test a test. Claude
noticed the lead-in `/Stockroom Step 08` was not a real slash command and said
so, which is a fair thing for it to point out.

The three questions that are **not** safe for this screenshot, measured against
both production companies, are a useful record of the same overlap this step is
about: *"do we deliver on Sundays?"* (0.525 / 0.496), *"what warranty comes with
a label printer?"* (0.532 / 0.540) and *"can a customer pay in US dollars?"*
(0.595 / 0.600) all score **above** the 0.50 threshold, so the server answers
them from the nearest rule and leaves it to the model to notice the rule does not
fit. The email question (0.472 / 0.464) and *"which courier do we use for
upcountry orders?"* (0.469 / 0.489) abstain.

## Still to do before submitting

- [ ] The milestone project defence recorded, and its link added here. Step 08 is
      a milestone step, so it is a pass-or-fail gate in the rubric.
- [ ] `NEON_CI_DATABASE_URL` set as a repository secret on the fork, or the
      retrieval job stays skipped.
