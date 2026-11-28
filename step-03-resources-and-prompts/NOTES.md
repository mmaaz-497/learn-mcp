# Step 03 notes: Resources and prompts

**Live `/mcp` URL:** https://learn-mcp-step-03.maaz-mcp.workers.dev/mcp

## What changed from step 02

The four notes tools stay. The same notes are now also reachable two more ways:

- **Resources:** every note is a resource at `note://{id}` (a resource template). `resources/list` returns the 50 newest notes, named `"<account>: <preview>"`. `resources/read` returns the note as plain text with its account and date on top. An unknown id returns the spec's resource-not-found error: under 2026-07-28 that is `-32602` (Invalid Params) with the requested URI in `error.data`; older servers sent `-32002`.
- **A prompt:** `summarize_notes`, with one optional argument, `account`. It builds a user message that asks the model to call `list_notes` (filtered to that account), read cut-short notes with `get_note` or their `note://` resource, and reply with an overview, follow-ups, open requests and accounts needing attention.

The bootcamp's README asks for an optional *tag* argument. Our notes are grouped by **account**, not tags, so the account plays the role of the tag here.

All notes share the `NOTES` KV namespace with step 02.

## The three primitives, and who controls each

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| Tool | The **model**, while it works on the user's request | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The **app or the user**, who attaches it to the chat on purpose | `note://{id}` |
| Prompt | The **user**, who picks it (often from a slash or `+` menu) | `summarize_notes` |

## List-changed notifications

When `create_note` or `delete_note` changes the set of notes, the server calls `handler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed`. The handler is created once at module level in `src/index.ts`; `src/notifications.ts` passes that call to the tools without a circular import.

The notification only reaches clients that have an open `subscriptions/listen` stream **on the same copy of the Worker**. `handler.notify` writes to the streams held in that copy's memory; a client whose stream is open on another copy, or a client with no stream at all, does not hear it. That is fine for this step: notes are not urgent, and every client sees the new list the next time it calls `resources/list`. Reaching every copy would need a shared broadcaster, such as a Durable Object (step 11) or Events (step 15).

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the 2026-07-28 spec and not deprecated, but few servers ship them, because:

- **The user must find and pick them.** A prompt does nothing until a person opens a menu, finds it and fills in its arguments. Most users never look.
- **Clients show them differently, or not at all.** Some show prompts as slash commands, some in a `+` menu, and some not at all, so a prompt cannot be relied on to reach users.
- **They only add text once.** A prompt pastes a fixed message at the start of a task; it cannot teach the model how to handle the next similar request on its own.

A **skill served over MCP** (step 10) solves the same problem the other way round:

| | Prompt (`summarize_notes`) | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, by hand | The model, when the task matches the skill's description |
| When it loads | Only when the user runs it | Its short description is always visible to the model; the full instructions load only when needed |
| Across clients | Depends on each client's prompt UI | Served as `skill://` resources and read with `resources/read`, which works wherever resources do |

So for a reusable procedure such as "write a weekly summary of sales notes", a skill is now the better fit. We keep one prompt here to learn the primitive.

## Tool, resource or prompt? A review of every feature

| Feature | Primitive | Why |
| --- | --- | --- |
| List notes | Tool (`list_notes`) | The model needs to search and filter by account while answering, with arguments it chooses. |
| Read one note | Tool (`get_note`) **and** resource (`note://{id}`) | The tool lets the model fetch a note when it decides to; the resource lets the user attach a specific note on purpose. Both are useful, so both stay. |
| Create a note | Tool (`create_note`) | It changes data. Resources and prompts must never have side effects. |
| Delete a note | Tool (`delete_note`) | It changes data and is destructive, so it must be a tool, where the host can ask for confirmation. |
| Weekly summary | Prompt (`summarize_notes`) | A task the user starts by choice. In step 10 this should **move to a skill**, so the model can use it without the user opening a menu. |

Suggested moves: the summary prompt should become a skill in step 10. Nothing else should move: data changes must stay tools, and the note resource complements `get_note` rather than replacing it, because not every client lets users attach resources yet.

## Run and test locally

```powershell
npm install
npm run typecheck
npm test
npm run dev        # http://localhost:8787/mcp
```

## Deploy

```powershell
npm run deploy
```

Deployed on 2026-11-28 (version `394077f6-292f-43bc-825d-d29fa0a7f6f0`), sharing the step 02 `NOTES` KV namespace.

Live check with curl: `resources/list` returned the existing Karachi Foods note as `note://44e6f686-…`; `resources/read` returned its account, date and text; `prompts/list` returned `summarize_notes` with its optional `account` argument; `prompts/get` built the summary message; `tools/list` still returned the four notes tools.

`npm test` runs 10 tests (all passing): the four step 02 notes tests, resources (list, template, read, and not-found as `-32602` with the URI), the prompt (listed with its optional argument, and built with and without an account), 20 concurrent calls, and 404 outside `/mcp`.

## Results in clients

| Client | Resource attached | Prompt run | Screenshot |
| --- | --- | --- | --- |
| Claude | Yes. The Karachi Foods note was attached from the connector as a resource (shown as a card above the message), and Claude answered "What does this note ask for?" from it: send a price list by Friday. | Yes. `summarize_notes` was picked from the menu and arrived as an attachment; Claude then called the notes tools and replied with the requested sections (overview, follow-ups, open requests, accounts needing attention). The step 02 connector was also enabled in that chat, so Claude used both; only the step 03 connector is needed. | `claude.png` (resource), `claude-2.png` (prompt) |
| ChatGPT | No. ChatGPT's custom MCP plugin shows the server's **tools** only; it offers no way to browse or attach `note://` resources. | No. MCP prompts do not appear anywhere in ChatGPT's UI. The same result is reachable by asking in plain words: "@Stockroom Step 03 Summarize our sales notes for Karachi Foods." made ChatGPT call the notes tools and reply "1 sales note recorded" with the request (price list), deadline (Friday) and follow-up action. | `chatgpt.png` (summary through tools) |
| MCP Inspector 2.17.0 (against the live URL) | Yes. The **Resources** tab lists one URI and the `note://{id}` template (both titled "Sales note"); opening the URI shows "Account: Karachi Foods", the saved date and the note text as `text/plain`. | Yes. The **Prompts** tab shows "Summarize sales notes" with its optional `account` argument; with `Karachi Foods`, **Get Prompt** returns the user message that calls `list_notes` with that account, reads cut-short notes with `get_note` or `note://`, and treats note text as information, not instructions. The Inspector still connects with protocol `2025-11-25` (marked LEGACY). | `inspector.png` (resource), `inspector-2.png` (prompt) |
