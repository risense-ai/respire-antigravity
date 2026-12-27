# Hooks and recall pipeline

## Purpose

Handles Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) to recall relevant Respire memories, record activity receipts, handle explicit saves, and queue background turn reviews.

## Source files

- [hooks.json](../../hooks.json) — declares command hooks routed to `scripts/hook.mjs`.
- [mcp_config.json](../../mcp_config.json) — declares the read-only `respire-memory` stdio MCP server (`scripts/mcp-server.mjs`).
- [scripts/hook.mjs](../../scripts/hook.mjs) — entry point for hook events, OpenAPI v1 title-tier recall, and explicit save/command routing.
- [scripts/openapi.mjs](../../scripts/openapi.mjs) — OpenAPI v1 recall/show helpers, deterministic query cleanup, taxonomy-root filtering, and Runtime-down error formatting.
- [scripts/mcp-server.mjs](../../scripts/mcp-server.mjs) — foreground tools `respire_recall`, `respire_show`, `respire_chain` and `respire_query_log_mark` backed by OpenAPI v1, plus the worker-only archive tool.
- [scripts/activity.mjs](../../scripts/activity.mjs) — builds activity summary system messages and tracks per-turn usage reports.
- [scripts/memory.mjs](../../scripts/memory.mjs) — validates memory IDs, filters secrets, and verifies candidate/parent rules on save.
- [scripts/runtime.mjs](../../scripts/runtime.mjs) — pins the Runtime scope and retrieves receipts after uncertain writes.
- [scripts/respire-runtime-client.mjs](../../scripts/respire-runtime-client.mjs) — vendored dependency-free Runtime HTTP client from `respire/packages/plugin-runtime-clients/js`, covering discovery, Bearer authentication, and guarded `/v1` requests.
- [scripts/archive.mjs](../../scripts/archive.mjs) and [scripts/agy.mjs](../../scripts/agy.mjs) — discover native `agy` and run headless sandbox review on `Stop`. `RESPIRE_AGY_PATH` defaults to `auto`, accepts an absolute existing executable override, and accepts `off` to disable review. `RESPIRE_AGY_MODEL` defaults to `gemini-4-hydrogen-low`.
- [scripts/archive-bridge.mjs](../../scripts/archive-bridge.mjs) — loopback-only HTTP bridge with a random 32-byte Bearer credential and constant-time authentication. Worker MCP exposes only `respire_memory`; foreground MCP retains its four read-only tools.

## Key invariants

- Emit `PreInvocation` recall as a single consolidated `systemMessage` step (`injectSteps.length === 1`), never multiple `PreInvocation` cards or the deprecated `ephemeralMessage` field.
- Begin every injected `systemMessage` with an explicit action header (`Respire · Recall`, `Respire · Remember`, `Respire · Used`, `Respire · Status`, or `Respire · Update`).
- `PreInvocation` auto-recall uses OpenAPI v1 (`POST /v1/memories/recall`) with title-tier injection after deterministic query cleanup and taxonomy-root filtering; model-driven keyword re-queries and on-demand body reads go through the read-only MCP tools (`respire_recall`, `respire_show`).
- Report Runtime connectivity/timeout/auth/readiness failures explicitly in `Respire · Recall` and MCP tool error responses so the user is prompted to start Runtime while keeping chat fail-open.
- OpenAPI v1 recall/read paths rely on `respire-runtime-client.mjs` `containsSecret`. Background writes check both `containsSecret` and `scripts/memory.mjs`'s `secret` regex; explicit saves retain their existing checks.
- Claim explicit saves on disk by turn hash (`operations/<sha256>.json`) before calling `runtime.remember` so hook replays cannot duplicate writes.
- Use `/v1/health` for workspace mode and `/v1/agent-config` for account policy. Resolve short IDs through `/v1/memories/resolve` before reading a memory.
- Recheck the pinned scope before and after memory and policy reads, including recall and candidates; discard responses if the account, instance, or generation changes. Background policy tools expose only `readonly` and `memory_off` from agent configuration.
- Share a 100-second abort signal across all foreground save requests, including discovery, review, writes, receipt lookup, and read-back, leaving 20 seconds within the 120-second `PreInvocation` hook limit to report the outcome. Keep operation claims after possibly submitted writes, including cancellation; release claims after definite failures so a later invocation can retry.
- The vendored Runtime client has local extensions for scope checks around reads, an optional shared abort signal, and `writeSubmitted` error metadata at the HTTP submission boundary. Preserve these when updating it.
- Submit `operation_id`, `idempotency_key`, and the pinned `expected_scope` on writes. Transport errors, timeouts, aborts, HTTP 409, or HTTP 5xx after submission (except the pre-commit responses below) trigger a scope recheck and one `GET /v1/memories/receipts/{operationId}` lookup; never resubmit an uncertain write. HTTP 409 (`idempotency_conflict`) may refer to an existing receipt for the same operation or idempotency key, so retain the operation claim and block replay unless absence is verified. Preflight failures and other HTTP 4xx propagate as definite failures without receipt lookup or the archive uncertainty lock. Receipt lookup failures (including HTTP 404), pending receipts, and identity mismatches preserve the original write uncertainty and block further archive writes.
- HTTP 503 with phase `queue_timeout`, `queue_full`, `store_not_ready`, `check_timeout` or code `index_pending` leaves work pending without receipt lookup. Archive diagnostics may include integer `http_status` and validated `server_phase` from the original failure.
- Do not block `PreInvocation` when Runtime is offline for `/respire-update`.
- Discover `agy` in absolute `PATH` directories, then Windows local app installation directories or POSIX `~/.local/bin/agy`. Only Windows `.cmd` and `.bat` launchers use `cmd.exe`; native executables run directly.
- Worker hooks return an empty object before reading stdin when `RESPIRE_ARCHIVE_WORKER=1`. The worker receives its bridge URL and credential only through environment variables.
- Archive Step A saves one sourced trivial process diary after policy and exploratory recall. Recall hits never add candidate-body gates, and diaries require neither taxonomy nor a parent.
- Step B updates existing records after reading their bodies, forwarding `expected_revision` in PATCH. New important records require taxonomy, a read parent and content-matching candidate review with its review token. Only candidates add required merge reads: the top five scores at least 0.75, or the top five candidates if none qualify.
- Uncertain writes take precedence over all other results. Verified saves remain stored when later work hits the 32-call budget or remains pending, with `pending_important` and a short reason. Never downgrade durable knowledge to a diary or skip the process diary because durable review is pending.
- Archive diagnostics contain IDs, status, reason, call count, model, elapsed milliseconds and redacted stderr tails, never conversation prose or credentials. Clean native review conversations only for strict UUID identifiers, with a 10-second cleanup bound.

## Guard tests

- `manifest and hook contract guard` and `activity and silent update notice guard` in [tests/guards.test.mjs](../../tests/guards.test.mjs).
- [tests/runtime.test.mjs](../../tests/runtime.test.mjs) covers authenticated discovery, REST recall and saves, policy gates, scope changes, and uncertain-write receipts with isolated HTTP fixtures.
- [tests/archive.test.mjs](../../tests/archive.test.mjs) covers native discovery and execution, isolated review gates, updates, bridge authentication, worker MCP forwarding, recursion prevention and partial results.
