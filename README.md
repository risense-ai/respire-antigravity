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

Background review is enabled by default whenever a compatible local Codex CLI is found. An unset or blank `RESPIRE_CODEX_PATH` means `auto`. Antigravity checks `CODEX_APP_RUNTIME_CLI_PATH`, absolute directories on `PATH`, then (on Windows) `CODEX_CLI_PATH` in `~/.codex/config.toml`. The CLI must support `app-server` with your existing account and configuration. For eligible turns, review sends the completed turn's user text and available response evidence to the provider configured in Codex.

To override discovery, set `RESPIRE_CODEX_PATH` to an absolute executable path. To disable review, set `RESPIRE_CODEX_PATH=off` (`0` or `false` also work). Restart Antigravity after changing the setting.

The Antigravity Stop hook hands off eligible turns to a separate process and returns before review. Codex opens an ephemeral thread with a restricted memory tool. The tool uses the local Respire Runtime HTTP API and checks matching records, the selected parent and the written entry. Normal chat stays in Antigravity. Background review will leave a fact pending if the existing entry needs an update or a suitable parent cannot be established.

Local outcomes and verified memory IDs are recorded under `~/.gemini/config/respire-antigravity/archive`. The archive status files contain no conversation text.
