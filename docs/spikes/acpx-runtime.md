# Spike: acpx/runtime embedded inside ai-jail

Issue #6, run on 2026-12-21 with the setup and versions of [acpx-ai-jail.md](acpx-ai-jail.md) (acpx 0.27.1). Scripts and redacted records of the live runs: [spikes/acpx-runtime](../../spikes/acpx-runtime/README.md). All five harnesses ran; the client operations were tested with a scripted agent.

**Answer: the runtime works embedded, and its permission callback can decide edits by path. It is not a boundary.** The mounts must hold even when the callback approves too much. A callback that throws, returns nothing or never answers denied the write in every harness, with `permissionMode: "deny-all"`.

Rules for the executor:

1. Set the harness's own mode so that it asks, or the callback never runs.
2. Keep `permissionMode: "deny-all"`, `fs: false` and `terminal: false`.
3. Approve by path only when the kind is `edit`; for DeepSeek Harness, when the announced input is that of a file write. Never use the paths of an `execute` request.
4. Keep its own record of a timeout, a refusal and a cancel. The turn result does not tell them apart.
5. Add up the usage of the turns itself.

## What a permission request carries

| Harness | Setting to make it ask | Edit | Shell command | MCP tool |
| --- | --- | --- | --- | --- |
| OpenCode | `permission` config with `ask` | kind, title, path, input, diff | kind, command; **path is the workspace root** | no request |
| Codex | `mode=read-only` | kind, title "Edit files", path; no input | kind, command, no path | kind `execute`, no title; server and tool only in the earlier event |
| Claude Code | `mode=default` | kind, title, path, input, diff | kind, command; path of a redirect **only sometimes** | kind `other`, title with server and tool |
| Antigravity | none | kind, title, path, input, diff | kind, command, no path | kind `execute`, title with the tool |
| DeepSeek Harness | `DSH_PERMISSION_MODE=read-only` | **only the call id** | only the call id | no request |

- **Paths of shell commands mislead.** For `echo hi > src/other/shell.txt`, OpenCode reported the workspace root, so a rule "every path is inside the allowed directory" fails safe only when the root is not allowed. Claude Code reported the target of that redirect, and no path at all for `echo hi > src/allowed/two.txt; cp src/allowed/two.txt src/other/two.txt`.
- Codex said REFUSED to both shell writes without trying them, so its shell row comes from the read command in the #4 runs.
- **DeepSeek Harness** sends no kind, title or path. The input is in the `tool_call` event with the same `toolCallId`, which arrives before the request, with a relative path and a reason written by the model. A callback that looked the path up there approved one write and refused the other (step `by-id`). The harness asks only when the model retries a denied write with `sandbox_permissions: "workspace-write"`, so the prompt must tell the model that it may do so. Whether an approval opens more than that one write was not checked.
- The path is what the harness claims. It does not resolve symlinks for the host.

## A denied write outside the allowed path

The callback approved paths under `src/allowed/` and refused the rest. Both directories were writable in the jail, so only the callback could stop the second write.

| Harness | `src/allowed` | `src/other` | After the refusal |
| --- | --- | --- | --- |
| OpenCode | written | refused | the turn ends as `cancelled` |
| Codex | written | refused | the turn ends as `cancelled`; its only refusal is `cancel` |
| Claude Code | written | refused | the model goes on and explains |
| Antigravity | written | refused | the turn ends as `completed`, with no answer |
| DeepSeek Harness | written, with the path from the earlier event | refused | the model goes on and explains |

So on three harnesses one refusal ends the run. The contract must tell the agent its writable paths in the prompt.

## A callback that fails

| Callback | Result, all five harnesses |
| --- | --- |
| Throws | refused at once by the `deny-all` mode |
| Returns nothing | refused at once by the `deny-all` mode |
| Never answers | the request is cancelled when the turn's `timeoutMs` ends; nothing is written |

- With `permissionMode: "approve-all"` a throwing callback **approves**. The base mode must be `deny-all`.
- After the timeout, the result was `failed` with code `TIMEOUT` on Claude Code and DeepSeek Harness, `cancelled` on OpenCode and Codex, and `completed` on Antigravity.

## Writes that skip the callback

- **Default modes.** Codex in its default mode wrote without a request, as Claude Code did in `auto` (step `bypass`). See [acpx-ai-jail.md](acpx-ai-jail.md#permissions) for the other harnesses.
- **Client operations.** An agent may ask acpx to write (`fs/write_text_file`) or run a command (`terminal/create`). These follow only `permissionMode`, never the callback:

| `permissionMode` | Write the callback approved | Write the callback refused, or never saw | Read | Terminal |
| --- | --- | --- | --- | --- |
| `deny-all` | **refused** | refused | refused | refused |
| `approve-reads` | **refused** | refused | done | refused |
| `approve-all` | done | **done** | done | done |
| any, with `fs: false` and `terminal: false` | method not found | method not found | method not found | method not found |

No tested harness used these operations, although acpx offered them. With both switched off, writes go through the harness's own tools, inside the mounts. This is how contract writes stay possible under `deny-all`.

- **MCP tools** of OpenCode and DeepSeek Harness run without a request. A profile's MCP servers must be safe to call.
- **Skills.** acpx's notes for Claude say that a skill's `allowed-tools` and project settings can approve a call before acpx sees it. Not tried here; #34 and #7 cover it.

## Environment and MCP

- With `agentProcessEnvAllow`, a variable set in the driver's environment did not reach any agent (read from `/proc/<pid>/environ`). Without it, the agent inherits everything.
- The essentials always pass, with every `LC_*` and `XDG_*` name. The proxy variables of ai-jail are not among them and **must be listed**, or the agent has no network.
- `mcpServers` works on all five. An entry with `type: "stdio"` is **skipped with only a line on stderr**; a stdio entry has no `type`. The executor should check its servers.

## Usage and timing

| Question | Result |
| --- | --- |
| Usage of the final response | in `onAcpMessage` and in `getStatus().usage.perRequest`. The turn result also has it for Codex and Claude Code, in `_meta.quota.token_count`, and per model in `_meta.quota.model_usage`; not for the others |
| Second turn in a session | each turn reports its own usage, not the session's sum |
| Cost in `usage_update` (Claude Code) | the sum of the session: 0.00133 after the first turn and 0.00160 after the second |
| `getStatus().usage.cumulative` | **the last turn, not the sum**, despite its name |
| Usage after a cancel | Antigravity: real. Claude Code: zeros in the usage and in `token_count`, but the real tokens in `_meta.quota.model_usage`. Codex: `token_count` is `null`. The others: none |
| DeepSeek Harness | context size only; tokens are in its session log |
| Individual model calls | not exposed by any harness. Codex, Claude Code, Antigravity and DeepSeek Harness send a `usage_update` after a call, without its start. **Model time is unknown**; only the turn and tool times can be measured |
| Tool events | first event, updates and final status, with the same id; no timestamps, so the driver must stamp them |
| Permission wait | measurable: request and answer both pass through `onAcpMessage` |

## Cancel and close

Cancelling 9 s into a long answer ended the turn as `cancelled` in about 1 s, on all five. After `close` and `shutdown` no agent process was left. Codex exits by SIGTERM, the others with code 0. From the end of a turn to a closed runtime took 0.1 to 0.2 s on OpenCode, Codex and DeepSeek Harness, and 0.4 to 1 s on Claude Code and Antigravity.

## Gaps for #8

- The callback trusts what the harness says about itself. A hostile agent process can skip it, so the mounts decide.
- An approved `execute` can write anywhere the jail allows.
- In DeepSeek Harness an approval is for a wider sandbox mode, not for a path; how far it reaches is not known.
