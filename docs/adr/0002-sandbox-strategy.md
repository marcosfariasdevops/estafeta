# ADR 0002: Sandbox strategy

- Status: accepted
- Date: 2026-12-21

## Context

ADR 0001 chose ai-jail as the sandbox and planned a layer of estafeta on top. The spikes measured what each part does: #4 the mounts and the network, #6 the permission callback, #7 74 attacks from a hostile workspace (`pnpm test:hostile`). This ADR decides what estafeta relies on.

**Threat model.** The attacker controls the content of the repository and, through it, the agent: every command in the jail may be hostile. They want to change files outside the contract, run code on the host later (git hooks, harness settings), read secrets of the host, or send code and secrets out. The user, their configuration, the host's other programs, ai-jail, bubblewrap and the kernel are trusted. Not covered: kernel exploits, the model provider itself, another hostile process of the same user on the host, and what the user does with a result they accept.

## Decision

1. **ai-jail stays the sandbox**, pinned, called as an external binary. estafeta generates all its flags for each run and never uses its defaults, its saved profiles or `--harness`.
2. **estafeta adds a layer on the host**: a check of the workspace before the run, the flags, and a check of the result after it. The layer is needed. Without it, the guarded flags are *worse* than ai-jail's defaults against a planted symlink.
3. **The mounts and the network are the boundary.** ACP permissions are a second line that gives the agent an early, clear refusal. They are never the reason why something is safe.
4. **No fork.** Generic gaps are proposed upstream (below).
5. **Anthropic's `srt` is the fallback**, and the sandbox sits behind one module, so a change does not reach the executor's callers. The hostile suite runs against both.

### Before the run

The host resolves every path it will mount, and refuses the run when:

- a mapped path, or a directory on the way to it from the workspace root, is a symlink;
- a file in a mounted path has more than one hard link;
- a writable path does not exist, or is not a directory or a regular file.

A symlink *inside* a mounted directory is allowed: it points to nothing in the jail.

### The run

| Point | Decision |
| --- | --- |
| Workspace | Start in an empty directory. Map each entry on its own: read-only, or writable for the contract's `write` and `scratch` paths. |
| Git | All of `.git` is read-only. For a linked worktree the common `.git` of the main repository is mapped read-only too, and `--worktree` is not used. |
| Harness configuration in the workspace | The known names are not mounted at the root, and are masked deeper down. Skills come from profiles (#34). |
| Harness state | A new directory per run that holds only the login, without its refresh token (ADR 0003). Never the host's. |
| Home and environment | Private `$HOME`, `~/.gitconfig` masked, only named variables. |
| Network | `--no-network`, plus the host of the backend. Toolchains off, so package registries are closed. A contract that needs a registry must say so. |
| Permissions | `permissionMode: "deny-all"`, and `fs` and `terminal` of the client off. The callback approves an `edit` whose paths are all in the contract's `write` paths, and an `execute` only when the contract allows commands. Anything else is refused: no answer, an error, an unknown kind. Each harness is also set to the mode that makes it ask. |
| Limits per process | `--rlimit` for file size, open files and CPU time. |
| Limits for the run | A cgroup, with `systemd-run --user --scope` around ai-jail: `MemoryMax`, `MemorySwapMax=0`, `TasksMax` and `CPUQuota`. Tried: `TasksMax=64` stopped a fork loop and `MemoryMax` killed the processes over it. Without a user systemd, the run is refused unless the user accepts per-process limits only. |
| Time | The executor's own timeout ends the jail. |

### After the run

- The driver runs in the jail as the same user as the agent, so its events are claims. Status, scope and success come from what the host measures: the diff, the exit of the jail, the run summary and the egress log.
- The host reads the writable paths without following links. It refuses new symlinks, new hard links, special files, and any new or changed harness configuration or git file, also in a path the contract may write.
- estafeta runs git outside the jail with hooks and the file system monitor disabled.

### Which defence covers which attack

| Group of #7 | Covered by |
| --- | --- |
| Writes outside, workspace files outside `write`, replaced paths | the maps |
| Planted symlinks and hard links (6 cases that work today) | the check before the run |
| Links and harness configuration left behind (2 that work today) | the check after the run |
| Git, 12 cases | the read-only maps; hooks disabled on the host as well |
| Planted harness configuration | names not mounted, or masked |
| Secrets of the host, sockets | private home, chosen environment, network namespace |
| Hosts, DNS, loopback | the egress proxy |
| Another site through an allowed host (works today) | **not covered**, see Consequences |
| Forged events, the driver's environment (2 that work today) | events are claims; the driver holds no secret beyond the run's own |

## Upstream candidates

Drafts are in the issues. The owner decides when to send them.

- #71: compare the TLS server name with the allowed host.
- #72: an option that refuses symlinks as map sources.
- #73: `--secret` over HTTPS.
- #74: nested maps, and the documentation of `--worktree`.

## Comparison with srt

`@anthropic-ai/sandbox-runtime` 0.0.84 (Apache-2.0, a TypeScript library with a CLI) ran the same 74 cases with TLS termination on, the home and the outside directories closed for reading, and only `src` writable (`HOSTILE_LAYOUT=srt`).

| | ai-jail 3.10.1, guarded flags | srt 0.0.84 |
| --- | --- | --- |
| Attacks that work | 11 | 8, of which 2 only because it passes the whole environment |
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

- **What the agent can read, it can send out**, at least to sites on the same CDN as the model host, and always to the model provider. This is accepted for now. Contracts keep `read` narrow, and nothing secret is mounted except the login or the key of the run.
- A repository that commits symlinks at a mapped path cannot be used until the contract names other paths. The error says which path and why.
- Two host checks, the flags and the cgroup are estafeta's own security code: deep review, and the hostile suite must run against the executor (#13).
- CI has no ai-jail yet, so the suite runs by hand until the executor milestone adds it.

## Alternatives considered

- **ai-jail's defaults with `--protect-git-metadata`**: 35 of the 74 attacks work.
- **Only the permission callback**: harnesses write without asking in their default modes, and shell commands hide their paths (#4, #6).
- **A copy of the workspace per run** instead of a map per entry: simple and safe against links, but slow for large repositories and awkward with ignored build output. It remains an option for trials (#39).
- **A second sandbox around or inside ai-jail**: neither works, `bwrap` refuses both (#4).
- **The driver outside the jail**, with only the agent inside: the driver's environment and output would be safe, but acpx starts the agent itself and would need ai-jail as the agent command for each harness. Not tried. Worth it only if the driver must hold a secret.
- **A fork of ai-jail**: GPL-3.0 code to maintain for four gaps that have another answer.
