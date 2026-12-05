# Eval results: tool and widget selection

The 30 cases are in [tool-selection.json](tool-selection.json). A case passes
when the model's **first** tool call is the expected tool (or one listed in
`alsoAccepted`), with the expected key arguments, and that tool shows the
expected widget.

## Automated run (OpenAI Responses API, remote MCP tool)

`npm run evals` rewrites this section. Full runs are kept in `results/`.

<!-- auto:start -->
Not run yet.
<!-- auto:end -->

## Manual pass in the clients

Run each prompt in a new chat with the step 17 connector attached, and check
**on the server** (Workers Logs, `event = tool.call`) which tool ran, not just
what the chat says.

| Case | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- |
| orders-01 | ✅ `list_orders`, orders table widget | | ✅ `list_orders`, orders table widget | 2026-12-05 17:38, both seen in `sales.audit_log` (ok, 1427 ms and 302 ms) |
| summary-01 | | | | |
| question-01 | | | | |
| policy-01 | | | | |
| form-01 | | | | |
| draft-01 | | | | |
| import-01 | | | | |
| report-01 | | | | |
| members-01 | | | | |
| settings-01 | | | | |

## Description changes made because of a failure

None yet.
