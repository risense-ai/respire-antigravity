# Self-update and release packaging

## Purpose

Checks GitHub Releases quietly in the background at `SessionStart`, surfaces an update notice only when a newer release exists, and applies `/respire-update` safely for both Git and ZIP-based installs.

## Source files

- [scripts/update.mjs](../../scripts/update.mjs) — background check scheduler, version comparator, `SHA256SUMS` parser, Git puller, and ZIP verifier/installer.
- [scripts/activity.mjs](../../scripts/activity.mjs) — appends the `Update:` line only when `availableUpdate()` returns a higher release version.
- [scripts/hook.mjs](../../scripts/hook.mjs) — schedules update checks on `session-start` and executes `runUpdate()` on `/respire-update`.
- [scripts/archive.mjs](../../scripts/archive.mjs) — excludes `/respire-update` turns from background memory review.
- [.github/workflows/release.yml](../../.github/workflows/release.yml) — builds `respire-antigravity-vX.Y.Z.zip` and `SHA256SUMS` on `v*` tags.

## Key invariants

- Stay completely silent (`availableUpdate()` returns `null`) when no newer version is cached or when cached version `<=` `plugin.json` version.
- Refuse Git updates if the plugin directory has uncommitted changes (`git status --porcelain` non-empty) and pull strictly with `--ff-only`.
- Refuse ZIP updates unless `zipUrl` and `sumsUrl` match the repository release prefix and the downloaded archive matches its `SHA256SUMS` digest.
- Copy only the release allowlist (`LICENSE`, `README.md`, `plugin.json`, `hooks.json`, `scripts`) when applying a ZIP update so user-local state is preserved.
- Keep the vendored `scripts/respire-runtime-client.mjs` inside `scripts` so both the release archive and ZIP updater include it.

## Guard tests

- `activity and silent update notice guard` and `update version and checksum guard` in [tests/guards.test.mjs](../../tests/guards.test.mjs).
