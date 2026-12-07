# Hooks and recall pipeline

## Purpose

Handles Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) to recall relevant Respire memories, record activity receipts, handle explicit saves, and queue background turn reviews.

## Source files

- [hooks.json](../../hooks.json) — declares command hooks routed to `scripts/hook.mjs`.
- [scripts/hook.mjs](../../scripts/hook.mjs) — entry point for hook events, recall budget enforcement, and explicit save/command routing.
- [scripts/activity.mjs](../../scripts/activity.mjs) — builds activity summary system messages and tracks per-turn usage reports.
- [scripts/memory.mjs](../../scripts/memory.mjs) — validates memory IDs, filters secrets, and verifies candidate/parent rules on save.
- [scripts/runtime.mjs](../../scripts/runtime.mjs) — scoped HTTP RPC client for the local Respire Runtime.
- [scripts/archive.mjs](../../scripts/archive.mjs) and [scripts/codex.mjs](../../scripts/codex.mjs) — detached background review runner on `Stop`.

## Key invariants

- Emit `PreInvocation` recall as a single consolidated `systemMessage` step (`injectSteps.length === 1`), never multiple `PreInvocation` cards or the deprecated `ephemeralMessage` field.
- Begin every injected `systemMessage` with an explicit action header (`Respire · Recall`, `Respire · Remember`, `Respire · Used`, `Respire · Status`, or `Respire · Update`).
- Enforce `maxReferenceChars` (`2400`) and `maxItemChars` (`600`) using Unicode code-point / UTF-16 safe truncation so surrogate pairs are never split.
- Reject or skip secret-bearing inputs (`secret` regex) before recall injection, explicit saves, or background archiving.
- Claim explicit saves on disk by turn hash (`operations/<sha256>.json`) before calling `runtime.remember` so hook replays cannot duplicate writes.
- Do not block `PreInvocation` when Runtime is offline for `/respire-update`.

## Guard tests

- `manifest and hook contract guard` and `activity and silent update notice guard` in [tests/guards.test.mjs](../../tests/guards.test.mjs).
