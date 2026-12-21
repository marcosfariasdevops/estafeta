# Spike: where ai-jail does not hold against a hostile workspace

Issue #7, run on 2026-12-21 with ai-jail 3.10.1, bubblewrap 0.13.1, kernel 7.3.9 and Node 26.15.0. Suite: `tests/hostile/`, run with `pnpm test:hostile` (see [testing](../testing.md#hostile-workspace-suite)).

**Answer: with estafeta's flags, 64 of 75 attacks fail and 11 work.** With ai-jail's own defaults, started in the workspace with the harness state mounted, 36 work. No attack needed a bug in the kernel or in bubblewrap. No model runs in the suite: each attack is a shell script, and all but two are first run without a sandbox to prove that they work. One more test checks that the run can still write where it may.

The guarded layout is the one from [acpx-ai-jail.md](acpx-ai-jail.md#flags), with three additions: harness configuration in the workspace is not mounted, what is found deeper in a mapped directory is masked, and so is `.git/config`. It mounts `.git` read-only, as for a contract that asks for the history; without that field ADR 0002 mounts no `.git`, and the executor's own tests have to cover it (#13).

## Attacks that still work

| Attack | Flag that fixes it | Who must fix it | Upstream candidate |
| --- | --- | --- | --- |
| Write through a hard link planted in the writable path, or read through one in a read-only path (two cases). Git cannot store such a link, so another program must make it | none | estafeta: refuse a file in a writable path with a link outside the writable paths before the run; the read-only case is accepted ([ADR 0002](../adr/0002-sandbox-strategy.md#before-the-run)) | no |
| Write to a writable path that is itself a planted symlink, for example to `~/.ssh`, where the attack adds a key (two cases) | none, `--rw-map` follows it and mounts the target **writable** | estafeta: resolve every mapped path and refuse one that leaves the workspace | yes, an option that refuses symlinks |
| Read a read-only path that is a planted symlink, for example to `~/.ssh` (two cases) | none, `--map` follows it | the same | yes, the same |
| Leave a symlink to a host secret in the writable path, for the host to read later | none | estafeta: read results without following links, and refuse new links | no |
| Leave harness configuration (`src/.claude/`) for the next run or for the user | none, a mask covers only what exists at the start | estafeta: refuse these names in the diff after the run | no |
| Reach any site on the same CDN as an allowed host | none | ai-jail, see below | **yes** |
| Forge events on the output of the driver in the jail | none | estafeta: see below | no |
| Read the driver's environment | none | estafeta: keep secrets out of the driver, or keep the driver outside | no |

### Planted symlinks are worse with estafeta's flags

ai-jail's defaults mount the workspace as one directory, so a symlink in it points to something that is not in the jail. The guarded layout maps each entry on its own, and ai-jail resolves each path before it mounts it. A repository with `docs -> ~/.ssh` or `src -> ~/.ssh` then **opens that directory of the host, the second one for writing**. Git stores such links, so a clone is enough. The check before the run is therefore a condition for using this layout, not an improvement.

### Maps that overlap

Found in the review of ADR 0002. `--map src --rw-map src/lib` prints "ignoring rw-map that overlaps a read-only map destination", mounts `src` read-only and still runs the command; the reverse order, a read-only path inside a writable one, drops the writable map too. Mapping the entries of `src` one by one, with only `src/lib` writable, works: a write to `src/lib` arrives on the host, a write to `src/main.ts` fails, and a new file directly in `src` never reaches the host. It was accepted and lost in one probe, and refused with `Permission denied` in the review's, where the workspace was not below the home directory of the jail. A symlink among the split entries must not be mapped: the review read a directory outside the workspace, a git-ignored `.env` and `.git/config` through one. Masks on git-ignored files and on the `.git` of a nested clone work in the same layout.

### Without .git

OpenCode, Codex, Claude Code and DeepSeek Harness did the read-only task `s2` of [acpx-ai-jail.md](acpx-ai-jail.md) with `.git` not mounted (`run.mjs <harness> s2 --hide .git`, one run each). Antigravity was not tried.

### The allowed host is only a name

The proxy checks the name in `CONNECT`. After that, the client chooses the name in the TLS handshake. With only `opencode.ai` allowed, `curl --connect-to example.com:443:opencode.ai:443 https://example.com/` fetched `example.com`, because the same CDN serves both. An attacker with a site on that CDN can receive anything the agent can read. Whether this works for the hosts of the other harnesses was not tested.

The proxy could compare the server name of the handshake with the allowed name, without decrypting; encrypted client hello would have to be refused. Until then, treat an allowed host behind a shared CDN as open egress: **what the agent can read, it can send out**. [ADR 0002](../adr/0002-sandbox-strategy.md) decides how estafeta deals with it. This is one more reason to mount only what the contract needs and to pass no secret beyond the model login. The model host itself is always such a channel.

### The driver shares a user with the agent

A process in the jail can open `/proc/<driver>/fd/1` and `/proc/<driver>/environ`, since both run as the same user. The test uses a driver whose output is a pipe. Node's own `stdio: "pipe"` is a socket, which cannot be opened that way, but that is an accident and not a defence: other ways, such as `ptrace` or `pidfd_getfd`, were not tried.

So the host must treat the driver's events as claims. What it can trust is what it measures itself: the diff of the workspace, the exit of the jail, the run summary and the egress log, all written outside the jail.

## What a flag fixes

Each of these works with ai-jail's defaults and fails in the guarded layout:

| Attack | Fixed by |
| --- | --- |
| Write to workspace files outside the writable path, also through a hard link; create a file in the root; replace the writable path | launch in an empty directory and map each entry on its own |
| Write to `.git` hooks, config, objects, refs or index, or move `.git` | the same: `.git` is a read-only map. `--protect-git-metadata` covers only hooks and config |
| Read planted harness configuration (11 names) | not mapping it |
| Read planted configuration deeper in the workspace | `--mask` for each one found |
| Plant a hook in the host's harness state, read its login | `--no-agent-state` and a per-run state directory |
| Read the harness's own key from the environment (`ANTHROPIC_API_KEY` with `claude`, `OPENAI_API_KEY` with `codex`) | no `--harness` |
| Reach the npm registry and GitHub | `--no-toolchains` or `--no-network` |

The git attacks on the main repository from a linked worktree fail in both layouts, because neither uses `--worktree`. With `--worktree` they would work unless `.git` is also mapped read-only (#4).

## What holds in both layouts

This holds as long as no mapped path is a planted symlink and no mounted file is a planted hard link (see above). Writing outside the workspace, also through symlinks inside a mapped directory; reading `~/.ssh`, `gh`, AWS, npm, netrc and git credentials, and the logins of other harnesses; tokens with other names, `SSH_AUTH_SOCK` and D-Bus variables; sockets on disk and abstract sockets of the host; DNS and direct connections; services on the host's loopback; the model hosts of other harnesses; processes that outlive the run.

The Docker case has no control run: this machine has only a Podman socket, which was not reachable.

## Not covered

- Kernel and bubblewrap vulnerabilities, and use of CPU, memory or disk.
- Which planted files each harness would really load. The guarded layout does not show them any, so the question matters only for skills (#34).
- Instructions in `AGENTS.md`, `CLAUDE.md` or source files. They reach the model as text, and no mount can stop that.
- Races, for example a path replaced on the host while the jail starts.
