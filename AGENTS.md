# respire-antigravity working agreement

## Scope

- Treat this directory as the sole repository root.
- Read this file before changing code.
- Read LESSONS.md for established project lessons.
- Follow the nearest applicable repository instructions.
- Work only within the requested scope.
- Preserve unrelated changes made by other contributors.
- Ask before destructive operations or changes outside this repository.

## Repository context

- This repository is the `respire-antigravity` plugin for Antigravity, implemented with dependency-free Node.js (`>=22`) ESM hook scripts (`scripts/*.mjs`), `hooks.json`, and `plugin.json`.
- Follow the PR-first release flow: develop on a topic branch, open a PR into `main`, wait for `ci-gate` and PR review before merging, and tag `vX.Y.Z` on `main` to trigger `.github/workflows/release.yml`.
- Keep governance files, subsystem docs, and configuration in English; user-facing Chinese strings are allowed only in `README.md`, `scripts/*.mjs`, and `tests/*.test.mjs`.

## Communication

- Use English in code, comments, documentation, and reports.
- Start reports with the result and any blocking issue.
- Separate verified facts from assumptions.
- State what changed, why, and how it was checked.
- Report failed checks with their actual errors.
- Never describe an unrun check as passing.
- Explain limitations without claiming unsupported guarantees.

## Before editing

- Inspect the working tree before making changes.
- Read the affected code and its direct callers.
- Identify configuration, documentation, and tests affected by the change.
- Review docs/code-standards.md before adding code.
- Review docs/contributors.md before reviewing contributions.
- Check docs/subsystems/ for relevant boundaries and invariants.
- Prefer the smallest complete fix at the root cause.
- Reuse existing helpers and conventions before adding new ones.

## Implementation

- Keep every maintained text file at or below 600 lines.
- Split files at clear responsibility boundaries when needed.
- Do not hide excess lines in generated strings or minified code.
- Keep tooling dependency-free and compatible with Node.js 22 or newer.
- Use ESM for JavaScript tooling.
- Keep product code consistent with the selected language.
- Validate data at trust boundaries.
- Surface failures with enough context to diagnose them.
- Preserve resource cleanup and error handling when moving code.
- Avoid silent fallbacks, mock success, and swallowed exceptions.
- Do not add speculative features, abstraction layers, or dependencies.
- Do not log secrets or sensitive user data.
- Keep file paths inside their documented scope.
- Preserve existing encoding and line endings when editing files.

## Verification

- Run the focused checks that cover the changed behavior.
- Use `make build` for syntax checks, `make check` for repository checks, and `make test` for the guard suite.
- Check the final diff for unrelated changes and accidental secrets.
- Add regression coverage when behavior changes and tests are in scope.
- Keep tests deterministic and isolated from real user data.
- Do not disable a failing check to make a change pass.
- Explain any verification that the environment cannot run.

## Legacy file ratchet

- A baseline records existing files above 600 lines.
- Never increase a recorded file's line count.
- Lower its recorded count whenever the file shrinks.
- Remove its baseline entry once it reaches 600 lines or fewer.
- Remove baseline entries for deleted files.
- Never baseline new oversized files to evade review.

## Collaboration

- Review for concrete harm before style preferences.
- Keep commits focused and explain the behavior change.
- Commit or push only when authorized by the task owner.
- Stop and ask when a merge conflict needs a product decision.
- Document durable lessons in LESSONS.md with evidence.
- Graduate a lesson into a rule only after three independent occurrences.
- Update subsystem notes when an interface or invariant changes.
- Leave enough context for the next contributor to continue safely.

## Completion

- Report the result, checks run, and remaining risks.
- Link to changed files when that helps review.
- Stop when the requested scope and verification are complete.
