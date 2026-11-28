# Step 02 notes: Designing good tools

**Live `/mcp` URL:** https://learn-mcp-step-02.maaz-mcp.workers.dev/mcp

## What changed from step 01

The `greet` and `get_time` demo tools are replaced by four account-notes tools for Stockroom's sales reps. Notes are stored in Workers KV (binding `NOTES`), never in the Worker's memory.

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `account` (case-insensitive), `limit` 1–50 (default 20), `offset` | previews with ids, `total`, `nextOffset` | read-only, idempotent |
| `get_note` | `id` (UUID) | the full note | read-only, idempotent |
| `create_note` | `account` (1–100 chars), `text` (1–2,000 chars) | the new note with its id | write, not destructive |
| `delete_note` | `id` (UUID) | `{ id, deleted: true }` | destructive, idempotent |

Every tool has a `title`, a description that says when to use a sibling tool instead, an `outputSchema`, and returns a short text summary plus `structuredContent`. A missing note returns `isError: true` with a next step ("Call list_notes to find the right id."), and invalid input is rejected before anything is saved.

Files:

- `src/notes-store.ts` — KV reads and writes. Each note is stored under `note:<id>`, with `account`, a short `preview` and `createdAt` in KV metadata, so `list_notes` builds its list from one `list()` call.
- `src/server.ts` — the four tools, registered by the per-request factory.
- `src/bad-tools.ts` — a deliberately bad tool (`notes`), **not registered**, kept for comparison.
- `TOOL-DESIGN.md` — the bad-versus-good comparison and how hosts use annotations.

### Why not memory

Cloudflare runs many copies of the Worker, and any copy can answer any request. A note kept in a variable would live only in the copy that created it, so the next request (often on another copy) would not find it, and it would vanish whenever that copy is recycled. KV is shared by every copy. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## Run and test locally

```powershell
npm install
npm run typecheck
npm test
npm run dev        # http://localhost:8787/mcp, with a local KV store
```

`npm test` runs 6 tests in the Workers runtime (all passing): create, get, list by account and delete; pagination with `nextOffset`; a recoverable error when deleting a missing note; rejection of invalid input; 20 concurrent `create_note` calls that each get their own account back; and 404 for paths other than `/mcp`.

## Deploy

```powershell
npx wrangler kv namespace create NOTES   # once; put the printed id in wrangler.jsonc
npm run deploy
```

Deployed on 2026-11-28 (version `2502c589-e5b2-4732-9d19-7a5afea9ff65`) with the `NOTES` namespace `610ea33bf6df40d3af9ab808f1086e8d`.

Live check with curl: `tools/list` returned the four tools; `create_note` created a note; `get_note` read it back; `delete_note` deleted it; a second `get_note` returned `isError: true` with "Call list_notes to find the right id."

There is no auth until step 04, so anyone with this URL can read and write these notes. Use demo data only.

## Tool-selection prompts for Claude and ChatGPT

Each prompt should make the model pick one specific tool. Run them in order in one chat, because later prompts use notes created earlier.

| # | Prompt | Expected tool |
| --- | --- | --- |
| 1 | "Log a note for Karachi Foods: called Ali, he wants a price list by Friday." | `create_note` |
| 2 | "Also note for Lahore Traders that they asked for a demo next week." | `create_note` |
| 3 | "What have we recorded for Karachi Foods?" | `list_notes` with `account: "Karachi Foods"` |
| 4 | "Show me the full Karachi Foods note." | `get_note` (after `list_notes` if it has no id yet) |
| 5 | "The Lahore Traders demo is cancelled, remove that note." | `delete_note` (the host should ask for confirmation) |

## Results in clients

The connector is named **Stockroom Step 02** in both clients.

| Client | Result | Screenshots |
| --- | --- | --- |
| Claude | All five prompts picked the expected tool: `create_note` twice (Karachi Foods, Lahore Traders), `list_notes` filtered to Karachi Foods, `get_note` for the full note (id `3b98135d-…`), and `delete_note` for the Lahore Traders note. Claude used the tool titles in its labels ("Created … note", "Listed … account notes", "Read … one note", "Deleted … note"). No confirmation dialog appears in the delete screenshot, so the host may already have been set to allow this connector's tools. | `claude.png` (prompts 1–2), `claude-2.png` (prompts 3–4), `claude-3.png` (prompt 5) |
| ChatGPT | All five prompts worked through the **Stockroom Step 02** plugin: both notes were saved, the Karachi Foods list showed "1 note recorded", the full note was shown, and the Lahore Traders note was deleted. ChatGPT folds its tool calls into "Worked for a couple of seconds", so the tool names are not visible in these screenshots; the results match `create_note`, `list_notes`, `get_note` and `delete_note`. ChatGPT also formatted the replies its own way (for example it added a "Contact: Ali" line drawn from the note text). | `chatgpt.png` (prompts 1–2), `chatgpt-2.png` (prompt 3), `chatgpt-3.png` (prompt 4), `chatgpt-4.png` (prompt 5) |
