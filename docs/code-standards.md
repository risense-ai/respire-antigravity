# Code standards

- Keep each text file at or below 600 lines, including comments and blank lines.
- Use the existing architecture and naming conventions.
- Prefer clear functions and direct data flow to framework-like wrappers.
- Validate external input before using it in paths, commands, or queries.
- Propagate failures explicitly; never substitute fake success.
- Release resources on success and failure paths.
- Keep comments focused on intent, constraints, and surprising behavior.
- Keep tests isolated, repeatable, and tied to observable behavior.
- Use English for maintained text.
- Pin every GitHub Actions `uses:` reference to a full 40-hex commit SHA.
- Keep repository tooling in Node.js >=22 ESM with no npm dependencies.

## Existing oversized files

Adoption with `--with-ratchet` records existing oversized files in
`.repo-kit-baseline.json`. Each value is the maximum permitted line count for
that path. The check rejects growth, stale entries, and counts that were not
lowered after a reduction. Remove an entry when its file reaches 600 lines.
Review changes to the baseline as policy changes; never refresh it in CI.

The scanner ignores `.git`, `node_modules`, `target`, `dist`, `build`, `.venv`,
`__pycache__`, `.zig-cache`, and `zig-out`. It skips symbolic links and files
containing a NUL byte. All other files are treated as UTF-8 text.
English is a review requirement; the automated language check detects CJK text,
but it does not attempt natural-language classification.
