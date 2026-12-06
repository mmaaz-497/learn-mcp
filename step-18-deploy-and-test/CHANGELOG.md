# Changelog

Newest first. One entry per production release (see RELEASE.md).

## 0.18.0 (2026-12-05)

- Staging and production environments, each with its own D1, Neon branch, Hyperdrive, KV, queues, Workflow, rate limits and secrets.
- Queue consumer recognises each environment's queues by name shape (`events-*`, `*-dlq`), not by one fixed name.
- CI: tests on every push, staging on merge to main, cross-tenant suite + smoke + evals against staging, production after approval with automatic rollback.
- No tool, schema or Neon migration changes from step 17.
