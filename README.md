# estafeta

Contract-driven runtime that hands scoped work to coding agents and gets verified results back.

> Status: early development. The configuration and the contracts can be checked; nothing runs an agent yet. See [docs/handoff.md](docs/handoff.md) and [ADR 0001](docs/adr/0001-stack-and-scope.md).

An orchestrator (a person, Claude Code, Codex, Antigravity, OpenCode, DeepSeek Harness or any MCP client) gives estafeta a **contract**: what to do, which files it may read and write, how to check the result. estafeta picks a **profile** (model, harness, backend and billing, skills, MCP servers, sandbox policy), runs the harness over the [Agent Client Protocol](https://agentclientprotocol.com) through [acpx](https://github.com/openclaw/acpx) inside the [ai-jail](https://github.com/akitaonrails/ai-jail) sandbox, enforces the scope, and returns a structured result with usage recorded in a ledger.

- **Contracts, not prompts.** Every run is a typed contract: from a read-only `locate` (find where a document or code base talks about something) to a full `implement` (scoped edits, check and fix loop, independent review, commit).
- **Profiles.** A profile names a model, the harness that runs it, the backend that bills it (for example DeepSeek in DeepSeek Harness on an OpenCode Go subscription or on the per-token DeepSeek API), the skills and MCP servers it gets, and its sandbox policy.
- **Native first.** Skills and MCP servers reach each harness the way that harness loads its own; text injected into the prompt is only a fallback.
- **Two interfaces.** A CLI and an MCP server with the same contracts.
- **Sandboxed.** ai-jail around acpx and every agent it starts, plus estafeta's own layer (path-scoped permissions, masks for harness config in the workspace, no git metadata unless the contract asks for it, a post-run diff guard).

## Usage

Install the programs listed under [Requirements](#requirements), then let estafeta propose a configuration:

```sh
estafeta init --dry-run  # print the proposed ~/.config/estafeta/profiles.toml
estafeta init            # answer a few questions, and write it
estafeta validate        # check it, also after each change
```

`init` looks for ai-jail, the harnesses and the variables `OPENCODE_API_KEY` and `DEEPSEEK_API_KEY`, and proposes a profile for each combination that it knows. It asks what each flat plan does at its limit and whether some providers must not receive the code of some repositories. Before it writes, it shows the file and asks; then it runs `doctor` for each new profile. It never changes an existing configuration: it prints what could be added. It starts no session, uses no network, installs nothing and never shows a key. `--yes` takes the defaults without a question: the limit of each plan stays `unknown`, so its runs need `--allow-metered`, and there is no privacy rule. A new file needs a terminal or `--yes`: without both, `init` prints it, writes nothing and exits with 1, as it does after a no.

You can also start from [`examples/profiles.toml`](examples/profiles.toml), which shows more. The fields are described in [docs/architecture.md](docs/architecture.md#profiles), the privacy rules in [docs/privacy.md](docs/privacy.md).

```sh
estafeta validate                   # check the configuration
estafeta validate fix-retries.toml  # and a contract, with its profiles and the privacy rules
estafeta profiles                   # who can do the work, and how it is billed
estafeta doctor --profile daily     # whether this computer can run a profile
estafeta history --since 2026-12-01  # tokens, time and cost of the recorded runs, per profile
```

`validate` prints one line per problem and exits with 2 when there is one. A warning, such as a privacy rule for a path that does not exist, does not change the exit code. `doctor` checks a profile and its fallbacks without starting a session or using the network: the programs and their versions, the variables with keys, the login of the harness and its end, the sandbox (it runs `true` in a jail), the limits of systemd, the skills, and the tools and MCP servers of the profile. Each problem comes with what to do about it, and no key or token is printed. It exits with 1 when something keeps the profile from running; a warning, such as a version that was not tested, does not count. `history` reads the local ledger, which stays empty until estafeta can run contracts; `--profile` and `--since` choose the runs, and a record that it cannot read is skipped with a warning. These commands take `--json`; the output follows [`cli-validate`](schemas/cli-validate.schema.json), [`cli-profiles`](schemas/cli-profiles.schema.json), [`cli-doctor`](schemas/cli-doctor.schema.json) and [`cli-history`](schemas/cli-history.schema.json). When `profiles` or `history` fails, it prints only the error, on stderr. Examples of contracts: [`examples/`](examples/).

## Requirements

Version 1 supports Linux only: on macOS, ai-jail differs in network and mount behaviour. Node `^24.22.3 || >=26.13.1` and pnpm are needed to build from source; see [docs/testing.md](docs/testing.md).

A run needs ai-jail with bubblewrap, acpx and the program of the harness in `PATH`. These versions were tested ([docs/spikes/acpx-ai-jail.md](docs/spikes/acpx-ai-jail.md)); `doctor` reads them from [`tested-versions.json`](tested-versions.json) and warns about others.

| For | Program | Version |
| --- | --- | --- |
| the sandbox | `ai-jail` | 3.10.1 |
| every harness | `acpx` | 0.27.1 |
| OpenCode | `opencode` | 2.5.1 |
| Codex | `codex-acp` | 2.16.1, with `@openai/codex` 0.178.0 |
| Claude Code | `claude-agent-acp` | 0.119.0, with `@anthropic-ai/claude-agent-sdk` 0.3.353 |
| Antigravity | `agy` | 1.6.1 |
| DeepSeek Harness | `dsh` | 0.3.0-rc.4 |

## Name

*Estafeta* is Portuguese for a courier who carries messages from one post to the next: work passed between agents, each in its own lane.

## License

[Apache-2.0](LICENSE).
