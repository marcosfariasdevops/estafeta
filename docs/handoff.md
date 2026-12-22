# Handoff

Starting point for the first working session in this repository. Written on 2026-12-21 at the end of the planning session in [repo-standard](https://github.com/marcosfariasdevops/repo-standard). Live status lives in the GitHub issues and milestones; this file holds the context behind them.

## What estafeta is

A public, Apache-2.0, TypeScript tool that hands **contracts** (never free prompts) to coding agents and returns verified results. A **profile** picks the model, the harness that runs it, the backend that bills it, the skills and MCP servers it gets and its sandbox policy. Harnesses are driven over ACP by [acpx](https://github.com/openclaw/acpx) inside the [ai-jail](https://github.com/akitaonrails/ai-jail) sandbox, plus estafeta's own security layer. Interfaces: a CLI and an MCP server. Decisions: [ADR 0001](adr/0001-stack-and-scope.md). Vocabulary and layers: [architecture.md](architecture.md).

## Where to start

Milestones 1, 2, 3 and 6 are done. The work paused on 2026-12-22, before milestone 4, after a review of the whole repository and of the plan. No branch or pull request is open from before the pause.

1. Read the decisions of milestone 2: [ADR 0002, sandbox](adr/0002-sandbox-strategy.md) and [ADR 0003, backends and billing](adr/0003-backends-and-billing.md). The evidence is in `docs/spikes/`.
2. Read what milestone 3 built: profiles and contracts in [architecture.md](architecture.md), the [privacy rules](privacy.md), and `estafeta validate` and `estafeta profiles`.
3. Read what milestone 6 built: traces and summaries in [architecture.md](architecture.md), the [prices](pricing.md) and the [estimated tokens](estimation.md). Nothing calls them yet; #101 and #13 list what the executor has to call.
4. Start milestone 4 with what waits for nothing: the gaps in the checks (#95), the recorder (#96), the tools of a sandbox policy (#97), and the missing tests (#106). #104 and #105 repair the scripts shared with repo-standard; #104 comes before the first release (#52).
5. Run the harnesses in `srt` (#75) before the mounts (#98) and the logins (#99), because the result can change the choice of sandbox. It spends the quota of the owner's accounts, so ask first.
6. The executor (#13) puts the parts #96 and #98 to #101 together.

Four decisions are open. Each issue has a proposal: how to keep a contract out of login directories (#95), what backs a `scratch` path (#98), who installs acpx and the adapters (#99), and which jail runs the check that counts (#18).

Follow `AGENTS.md` for issues, worktrees, commits, pull requests and review.

## Milestones

In working order; the number is only the GitHub identifier.

| # | Milestone | Issues |
| --- | --- | --- |
| 1 | [Bootstrap](https://github.com/marcosfariasdevops/estafeta/milestone/1) | #1 rulesets and hooks, #2 TypeScript skeleton, #3 architecture and glossary, #20 telemetry ADR |
| 2 | [Runtime spike: acpx inside ai-jail](https://github.com/marcosfariasdevops/estafeta/milestone/2) | #4 acpx CLI × five harnesses, #5 harness × backend, #6 embedded `acpx/runtime`, #7 hostile-workspace suite, #8 ADR sandbox strategy, #9 ADR backends and billing, #21 estimator spike, #34 skill activation per harness |
| 3 | [Profiles and contracts](https://github.com/marcosfariasdevops/estafeta/milestone/3) | #10 profile schema, #11 contract schemas, #12 `validate` and `profiles`, #48 privacy rules per repository |
| 6 | [Telemetry, pricing and token estimation](https://github.com/marcosfariasdevops/estafeta/milestone/6) | #22 recorder, #23 pricing, #24 estimators |
| 4 | [First contract end to end: locate](https://github.com/marcosfariasdevops/estafeta/milestone/4) | #75 harnesses in `srt`, #95 gaps in the checks, #96 recorder, #97 tools in a sandbox policy, #98 mounts, #99 logins and backends, #100 may a session open, #101 usage and price, #102 host of Antigravity, #104 secret scan and review gate, #105 workflow scripts, #106 missing tests, #13 executor, #14 ledger, #15 `locate` via CLI, #16 MCP server, #29 offline profile diagnostics, #35 agent observations, #49 worktree lock and crash recovery, #50 retention and `clean`, #51 `init`, #52 package and release workflow. Version 0.1 follows. |
| 5 | [Implement contracts](https://github.com/marcosfariasdevops/estafeta/milestone/5) | #17 diff guard, #18 check and fix loop, #19 review and commit, #53 long runs over MCP. Version 0.2 follows. |
| 7 | [Bench and compare](https://github.com/marcosfariasdevops/estafeta/milestone/7) | #25 locate suite, #26 report, #30 metered spending ceiling, #65 DeepSeek API and a reached limit (waits for a key). Start after locate. |
| 8 | [Skills by model and contract kind](https://github.com/marcosfariasdevops/estafeta/milestone/8) | #36 trusted sources and staging, #37 delivery and activation per harness. Start after milestones 5 and 7; #36 can start after milestone 4. |
| 9 | [Trials and local evidence](https://github.com/marcosfariasdevops/estafeta/milestone/9) | #38 ADR trials and evidence, #27 implement bench fixtures, #39 trial runner, #40 compare and adopt, #41 local recommendations. Start after milestones 5, 7 and 8. |
| 10 | [Shared evidence and results site](https://github.com/marcosfariasdevops/estafeta/milestone/10) | #42 evidence format, #43 publish with consent, #44 ranked results site, #45 shared evidence in recommendations, #54 review gate for outside authors. Start after milestone 9. |
| 11 | [Upstream sandbox fixes](https://github.com/marcosfariasdevops/estafeta/milestone/11) | #71 to #74, reports to ai-jail. No milestone waits for it. Start after #75; the owner approves each report. |

The locate benchmark can proceed alongside implement.

- The executor (#13, #100) requires caller authorization before any metered session, including fallback and review. A `flat` backend needs it too, unless the user has set that its plan refuses at the limit (ADR 0003). Over MCP, the person who registers the server must also start it with `--allow-metered`.
- Version 1 supports Linux only.
- Privacy rules in the user config (#48) say which providers may receive a repository's code. They also hold for fallback, review and trials.
- Only the contract's paths are in the jail: `read` paths read-only, `write` and `scratch` paths writable. `.git` and git-ignored files stay out unless the contract asks for them (ADR 0002). Each run gets its own harness state with only the login, without its refresh token, never the host's own directory. Permissions deny by default; commands are approved and recorded, because the mounts limit them. Everything that leaves the jail is untrusted.
- Locate verifies target membership and quoted lines. Raw failure output requires explicit opt-in.
- Implement starts with a clean worktree and index, on a branch the caller created. The diff guard covers git-ignored files; a check writes build output only to `scratch` paths. `next-profile` runs one extra attempt after `max_attempts`. estafeta commits outside the jail with git hooks disabled. #11 defines the terminal statuses and #19 decides commit eligibility. Dependency scheduling is deferred to batches.
- Reports distinguish measured session duration from unknown model time. Estimated input tokens are a lower bound. Benchmarks match each reference location once, check the spending ceiling before each run and disclose any overrun by the last run.
- Agents report problems and disagreements as `observations` in the result (#11, #35). They only inform. Long-term memory between sessions is out of scope: a user who wants it adds an MCP server to a profile.
- Skill rules in the user config match model, backend, harness and session kind (#10). An `active` skill is loaded at session start; an `available` one can be loaded by the harness.
- A trial runs variants (profile plus effort or skill overrides) of one contract from the same commit, in separate clones. The person adopts one result. Trials never start by themselves, and small samples are reported as `insufficient`.
- Publishing evidence needs explicit consent and includes only allowed metrics and categories. The site ranks results by group and keeps repeatable `bench` results apart from `field` results.

Later milestones, not published yet. Milestone 2 is done, so they can be planned; its answers are in the ADRs and in `docs/spikes/`:

- **Guidance pack**: a pack of skills, MCP config and rules that teaches each orchestrator to use estafeta. Consider [rulesync](https://github.com/dyoshikawa/rulesync) for rendering it.
- **Batches, background jobs and compare** (acpx has `compare`).
- **repo-standard integration**: a thin skill that replaces `skills/delegate`.

## Research notes (2026-12-21, from docs, written before the spikes; where they differ, `docs/spikes/` is right)

### acpx

- https://github.com/openclaw/acpx, MIT, v0.27.1 (2026-12-18), Node `>=22.13.0`, pre-1.0. A headless ACP client that explicitly does not want to be an orchestrator (`VISION.md`).
- Built-in agents cover all five harnesses:

| Harness | acpx name | Launch command |
| --- | --- | --- |
| OpenCode | `opencode` | `opencode acp` |
| Codex | `codex` | `npx @agentclientprotocol/codex-acp` |
| Claude Code | `claude` | `npx @agentclientprotocol/claude-agent-acp` |
| Antigravity | `antigravity` | official runtime `agy_acp_server.par`, or override `{"agents":{"antigravity":{"argv":["agy","acp"]}}}` |
| DeepSeek Harness | `deepseek-harness` | `dsh --profile acp` |

- CLI flags:
  - `--format json`: NDJSON events.
  - `--model <id>` and `--config-option reasoning_effort=<v>`.
  - `--mcp-config <file>`: per-invocation `mcpServers`, replacing the project and global ones.
  - `--permission-policy`: `autoApprove`/`autoDeny`/`defaultAction` by tool kind or title, not by path.
  - Modes `--approve-all`, `--approve-reads`, `--deny-all`.
  - Exit codes: 0 success, 1 agent error, 2 usage, 3 timeout, 4 no session, 5 permission denied, 130 interrupted.
- Embedded API (`acpx/runtime`):
  - `onPermissionRequest`;
  - `permissionMode`;
  - `agentProcessEnvAllow` / `agentProcessEnvBlock`;
  - `mcpServers` per session;
  - `acpx/flows`: workflows with checkpoints, a possible base for the implement loop.
- Caveats:
  - The docs say it is not a sandbox.
  - The Claude adapter loads project and local Claude settings, so workspace skills with `allowed-tools` can pre-approve tools before acpx sees the request.
  - Usage arrives only when the adapter sends it.
  - If `onPermissionRequest` throws or returns nothing, the configured policy and mode decide, so the base must be `deny-all`. `fs/*` and terminal operations follow the client's permission mode.
  - It does not guarantee cleanup after its host process dies (`docs/runtime-process-lifecycle.md`).

### ai-jail

- https://github.com/akitaonrails/ai-jail, GPL-3.0, v3.10.1 (2026-12-20). Uses bwrap, Landlock and seccomp on Linux, Seatbelt on macOS.
- `ai-jail [OPTIONS] -- COMMAND`. Flags:
  - paths: `--rw-map`, `--map`, `--ro-map`, `--mask`, `--deny-path`;
  - git: `--protect-git-metadata`;
  - network: `--no-network`, `--allow-host` (CONNECT proxy);
  - environment: `--env NAME`;
  - inspection: `--dry-run`.
- A private tmpfs `$HOME` by default; the environment is filtered to an allow-list.
- Defaults that are too open for estafeta (from its README, to confirm in #4 and #7):
  - the project directory is writable;
  - `--protect-git-metadata` leaves objects, refs and the index writable;
  - `--allow-host` is added to the harness and package registry hosts; use `--no-network --allow-host HOST` with `--no-toolchains`;
  - for a known harness command, the host's own state directory is mounted for writing; `--no-agent-state` turns it off.
- Also useful: `--rw-map SOURCE:DEST`, `--rlimit` (per process), `--cpus`, `capabilities --json`, `status --json` (`docs/WRAPPER_INTEGRATION.md`).
- Its goal is "to prevent accidents"; it is not a defence against attackers.
- Use it as an external binary only, never vendored, so its GPL does not apply to estafeta.
- To check in #4:
  - onboarding for an unknown command;
  - stdout without a tty;
  - harness state dirs;
  - the common dir of a linked worktree.
- Fallback: Anthropic [sandbox-runtime](https://github.com/anthropics/sandbox-runtime) (`srt`, Apache-2.0, v0.0.84, JSON settings with `allowWrite`, `denyRead`, `allowedDomains`).
- Rejected:
  - Landlock-only tools (nono, landrun): they cannot keep `.git` read-only inside a writable path, mask files or give a private `$HOME`.
  - Containers and microVMs: heavier than needed.
  - agent-safehouse: macOS only.

### DeepSeek Harness and backends

- **DeepSeek Harness** (`dsh`):
  - https://github.com/deepseek-ai/deepseek-harness, MIT, npm `@deepseek-ai/dsh` 0.3.0-rc.4, Node `^24.22.3 || >=26.13.1`, developer preview.
  - Headless: `dsh --profile headless [--json] [--session-id] [--permission-mode] [--approval-policy ask|never] [--add-dir] [--patch file.yml] task`. There is no `--model` flag; the model comes from config.
  - The ACP profile is `--profile acp`.
  - DeepSeek API: `DEEPSEEK_API_KEY`, default `baseURL` `https://api.deepseek.com/anthropic`.
  - Custom providers: `cordis.patch.yml` → `llm-pi-ai` → `config.providers.<id>` with `apiKeyEnv`, `api`, `baseURL`, `models`.
- **OpenCode Go** (https://opencode.ai/docs/go):
  - Subscription plans: Go $10/mo, Go Plus $40/mo, Go Teams $20 per member, each with 5-hour, weekly and monthly usage limits.
  - Base URL `https://opencode.ai/inference/go` with `/openai/v1/chat/completions`, `/openai/v1/responses`, `/anthropic/v1/messages` and `/google/v1beta/...`; keys look like `oc_sk_...`.
  - DeepSeek models: `deepseek-v4.1-flash`, `deepseek-v4-pro`.
  - Other harnesses are allowed (https://opencode.ai/docs/console/harnesses/) if they send a stable `x-opencode-session` header and their own User-Agent.
  - That page lists DeepSeek Harness as a "known problematic client", so test it in #5.
- **Claude Code on Go:** `ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic`.
- **Codex on Go:** `[model_providers.*]` in `~/.codex/config.toml` only.

### Native skills per harness

| Harness | User skill dirs | Project skill dirs | Extra or per-run | Load now |
| --- | --- | --- | --- | --- |
| OpenCode 2.5.1 | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` | `.opencode/skills`, `.claude/skills`, `.agents/skills` | `"skills": [dirs]` in `opencode.json` | `@skill-id` |
| Codex 0.179.0 | `$HOME/.agents/skills` | `.agents/skills` | `--profile`, `-c` | `$skill-name` |
| Claude Code 2.1.353 | `~/.claude/skills` | `.claude/skills` | `--add-dir`, `--plugin-dir` | leading `/skill-name`; subagent `skills: [...]` preloads the full text |
| agy 1.6.1 | `~/.gemini/config/skills`, `~/.agents/skills` | `.agents/skills` | plugins, `--settings` | `/skill-name` |
| dsh 0.3.x | `$DSH_HOME/skills`, `$DSH_AGENTS_HOME/skills` | `.dsh/skills`, `.agents/skills` | `customSkillDirs`, `includeDefaultRoots: false` | `/name` is injected before the model step |

ACP itself has no skills, so skill delivery stays per harness. Placing staged skills read-only in the jail's private `$HOME` works whatever the transport.

### Other projects checked

None covers scoped contracts, sandbox, check and review loops, billing-aware profiles and a ledger:

- [Composio agent-orchestrator](https://github.com/ComposioHQ/agent-orchestrator)
- [vibe-kanban](https://github.com/BloopAI/vibe-kanban)
- [claude-squad](https://github.com/smtg-ai/claude-squad) (AGPL)
- [agentapi](https://github.com/coder/agentapi) (archived)
- [PAL `clink`](https://github.com/BeehiveInnovations/pal-mcp-server)
- [LiteLLM](https://github.com/BerriAI/litellm)
- [claude-code-router](https://github.com/musistudio/claude-code-router)

[rulesync](https://github.com/dyoshikawa/rulesync) (MIT) renders rules, MCP and skills for Claude Code, Codex, OpenCode, Antigravity CLI and DeepSeek Harness, but writes files only; it has no per-run mode.

## Reference design: delegate

`skills/delegate/` in repo-standard (`dev` at `400a6b4`; the agy engine is on `milestone/3-antigravity-engine-acp-transport` at `00266c9`). Read it for ideas, do not port it line by line:

- `scripts/engines.py`:
  - `sandbox_prefix()`: the bwrap layout, the masks, the read-only `.git` and the private `$HOME`;
  - `AGY_WORKSPACE_ROOTS`, `AGY_RW_DENY_NAMES`: harness config a workspace can plant;
  - per-engine builders and parsers.
- `scripts/delegate.py`:
  - routing (`load_routing()`);
  - the round loop, `review_prompt()` and commits;
  - the unit contracts (`load_unit()`).
- `scripts/scope.py` (`guard()`), `scripts/ledger.py`, `scripts/history.py`, `scripts/run_check_mcp.py`.
- `templates/routing.toml`, `templates/unit.toml`, `templates/*-report.schema.json`.
- `tests/test_delegate.py`: the source of hostile-workspace cases.

The repo-standard planning that led here sits in its milestones 4–6 (issues #83–#98), now on hold; they will be closed as superseded or migrated once estafeta covers them.
