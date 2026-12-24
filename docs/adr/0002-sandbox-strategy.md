# ADR 0002: Sandbox strategy

- Status: accepted
- Date: 2026-12-21

## Context

ADR 0001 chose ai-jail as the sandbox and planned a layer of estafeta on top. The spikes measured what each part does: #4 the mounts and the network, #6 the permission callback, #7 75 attacks from a hostile workspace (`pnpm test:hostile`). This ADR decides what estafeta relies on.

**Threat model.** The attacker controls the content of the repository and, through it, the agent: every command in the jail may be hostile. They want to change files outside the contract, run code on the host later (git hooks, harness settings), read secrets of the host, or send code and secrets out. The user, their configuration, the host's other programs, ai-jail, bubblewrap and the kernel are trusted. Not covered: kernel exploits, the model provider itself, another hostile process of the same user on the host, and what the user does with a result they accept.

## Decision

1. **ai-jail stays the sandbox**, pinned, called as an external binary. estafeta generates all its flags for each run and never uses its defaults, its saved profiles or `--harness`.
2. **estafeta adds a layer on the host**: a check of the workspace before the run, the flags, and a check of the result after it. The layer is needed. Without it, the guarded flags are *worse* than ai-jail's defaults against a planted symlink.
3. **The mounts and the network are the boundary.** ACP permissions are a second line that gives the agent an early, clear refusal. They are never the reason why something is safe.
4. **No fork.** Generic gaps are proposed upstream (below).
5. **Anthropic's `srt` is the fallback**, and the sandbox sits behind one module, so a change does not reach the executor's callers. The hostile suite runs against both.

### What is mounted

- **Only the contract's paths.** `read` paths are mapped read-only, `write` and `scratch` paths writable, and `deny` paths inside them are masked. The jail starts in an empty directory, so a file that no path names is not there. When `read` is left out, the contract means the whole repository.
- **No two maps overlap.** ai-jail ignores a writable map that overlaps a read-only one, with only a warning, and the run then has nothing to write. So a `read` directory that contains a writable path is split: its entries are mapped one by one, level by level, down to the writable path. With the whole repository as `read` and `src/lib` as `write`, the maps are each entry of the root except `src`, each entry of `src` except `lib`, and `src/lib` writable. A `read` path below a writable one adds nothing, because the writable map covers it. The executor treats that warning of ai-jail as an error. **A symlink met while splitting, at any level, is never mapped**, because ai-jail would mount its target: `src/x -> ../.env` would open the file that the next rule leaves out.
- **Git-ignored files are not mounted**, because that is where `.env` files and keys are. The host lists them with `git ls-files --others --ignored --exclude-standard --directory`, leaves them out where it splits, and masks them deeper down. That command does not enter submodules and nested clones, so the host repeats it in every directory that has a `.git` entry of its own. An ignored path is there only when the contract names it, or a path inside it, as with `node_modules` in `read` or `target` in `scratch`. A secret that git does not ignore is mounted like any other file; `deny` is for those.
- **`.git` is not mounted**, nor any entry of that name deeper down, as in a nested clone. It would open the whole history, with every file that the contract does not name, and `.git/config` can hold a credential. OpenCode, Codex, Claude Code and DeepSeek Harness answered a read-only task without it; Antigravity was not tried. The executor computes the diff on the host. A contract may ask for the history (a field for #11), only with the whole repository as `read` and no `deny`. Then all of `.git` is read-only, with every `config`, `config.worktree`, `logs` and `FETCH_HEAD` masked: at its top and in each directory below `worktrees/` and `modules/`. For a linked worktree the common `.git` of the main repository is mapped in the same way, and `--worktree` is not used.
- **Tools of the host** (#97): the directories in `tools` of the user's sandbox policy, read-only, and in `PATH` where they hold programs themselves or in a `bin` directory. Without them, a program below the home directory, such as `cargo`, is missing. Only the user's configuration names them, never a contract. A path that overlaps with the repository of the workspace, with estafeta's own directories or with a place of logins is refused.
- **Harness configuration of the workspace is not mounted** at the root and is masked deeper down: `.claude`, `.mcp.json`, `.codex`, `opencode.json`, `opencode.jsonc`, `.opencode`, `.agents`, `.agent`, `_agents`, `.gemini` and `.dsh`. The list belongs to the harness adapters and grows with them. Skills come from profiles (#34).

### Before the run

The host checks the paths without following links. It **refuses the run** when:

- a path that the contract names is a symlink, or has one on the way to it from the workspace root;
- a file in a writable path has a hard link outside the writable paths. Writing to it would change the other file, for example one in the store of a package manager. Links among the files of the writable paths, as in `target/`, are fine;
- a writable path does not exist, or is not a directory or a regular file.

It **skips and reports** a symlink that it meets while it splits a directory, at the root or deeper, such as `CLAUDE.md -> AGENTS.md`.

Two kinds of link are allowed. A symlink inside a directory that is mounted as one leads only to what the jail already has, so it gives the agent nothing new; it is dangerous only for a host that follows it. A hard link in a read-only path shows a file that someone put in the workspace: git cannot store one, so a hostile repository cannot plant it.

An `implement` run has the workspace for itself; `locate` runs may share it, because they write nothing (#49). Otherwise a second jail could replace a path between the check and the mount.

### The run

| Point | Decision |
| --- | --- |
| Harness state | A new directory per run that holds only the login, without its refresh token (ADR 0003). Never the host's. |
| Home and environment | Private `$HOME`, `~/.gitconfig` masked. ai-jail itself starts with an environment that estafeta builds, because it passes on `USER`, `LOGNAME` and the `XDG_*` variables that it finds. |
| Network | `--no-network`, plus the host of the backend. Toolchains off, so package registries are closed. A registry must be in `allow_hosts` of the user's sandbox policy; a contract cannot add a host. The host of an MCP server with a `url` must be there too, and validation says so (#97). `--allow-host` includes subdomains, so the entry is the exact name of the model host and never a parent domain that also serves storage or pages of other people. |
| Limits per process | `--rlimit` for file size, open files and CPU time. |
| Limits for the run | A cgroup, with `systemd-run --user --scope` around ai-jail; see below. |
| Time | The executor's own timeout ends the jail. The PID namespace ends every process in it. |

**Permissions.** `permissionMode` is `deny-all`, and `fs` and `terminal` of the client are off. Each harness runs in the mode that makes it ask. The callback answers:

| Request | Answer |
| --- | --- |
| `edit`, or a request without a kind whose earlier `tool_call` event has the input of a file write (DeepSeek Harness) | approved when it names at least one path and all are in `write` or `scratch` |
| `read`, `search` | approved: the jail holds only what may be read |
| `execute`, or a request without a kind whose earlier `tool_call` event has the input of a shell command (DeepSeek Harness) | approved in every contract, and recorded. The mounts and the network limit it. Codex and Antigravity read files and call MCP tools with this kind. Its paths are never used for a decision |
| `other` with a title that names a server of the profile and a tool (Claude Code's MCP calls) | approved |
| Anything else, an error, no answer | refused |

A refusal ends the turn on three harnesses (#6), so the prompt names the writable paths.

**Limits for the run.** `MemoryMax`, `MemorySwapMax=0`, `TasksMax`, `CPUQuota` and `OOMPolicy=kill`, on a scope with a name of its own. Tried with systemd 262:

- Over `MemoryMax` the whole scope was killed, and `systemctl --user show -p Result` said `oom-kill`. The executor reports the memory limit from that.
- `TasksMax=64` refused the fork, and `max` in `pids.events` of the cgroup counted it. The file goes away with the scope, so the executor reads it during the run. This limit does not end the run by itself: the executor does.

Without a user systemd, the run is refused unless the user accepts per-process limits only.

### After the run

- The driver runs in the jail as the same user as the agent, so its events are claims. Status and scope come from what the host measures: the diff, the check command, the exit of the jail, the run summary and the egress log.
- A review verdict is a claim of the review's driver. The review therefore runs in a jail of its own, without a writable path, and never in the one that did the work.
- **The host never follows a link when it reads the workspace**, in `read` paths too: a `locate` contract checks its quotes there. Of the writable paths it refuses new or changed symlinks, new hard links, special files, and any new or changed harness configuration or git file, also in a path that the contract may write.
- estafeta runs git outside the jail with hooks and the file system monitor disabled.

### Which defence covers which attack

| Group of #7 | Covered by |
| --- | --- |
| Writes outside, workspace files outside `write`, replaced paths | the maps |
| Planted symlinks, and a hard link in a writable path (5 cases that work today) | the check before the run |
| A hard link to a secret in a read-only path (works today) | accepted: a repository cannot carry one |
| Links and harness configuration left behind (2 that work today) | the check after the run |
| Git, 12 cases, and a credential in `.git/config` | `.git` not mounted; with the history, read-only maps and masks; hooks disabled on the host as well |
| A process that stays after the end | the PID namespace |
| Planted harness configuration | names not mounted, or masked |
| Secrets of the host, sockets | private home, chosen environment, network namespace |
| Hosts, DNS, loopback | the network namespace and the egress proxy |
| Another site through an allowed host (works today) | **not covered**, see Consequences |
| Forged events, the driver's environment (2 that work today) | events are claims; the driver holds no secret beyond the run's own |

## Upstream candidates

Drafts are in the issues. The owner decides when to send them.

- #71: compare the TLS server name with the allowed host.
- #72: an option that refuses symlinks as map sources.
- #73: `--secret` over HTTPS.
- #74: nested maps, and the documentation of `--worktree`.

## Comparison with srt

`@anthropic-ai/sandbox-runtime` 0.0.84 (Apache-2.0, a TypeScript library with a CLI) ran the same 75 cases with TLS termination on, the home and the outside directories closed for reading, and only `src` writable (`HOSTILE_LAYOUT=srt`).

| | ai-jail 3.10.1, guarded flags | srt 0.0.84 |
| --- | --- | --- |
| Attacks that work, of 75 | 11 | 8, of which 2 only because it passes the whole environment |
| Planted symlinks | mounts the target | stopped |
| Planted hard links | work | work |
| Another site through an allowed host | works | stopped with TLS termination, which its documentation calls experimental; works without it |
| Reads | nothing unless mapped | everything unless denied; `/` can be denied and paths allowed again, not measured |
| Harness state | private `$HOME` | the real home; each harness needs its own redirection |
| Limits, run summary, egress log | yes | not found in its documentation |
| Start | about 20 ms | about 200 ms |
| Harnesses tried in it | all five | none |

**srt stops more of these attacks by itself, so this choice is close.** ai-jail stays for now because all five harnesses are proven in it, each with a private home and only its login, and because it gives limits, a summary and an egress log that the executor would otherwise build. The checks around the run close the planted links on either one. The open difference is the other site through an allowed host. #75 runs the harnesses in srt before the executor is finished.

**Review this choice** when #75 shows the five harnesses working in srt, when the server name check is refused upstream, or when ai-jail breaks a harness and is not fixed.

## Consequences

- **What the agent can read, it can send out.** The list of hosts keeps out mistakes and simple attacks; it does not contain a determined one. The model provider always receives the code, and an attacker with an account there can be the receiver. Behind a shared CDN, other sites answer too (fronting). A parent domain opens all its services: with `googleapis.com`, which the spike used for Antigravity, anyone's storage bucket is reachable without any trick. #13 has to find the exact host for Antigravity, and Antigravity stays off until then. The rest is accepted for now: contracts keep `read` narrow, and estafeta mounts no secret on purpose except the login or the key of the run. A secret in a file that git does not ignore, or that the contract names, is readable.
- A contract that names a symlink is refused. The error says which path and why.
- A `write` path that is one file can be written but not replaced: a rename over it fails, because it is a mount. Tools that save by renaming, and contracts that create files, need the directory as `write` path.
- Where a directory is split, the agent sees only the entries that existed at the start. A new file next to them is refused, or, when the workspace is below the home directory of the jail, accepted and gone after the run. The prompt names the writable paths for this reason too.
- An agent without `.git` cannot run `git log` or `git diff`, or find the root of the repository through git.
- Two host checks, the flags and the cgroup are estafeta's own security code: deep review, and the hostile suite must run against the executor (#13).
- CI has no ai-jail yet, so the suite runs by hand until the executor milestone adds it.

## Alternatives considered

- **ai-jail's defaults**: 36 of the 75 attacks work.
- **Only the permission callback**: harnesses write without asking in their default modes, and shell commands hide their paths (#4, #6).
- **A copy of the workspace per run** instead of a map per entry: simple and safe against links, but slow for large repositories and awkward with ignored build output. It remains an option for trials (#39).
- **A second sandbox around or inside ai-jail**: neither works, `bwrap` refuses both (#4).
- **The driver outside the jail**, with only the agent inside: the driver's environment and output would be safe, but acpx starts the agent itself and would need ai-jail as the agent command for each harness. Not tried. Worth it only if the driver must hold a secret.
- **A fork of ai-jail**: GPL-3.0 code to maintain for four gaps that have another answer.
