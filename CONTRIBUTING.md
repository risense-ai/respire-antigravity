# Contributing to respire-antigravity

Read AGENTS.md, LESSONS.md, docs/code-standards.md, and docs/contributors.md.
Describe the problem and the smallest observable behavior change before editing.
Check the working tree and preserve other contributors' work.

## Local workflow

1. Install Node.js 22 or newer and the language toolchain listed in README.md.
2. Run `make setup` from the repository root.
3. Implement one focused change and cover the affected behavior.
4. Run `make check` and `make test`.
5. Review the diff and open a pull request with the checks and limitations.

The root Makefile rejects invocation from another working directory.
On systems without Make, run the commands shown in its targets directly.
The agent entrypoints are Node.js ESM scripts. To run them explicitly, use
`node --experimental-default-type=module .agents/setup` or the same command
with `.agents/resume`.

## Review

Use the five-point harm-first policy in docs/contributors.md.
Explain the concrete failure scenario behind blocking feedback.
Keep suggestions distinct from required fixes.
Do not publish secrets or private user data in issues or test fixtures.

## Branch protection

An administrator can apply `.github/branch-protection.json` to the main branch
through the GitHub branch protection API. Adding the file alone does not enable
protection. The required check name is `ci-gate`.
