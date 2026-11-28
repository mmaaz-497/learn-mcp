# Step 04 notes: Authorization with Better Auth and D1

**Live `/mcp` URL:** https://learn-mcp-step-04.maaz-mcp.workers.dev/mcp

**Project defence video:** https://drive.google.com/file/d/1jHs4b6bVCBydlyGDZa-g-ZU3mGd8n3Tz/view?usp=sharing

## What changed from step 03

The notes server is now behind sign-in. Every request to `/mcp` must carry an access token, every tool knows **who** is calling and **for which company**, and each user sees only their own notes.

| Piece | File | What it does |
| --- | --- | --- |
| Auth server | `src/auth.ts` | Better Auth with the `mcp`, `jwt` and `organization` plugins, stored in D1 |
| Sign-in UI | `src/pages.ts` | Our own `/login` and `/consent` pages (Better Auth ships no UI) |
| Tenant context | `src/tenant.ts` | Turns verified token claims into `{ userId, orgId, role }` |
| Router | `src/index.ts` | `requireMcpAuth` on `/mcp`; Better Auth serves `/api/auth/*` and `/.well-known/*` |
| Per-user notes | `src/notes-store.ts` | Every KV key starts with `org:<orgId>:user:<userId>:note:` |
| Admin tool | `src/server.ts` | New `list_company_members`, admin-only |
| Auth schema | `migrations/0001_better_auth.sql` | The 15 auth tables, generated from Better Auth's own config |

## How signing in works

1. Claude or ChatGPT calls `/mcp` with no token. The server answers **401** with
   `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`.
2. The client reads that document, finds the authorization server, and reads its metadata at `/.well-known/oauth-authorization-server/api/auth`.
3. The client registers itself at `/api/auth/oauth2/register` (Dynamic Client Registration), then sends the user to `/api/auth/oauth2/authorize`.
4. Better Auth redirects the browser to our `/login` page with a **signed** copy of the authorize request in the query string, so the page cannot be tricked into continuing a different request.
5. The user signs in (or creates an account) with email and password. Better Auth continues the same authorize request and redirects to `/consent`.
6. The user presses **Allow**. The client receives an authorization code and exchanges it at `/api/auth/oauth2/token` for an access token.
7. Every later request carries that token. `requireMcpAuth` checks its signature (against the JWKS), issuer, **audience** and expiry before any tool runs.

### Client registration: why DCR, not CIMD

The 2026-07-28 spec prefers **Client ID Metadata Documents** (the client's id is a URL to its own description) and allows **Dynamic Client Registration** as a fallback. Better Auth has a CIMD plugin, but it requires a network transport that resolves the metadata URL's hostname once, rejects special-use addresses and pins that address for the connection. Cloudflare Workers' `fetch` cannot do that, and the plugin's docs explicitly warn against "DNS check, then `globalThis.fetch`". So this server advertises DCR instead, which Claude and ChatGPT both support. Registration is open, because MCP clients register before any user has signed in; a client still gets nothing until a signed-in user presses **Allow**, and its redirect URIs are fixed at registration time.

## Who the caller is, on every request

Two sources only, and no tool ever takes a user or company id as an argument:

- **The verified token** gives the user (`sub`) and the company they connected with (`org_id`, added as a custom claim when the token was issued).
- **The `member` table in D1** gives the current role, read again on **every** request. A user who is removed from the company, or demoted from admin, loses that access on their very next call rather than when their token expires.

`resolveTenant()` returns `null` when the user is no longer a member, and the request is refused with a clear message.

## Companies, roles and isolation

- Every new user gets a **personal company** on sign-up and is its **admin** (`creatorRole: "admin"`), so a user always belongs to a tenant.
- Roles are `admin` and `member`. Better Auth's `owner` counts as admin here.
- Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and every list only scans that prefix. Guessing another user's note id does not help: the key is not in your prefix.
- The `note://{id}` resource is served with `cacheScope: "private"`, so no shared cache can hand one user's note to another.
- `list_company_members` queries by the `orgId` from the token, so an admin only ever sees their own company.

## Tests

`npm test` runs 16 tests (all passing):

- **Isolation:** another user in the same company, and a user in a different company, cannot read, list, see as a resource, or delete someone else's note. The KV key is checked to contain both ids.
- **Membership:** a removed member is refused on the next request; a token naming a company the user does not belong to is refused.
- **Roles:** a member calling `list_company_members` gets a `Forbidden (403)` message; an admin sees only their own company's members.
- **OAuth:** `/mcp` with no token and with a made-up token both return 401 with a challenge; the two discovery documents are correct.
- **Sign-up:** a new user ends up as `admin` of a new company.
- **Schema:** `test/auth-schema.test.ts` compares the committed migration against Better Auth's config and prints the missing SQL if a plugin is added later.
- Plus the earlier notes, prompt, concurrency and 404 tests.

## Two bugs the local sign-in run found

Tests alone did not catch these; running the real flow in the MCP Inspector did.

1. **Sign-up failed with a 500.** The session is created *before* the `user.create.after` hook makes the personal company, so `session.activeOrganizationId` was still empty when consent asked for the company. Fixed by reading the user's first company from the `member` table in `consentReferenceId` instead of trusting the session field.
2. **A Workers startup error.** Better Auth tried to seed its `resources` table while the module was first evaluated, which Workers forbids ("Disallowed operation called within global scope"). Fixed with `resourceSeedScope: "process"`, which the Better Auth docs recommend for Cloudflare Workers.

## Security review

| Checked | Result |
| --- | --- |
| Token signature, issuer, expiry | Verified by `requireMcpAuth` against the JWKS, in-process |
| **Audience** | Tokens are bound to exactly `https://…/mcp` (RFC 8707). A token minted for another resource is rejected |
| Token passthrough | Never. The token is only verified here; nothing is forwarded upstream |
| Role checks | Read from D1 per request, never from the token alone and never from tool input |
| Redirect URIs | Fixed when the client registers; Better Auth validates them, and PKCE (`S256`) is required |
| Secrets | `BETTER_AUTH_SECRET` is a Worker secret in production and in `.dev.vars` locally. Only `.dev.vars.example` is committed. The KV namespace id and D1 database id are not secrets |
| Signed OAuth query | `/login` and `/consent` return the signed query untouched; Better Auth verifies its signature and rejects anything else |
| XSS on our pages | Values read from the URL (`client_id`, `scope`) are written with `textContent`, never as HTML, under a strict `Content-Security-Policy` with `frame-ancestors 'none'` |
| CORS | Left to the MCP handler's default. The auth endpoints are browser-navigation flows, not cross-origin API calls |
| Host header | The MCP handler rejects requests with no `Host` header (DNS-rebinding protection) |

Still open, and fine for a bootcamp server: email addresses are not verified (this Worker sends no email), and there is no rate limit on sign-in attempts yet (step 16 hardens this).

## SSO and Enterprise-Managed Authorization

The optional SSO step is **not built** (it needs a test identity provider such as Okta). For the defence, the difference:

- **SSO** (`@better-auth/sso`) lets a client company register its own identity provider (OIDC or SAML), so its staff sign in with their company account. It proves *who the person is*; our server still decides what they may do. A person still clicks through the connector's consent screen.
- **Enterprise-Managed Authorization** is for agents running with nobody to click a button. The company's identity provider issues an **ID-JAG**, which our auth server would trade for one of our own tokens, so an admin authorizes the server once for all staff.

To accept an ID-JAG, our auth server would have to: fetch the identity provider's published keys and check the assertion's signature, issuer, audience and expiry; map its subject (and email, for existing accounts) to a user and a company; confirm that company has enabled this identity provider; and only then issue our own audience-bound token. Better Auth does not support ID-JAG exchange yet, so it is not built here.

## Run and test locally

```powershell
npm install
copy .dev.vars.example .dev.vars    # then put your own BETTER_AUTH_SECRET in it
npx wrangler d1 migrations apply learn-mcp-auth --local
npm run typecheck
npm test
npm run dev                          # http://localhost:8787
```

Test the whole sign-in with the MCP Inspector (`npm run inspector`): add `http://localhost:8787/mcp` as a Streamable HTTP server and connect. The Inspector registers itself, opens the login page, and completes the flow.

## Deploy

```powershell
npx wrangler d1 migrations apply learn-mcp-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET    # a different, long random value
npm run deploy
```

Deployed on 2026-11-28 (version `e96e6c6d-c4e2-4722-8af9-5d38709527ae`). Live check: `/mcp` without a token returns 401 with the right `resource_metadata` URL; both discovery documents are correct; `/login` and `/consent` return 200.

## Connecting from the clients

1. In claude.ai or Claude Desktop: **Settings → Connectors → Add custom connector**, URL `https://learn-mcp-step-04.maaz-mcp.workers.dev/mcp`.
2. Claude opens the sign-in page itself. Create an account (or sign in), then press **Allow**.
3. In ChatGPT: https://chatgpt.com/plugins → **+** → **Add custom MCP server**, same URL, authentication **OAuth**, then install the plugin and sign in.
4. Test prompt for both: "Log a note for Karachi Foods: called Ali, he wants a price list by Friday." Then: "What have we recorded for Karachi Foods?"

Each account now has its own notes: a note created by one account is invisible to another.

## Results in clients

| Client | Signed in | Own notes | Screenshot |
| --- | --- | --- | --- |
| Claude | Yes. The connector **Stockroom Step 04** shows "Connected" with Authorization "Sign-in required", and lists the read-only tools (`get_note`, `list_company_members`, `list_notes`) apart from the write/delete tools (`create_note`, `delete_note`) — the host reading our `readOnlyHint` and `destructiveHint` annotations. | Yes. "Log a note for Karachi Foods…" called `create_note` and saved the note to this signed-in account. | `claude.png` (note created), `claude-2.png` (connector connected, sign-in required) |
| ChatGPT | Yes. The plugin **Stockroom Step 04** is installed under this account after the OAuth sign-in. | Yes. The same prompt called the create tool; ChatGPT asked "Allow ChatGPT to use Stockroom-Step-4?" before the write, because `create_note` is not marked read-only. | `chatgpt.png` (tool call and permission), `chatgpt-2.png` (plugin installed) |
| MCP Inspector (local) | Yes: account created, signed in, consent allowed, token issued | Yes: `list_company_members` returned only this user's company, with role `admin` | |
