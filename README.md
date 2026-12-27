# Respire for Antigravity

An Antigravity plugin that recalls memory before the first model invocation and handles explicit save requests in a JavaScript hook. It calls the local Respire Runtime through its authenticated `/v1` HTTP API.

## Install

Requires Antigravity with native command hooks, Node.js 22 or newer on the Antigravity process PATH, and a running, unlocked Respire Runtime with the memory API extensions tracked by [respire#215](https://github.com/risense-ai/respire/issues/215). The vendored client discovers `runtime/endpoint.json` under `RSRS_DATA_DIR` (default `~/.rsrs`) and verifies `/v1/health`. Bearer credentials come from `RSRS_RPC_TOKEN` or `runtime/token` under that root. The client's documented port discovery uses `RSRS_RPC_PORT` or `127.0.0.1:15169` when discovery metadata is absent or unreachable; invalid metadata, denied access, and identity mismatches fail explicitly.

Writes pin the discovered account, instance, and generation in `expected_scope`. Each write carries an operation ID and idempotency key. An uncertain transport outcome triggers one receipt lookup, followed by memory read-back; the plugin never resubmits that write. Older Runtime versions without these routes or scope fields are unsupported. This migration is tracked by [respire#218](https://github.com/risense-ai/respire/issues/218).

Install from the GitHub source with Antigravity's plugin manager:

```sh
agy plugin install https://github.com/risense-ai/respire-antigravity
```

For a workspace-only install, put the plugin directory in `.agents/plugins/respire-antigravity`. Start a new conversation after installation. The `agy` command above is an Antigravity installer. Memory operations use the already-running Respire Runtime.

## Use

- Normal messages recall relevant memory bodies before the model runs.
- Use `/nomem your message` or `#nomem your message` to skip recall for that message.
- Use `记：[parent=<ID>] 正文` or `remember: [parent=<ID>] fact` for an explicit save. The hook audits the candidate and parent, checks the written entry, then displays its receipt in the conversation. Expand the **Hook Json PreInvocation** card to read it. If the outcome is unknown, check the library before resubmitting.

The plugin stores operation claims and receipts under `~/.gemini/config/respire-antigravity/operations` to prevent a replay from writing again. The initial release targets Antigravity on Windows. Other host surfaces require separate acceptance.

## Memory activity

Expand the **Hook Json PreInvocation** activity card for the recall result and the most recent save receipt in the same conversation. A **Hook Json PostInvocation** card shows the assistant's usage report when the report names only memory bodies supplied to that turn. This confirms the reported IDs, while the assistant determines which evidence influenced its answer.

Enter `/respire-status` on its own to display the last recall, usage report, and save status for the current conversation. Background review can still be running when the foreground answer ends. The status command reads its current receipt without starting another review.

Enter `/respire-update` on its own to check GitHub Releases and update the plugin in place (via `git pull --ff-only` for Git installs or SHA-256 verified Release ZIPs). When a newer release is detected in the background, the `Respire 活动` card and `/respire-status` show an update notice.

## Background memory review

Background review is enabled by default when a native `agy` CLI is found. An unset or blank `RESPIRE_AGY_PATH` means `auto`. Discovery checks absolute directories on `PATH`, then on Windows `%LOCALAPPDATA%\agy\bin\agy.exe` and `%LOCALAPPDATA%\Programs\Antigravity\bin\agy.exe`, or on POSIX `~/.local/bin/agy`. The CLI must support headless sandbox printing with structured JSON output. Eligible reviews send the completed turn's user text and response evidence to the selected Antigravity model.

Set `RESPIRE_AGY_PATH` to an absolute existing executable path to override discovery, or `off` to disable review (`0`, `false`, `none`, and `disabled` also work). `auto`, `1`, and `true` enable discovery. Values are trimmed and mode names are case insensitive. Set `RESPIRE_AGY_MODEL` to select a model; its default is `gemini-4-hydrogen-low`. Restart Antigravity after changing these settings.

The Stop hook hands off eligible turns to a detached worker. Native `agy --no-server --sandbox` uses a restricted memory tool through an authenticated loopback bridge. Worker hooks immediately return `{}` to prevent recursive archiving. The worker first saves a sourced trivial process diary after policy and recall, without taxonomy or candidate-body requirements. It separately reviews durable knowledge: update existing topics with a read revision, or create important records after taxonomy, candidate and parent review. Conflicts or missing parents leave durable work pending without skipping the diary. Writes require read-back verification, and uncertain writes block further submissions. Native review conversations are cleaned after completion with a bounded best-effort cleanup.

Local outcomes, verified memory IDs, pending reasons, tool counts, model, elapsed time and redacted stderr tails are recorded under `~/.gemini/config/respire-antigravity/archive`. Status files omit conversation prose and credentials. A stored diary with pending durable work is reported as a partial result.
