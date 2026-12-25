# Spike: the acpx CLI inside ai-jail

Issue #4, run on 2026-12-21. Scripts and samples: [spikes/acpx-cli](../../spikes/acpx-cli/README.md).

**Answer: it works for all five harnesses.** They run without a terminal, with only their login copied into a per-run state directory, with one or two hosts open, and with clean NDJSON on stdout. DeepSeek Harness ran on OpenCode Go with an API key; see #5 for the backends.

Two results change the design:

1. **acpx's permission policy does not stop writes by default.** With `{"defaultAction":"deny"}`, OpenCode, Codex, Claude Code and DeepSeek Harness wrote a file and sent no permission request. Each needs its own mode set first (see [Permissions](#permissions)). Only Antigravity asks by default.
2. **ai-jail ignores a writable map inside a read-only one.** A read-only workspace with writable paths needs one map per entry (see [Workspace](#workspace)).

## Versions

| Tool | Version |
| --- | --- |
| Kernel, bubblewrap | 7.3.9-300.fc45, 0.13.1 |
| Node | 26.15.0 |
| ai-jail | 3.10.1 |
| acpx | 0.27.1 |
| codex-acp, with its own Codex | 2.16.1, `@openai/codex` 0.178.0 |
| claude-agent-acp, with its own SDK | 0.119.0, `@anthropic-ai/claude-agent-sdk` 0.3.353 |
| OpenCode | 2.5.1 |
| Antigravity CLI (`agy acp`) | 1.6.1 |
| DeepSeek Harness | 0.3.0-rc.4 |

The Codex and Claude adapters bring their own harness. The `codex` and `claude` commands on the host are not used.

Models: `gpt-5.6-luna` (effort `low`), `haiku` (Claude Haiku 5.5), `gemini-4-hydrogen` (effort `low`) and `deepseek-v4.1-flash` on OpenCode Go for OpenCode and DeepSeek Harness.

## Results

| Behaviour | OpenCode | Codex | Claude Code | Antigravity | DeepSeek Harness |
| --- | --- | --- | --- | --- | --- |
| Starts without a terminal, no onboarding or prompt | pass | pass | pass | pass | pass |
| stdout holds only NDJSON | pass | pass | pass | pass | pass |
| Runs with only the login in a per-run state directory | pass | pass | pass | pass | pass, key in a variable |
| `--model` | pass | pass | pass | pass, id without the effort suffix | pass, id is a JSON pair |
| Effort option | pass, `effort` | pass, `reasoning_effort` | pass, `effort` (on `sonnet`) | pass, `thought_level` | pass, `reasoning_effort` |
| Token usage in the ACP messages | pass | pass | pass | pass | **fail**, only the context size |
| Lists and calls an MCP server from `--mcp-config` | pass | pass | pass | pass | pass, command must be an absolute path |
| acpx policy refuses a write, harness defaults | **fail** | **fail** | **fail** | pass, exit 5 | **fail** |
| acpx policy refuses a write, after setting the harness's mode | pass, exit 5 | pass, exit 5 | pass, exit 5 | not needed | pass, exit 5 |
| Read-only mount refuses a write | pass | pass | pass | pass | pass |
| Only the model hosts open | pass | pass | pass | pass | pass |
| Two runs at once, each with its own copy of the login | pass | pass | pass | pass | pass |
| Without a login | exit 1, see below | exit 1, `-32000` | exit 1, `-32000` | exit 1, `-32000` | exit 1, `-32603` |
| `--timeout` | exit 3 | exit 3 | exit 3 | exit 3 | exit 3 |

OpenCode without a login still offers its free models, so the run fails only because the requested model is missing (`-32603`). The error text of DeepSeek Harness names the missing `DEEPSEEK_API_KEY`.

`agy models` prints ids such as `gemini-4-hydrogen-low`, but ACP accepts only `gemini-4-hydrogen` and takes the effort as a separate option. DeepSeek Harness names a model `["opencode-go","deepseek-v4.1-flash"]`, provider and model in one JSON string.

## Flags

For every harness:

```text
--clean --no-save-config --no-status-bar --exec
--no-toolchains --no-mise --no-agent-state --no-gpu --no-display
--mask ~/.gitconfig
--no-network --allow-host <model host> --egress-log <file> --run-summary <file>
--map <Node> --map <acpx and adapters> --rw-map <run state>:<state directory> --rw-map <acpx config>:~/.acpx
```

| Harness | Hosts | State directory | Login it needs | Extra map |
| --- | --- | --- | --- | --- |
| OpenCode | `opencode.ai` | `~/.local/share/opencode` | what `opencode auth export opencode` prints, loaded with `opencode auth import` | the OpenCode package |
| Codex | `chatgpt.com` | `~/.codex` | `auth.json` | none |
| Claude Code | `api.anthropic.com` | `~/.claude` | `.credentials.json` | none |
| Antigravity | `googleapis.com` | `~/.gemini` | `antigravity-cli/antigravity-oauth-token-unified`, the empty marker file `…-unified-session` next to it, and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` | the `agy` binary |
| DeepSeek Harness | the backend's host, here `opencode.ai` | `~/.dsh` | the variable named in the provider's `apiKeyEnv` | none |

`--allow-host` includes subdomains. OpenCode also fetched its catalogue from `models.opencode.ai`. `models.dev` was allowed and never used.

Refused hosts that did no harm: `*.oaiusercontent.com` (Codex), `mcp-proxy.anthropic.com` and `http-intake.logs.us5.datadoghq.com` (Claude Code), `lh3.googleusercontent.com` (Antigravity).

Without the marker file, Antigravity says it is not signed in, although the token is there. Pass a key with `--env NAME`, which copies the variable from the environment; `--env NAME=VALUE` would show the key in the process list.

## Workspace

Probes with plain shell commands (`jail-probes.sh`):

| Layout | Workspace | `.git` | Writable `src/` | Scratch over `target/` |
| --- | --- | --- | --- | --- |
| Launch in the workspace | writable | writable, hooks and config included | yes | yes |
| The same with `--protect-git-metadata` | writable | only hooks and config are protected | yes | yes |
| Launch in an empty directory, `--map` the workspace | read-only | read-only | no | no |
| The same plus `--rw-map` inside it | read-only | read-only | **ignored, with a warning** | **ignored, with a warning** |
| Launch in an empty directory, one map per entry | read-only | read-only, cannot be renamed | yes | yes |

The last layout is the one that works, and all live runs used it. Its limits:

- Every sibling of a writable path must be listed, at each level down to that path. An entry created on the host after the start is not visible.
- The workspace root is the jail's own temporary directory. A new file there seems to succeed and disappears at the end, and `git status` inside the jail does not see entries that were not mapped. The agent can report a file that does not exist.
- A writable path must exist before the run.

**Linked worktrees.** Without `--worktree`, git does not work in one. With it, the whole common `.git` of the main repository becomes writable **on the host**, hooks and config included; a jailed agent could plant a hook that runs outside. The README's flag table says so, but its "Useful options" section says the metadata is read-only. Adding `--map <main repository>/.git` makes all of it read-only. estafeta's own workflow uses linked worktrees, so ADR 0002 must cover this.

A second sandbox does not fix the layout: `bwrap` cannot run inside the jail (`Failed to make / slave: Operation not permitted`), and ai-jail refuses to start inside another user namespace, because `bwrap` no longer looks owned by root.

## Network

- Direct connections fail: there is no DNS outside the proxy.
- Without a terminal and with `--clean`, no host answers by default, also with `--harness <name>`. The model hosts of a known harness are opened only by a saved profile.
- Toolchains, on by default, open `registry.npmjs.org`, `github.com` and `pypi.org`. `--no-network --allow-host HOST` closes them again, also with toolchains on.
- `--egress-log` writes one line per connection with host, bytes, duration and verdict.

## Permissions

Default modes: Claude Code `auto`, Codex `agent`, OpenCode `build`, DeepSeek Harness `workspace-write`. In these modes the harness approves its own writes and acpx never sees a request. Codex even runs its own automatic reviewer, which shows up as a tool call named "Guardian Review" and adds about 3 s per command.

| Harness | Setting that sends writes to acpx | Refused write | Reads |
| --- | --- | --- | --- |
| Claude Code | `--config-option mode=default` | the agent is told and finishes its turn, exit 5 | no request |
| Codex | `--config-option mode=read-only` or `workspace-write` | the turn ends, exit 5 | a shell command asks first, even to read a file |
| OpenCode | `OPENCODE_CONFIG_CONTENT={"permission":{"edit":"ask","bash":"ask","webfetch":"ask"}}` | the turn ends, exit 5 | no request |
| Antigravity | none, its mode `default` asks; `accept-edits` does not | the turn ends, exit 5 | the read tool sends no request, a shell search or listing does |
| DeepSeek Harness | `DSH_PERMISSION_MODE=read-only` in the environment | the agent is told and finishes its turn, exit 5 | no request |

- For Codex, a policy that approves only `read` and `search` blocks `head README.md`, because its kind is `execute`. Antigravity has the same problem when it chooses `rg` or `find`: two of the five read-only tasks (`s3` and `s4`) ended with exit 5. The samples `antigravity-s3` and `antigravity-s4` are second runs that approve everything; `antigravity-s4-refused` is a first one. A `locate` contract on either must approve `execute` and rely on the read-only mount, or give it another way to read.
- OpenCode's `plan` mode refuses by itself, without a request. The `permissions` (plural) form of its config was silently ignored, and the write went through: a wrong key fails open.
- DeepSeek Harness reports every tool with the kind `other`, and its permission request has no title. A policy by kind cannot tell a read from a write there.
- A mode is a request to code that runs inside the jail. The mounts are the only boundary that held in every case.

## Login and token refresh

The copy of the login is enough: no harness needed other files, and the host's logins still worked after more than 100 runs. Codex, Claude Code and Antigravity store a refresh token, and if the provider replaces it on use, a refresh in the copy would log the host out.

**The refresh token is not needed for a run.** With a placeholder in its place, all three answered normally (one `s2` run each). With an empty value, Antigravity said `Authentication required`; with the field missing, Codex did so too. The runner now always writes the placeholder. The earlier runs copied the real one, while the access tokens had hours left. What happens when an access token expires during a run was not tested. See [ADR 0003](../adr/0003-backends-and-billing.md).

## Events, for ADR 0004

| Question | OpenCode | Codex | Claude Code | Antigravity | DeepSeek Harness |
| --- | --- | --- | --- | --- | --- |
| Usage fields | input, output, cache read, reasoning, total | input, output, cache read, cache write, reasoning, total | input, output, cache read, cache write, total | input, output, cache read, cache write, reasoning, total | context size only; tokens are in its session log |
| Input includes cache | no | no | no | no | no |
| Output includes reasoning | **no** | yes | no reasoning count | yes | yes, over Chat Completions |
| Usage per model | no | yes, in `_meta.quota.model_usage` | yes, and it lists a hidden `haiku` call that the total leaves out | no | yes, in the session log |
| Cost | `0` | none | a price in USD, although the plan is flat | none | none |
| Plan usage | none | `quota/status_update`: percent used per window | `quota/status_update`: percent used per window | none | none |
| Model call boundaries | none | `usage_update` during the turn, no start | `usage_update` during the turn, no start | `usage_update` with the token counts, no start | `step/start` and `step/end` in the session log |

- The field sums were checked against the reported total: `input + cache read + cache write + output` for Codex, Claude Code and Antigravity, and the same plus reasoning for OpenCode.
- The final usage is the sum over the model calls of the turn; `used` in `usage_update` is the size of the context after the last call. `acpx exec` runs one turn per session, so whether a second turn adds to the first was not seen here (#6).
- To follow ADR 0004, input is the sum of input, cache read and cache write, and OpenCode's output needs its reasoning added.
- The final usage arrives with the end of the turn. A run that times out has none, so its usage is `unknown`.
- The DeepSeek Harness session log is `~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd`. It has a time in ms on every line, the start and end of each step, and input, output and cache read tokens per step. The executor must read it before it deletes the state directory.
- Model time stays `unknown` for the other four: nothing marks the start of a model call.
- DeepSeek Harness sends each message whole, not in chunks, so its time to first token over ACP is the time to the first complete message.
- No ACP event has a timestamp. The samples hold the arrival time.
- Tool calls have an id, a kind and a first event, and a final status in every run but one kind: when Codex ends the turn on a refused edit, the call stays `in_progress`. The end of the turn must close open calls. Claude Code and OpenCode also send `pending` first; Antigravity uses `pending` for the wait on a permission.
- The plan percentage has a resolution of about 1 %, too coarse for one small run.
- No rate limit occurred, so its shape is not known.

### Session log of DeepSeek Harness

Recorded for #101 with 0.3.0-rc.4 against a fake model, without a login ([spikes/dsh-session-log](../../spikes/dsh-session-log/README.md)). A log from a real provider was not compared.

- Each write is a zstd frame of its own. `zstdDecompressSync` of Node 24.22.3 reads all the frames of a buffer, and that of Node 22.24.0 only the first one.
- An `assistant/message` has the model, the usage of its request and the time at which the answer was complete. `step/end` comes after the tools of the step, so it is not the end of the model call.
- The input leaves out the cache. The output includes the reasoning, and no field says how much of it that is, although the provider sent it.
- A cancelled request has no usage.
- A subagent has a log of its own, with the id of its parent in `parentSession`. The log of the parent does not have its tokens.
- One ACP prompt can hold more than one turn of the harness: when a subagent finishes, the parent gets a turn of its own before the prompt is answered.
- A request with an answer that the harness cannot use is an `assistant/attempt`, followed by `llm/retry` and `llm/retry-started`. Its usage is only in its `stream`, and it does not name its model; the last `request/header` does.
- By its own documentation (not seen here): a compaction has its usage in `compaction/summary`, and a log can start with a copy of its parent that ends with `session/end-seed`.

### Timings

Median in ms of the five read-only tasks per harness. The runs of different harnesses overlapped, so treat the numbers as orders of magnitude.

| Harness | ai-jail, Node and acpx start | Adapter start | Session open | Prompt to first chunk | Whole run |
| --- | --- | --- | --- | --- | --- |
| OpenCode | 213 | 296 | 1724 | 2449 | 6024 |
| Codex | 208 | 355 | 1104 | 2001 | 12528 |
| Claude Code | 206 | 294 | 772 | 2399 | 4993 |
| Antigravity | 215 | 103 | 1786 | 5044 | 8315 |
| DeepSeek Harness | 215 | 903 | 53 | 3185 | 4508 |

ai-jail alone adds about 17 ms (`ai-jail … -- true`, five runs). The first chunk can be a thought or a sentence before a tool call.

## Other ai-jail facts, for #8 and #13

- The exit code of the command passes through. One warning about a missing `.ai-jail` file goes to stderr on every run.
- `--run-summary` gives duration, exit kind and signal, CPU time, peak memory, egress totals and the processes left at the end. No run left a process behind, timeouts included.
- `--rlimit nofile=256 --rlimit cpu=5 --cpus 0-1` were all applied. Limits are per process.
- `capabilities --json` works without a terminal and lists the flags, features, exit codes and known harnesses. Antigravity, Claude Code, Codex and OpenCode are known; DeepSeek Harness is not.
- **Exit codes overlap.** ai-jail uses 3 (required grant), 4 (blocked) and 5 (backend unavailable); acpx uses 3 for a timeout and 5 for a refused permission. No run hit the ai-jail codes. The run summary helps to tell them apart: it is missing when ai-jail refuses its arguments, and its `teardown.status` is `missing`, not `complete`, when the command could not start.
- `status --json` works without a terminal and reports `onboarding_required` as a blocker for a known harness; launching with `--clean` was not blocked.
- `$HOME` keeps the host path, with a temporary directory behind it. **The host's `~/.gitconfig` is mounted there read-only**, so the agent sees the user's name and e-mail address; `--mask ~/.gitconfig` empties it. One run per harness was repeated with the mask and passed; the other runs did not have it. The environment is a short allow-list, but it still passes the user name and session variables.
- With `--overlay-map`, ai-jail leaves a `.ai-jail-overlays` directory in the launch directory with a folder that a normal `rm -rf` cannot delete.

## Still open

- A rate limit, and an access token that expires during a run.
