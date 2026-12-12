# Hooks and recall pipeline

## Purpose

Handles Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) to recall relevant Respire memories, record activity receipts, handle explicit saves, and queue background turn reviews.

## Source files

- [hooks.json](../../hooks.json) — declares command hooks routed to `scripts/hook.mjs`.
- [scripts/hook.mjs](../../scripts/hook.mjs) — entry point for hook events, recall budget enforcement, and explicit save/command routing.
- [scripts/activity.mjs](../../scripts/activity.mjs) — builds activity summary system messages and tracks per-turn usage reports.
- [scripts/memory.mjs](../../scripts/memory.mjs) — validates memory IDs, filters secrets, and verifies candidate/parent rules on save.
- [scripts/runtime.mjs](../../scripts/runtime.mjs) — pins the Runtime scope and retrieves receipts after uncertain writes.
- [scripts/respire-runtime-client.mjs](../../scripts/respire-runtime-client.mjs) — vendored dependency-free Runtime HTTP client from `respire/packages/plugin-runtime-clients/js`, covering discovery, Bearer authentication, and guarded `/v1` requests.
- [scripts/archive.mjs](../../scripts/archive.mjs) and [scripts/codex.mjs](../../scripts/codex.mjs) — detached background review runner on `Stop`.

## Key invariants

- Emit `PreInvocation` recall as a single consolidated `systemMessage` step (`injectSteps.length === 1`), never multiple `PreInvocation` cards or the deprecated `ephemeralMessage` field.
- Begin every injected `systemMessage` with an explicit action header (`Respire · Recall`, `Respire · Remember`, `Respire · Used`, `Respire · Status`, or `Respire · Update`).
- Enforce `maxReferenceChars` (`2400`) and `maxItemChars` (`600`) using Unicode code-point / UTF-16 safe truncation so surrogate pairs are never split.
- Reject or skip secret-bearing inputs (`secret` regex) before recall injection, explicit saves, or background archiving.
- Claim explicit saves on disk by turn hash (`operations/<sha256>.json`) before calling `runtime.remember` so hook replays cannot duplicate writes.
- Use `/v1/health` for workspace mode and `/v1/agent-config` for account policy. Resolve short IDs through `/v1/memories/resolve` before reading a memory.
- Recheck the pinned scope before and after memory and policy reads, including recall and candidates; discard responses if the account, instance, or generation changes. Background policy tools expose only `readonly` and `memory_off` from agent configuration.
- Share a 100-second abort signal across all foreground save requests, including discovery, review, writes, receipt lookup, and read-back, leaving 20 seconds within the 120-second `PreInvocation` hook limit to report the outcome. Keep operation claims after possibly submitted writes, including cancellation; release claims after definite failures so a later invocation can retry.
- The vendored Runtime client has local extensions for scope checks around reads, an optional shared abort signal, and `writeSubmitted` error metadata at the HTTP submission boundary. Preserve these when updating it.
- Submit `operation_id`, `idempotency_key`, and the pinned `expected_scope` on writes. Transport errors, timeouts, aborts, HTTP 409, or HTTP 5xx after submission trigger a scope recheck and one `GET /v1/memories/receipts/{operationId}` lookup; never resubmit an uncertain write. HTTP 409 (`idempotency_conflict`) may refer to an existing receipt for the same operation or idempotency key, so retain the operation claim and block replay unless absence is verified. Preflight failures and other HTTP 4xx propagate as definite failures without receipt lookup or the archive uncertainty lock. Receipt lookup failures (including HTTP 404), pending receipts, and identity mismatches preserve the original write uncertainty and block further archive writes.
- Do not block `PreInvocation` when Runtime is offline for `/respire-update`.

## Guard tests

- `manifest and hook contract guard` and `activity and silent update notice guard` in [tests/guards.test.mjs](../../tests/guards.test.mjs).
- [tests/runtime.test.mjs](../../tests/runtime.test.mjs) covers authenticated discovery, REST recall and saves, policy gates, scope changes, and uncertain-write receipts with isolated HTTP fixtures.
