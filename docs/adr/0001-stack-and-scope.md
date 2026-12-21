# ADR 0001: Stack and scope

- Status: accepted
- Date: 2026-12-21

## Context

The `delegate` skill in [repo-standard](https://github.com/marcosfariasdevops/repo-standard) (`skills/delegate/`) hands bounded coding work from an orchestrator to an implementer CLI (OpenCode, Codex, Claude Code, Antigravity `agy`) with routing tiers, a hand-written bubblewrap sandbox, check and fix retries, an independent review round, commits with AI trailers and a usage ledger. Each engine needs its own command builder and output parser, skills reach engines unevenly, the harness decides billing, and the sandbox is maintained by hand. repo-standard is a stable workflow standard copied into downstream repositories; this runtime changes weekly and pulls Node, ACP adapters and a sandbox tool, so it does not belong there.

## Decision

1. A new public repository, `estafeta`, under Apache-2.0. `delegate` is the reference design; no code is migrated as is.
2. TypeScript on Node. The runtime embeds [acpx](https://github.com/openclaw/acpx) (`acpx/runtime`, MIT) as the ACP client for every harness: OpenCode (`opencode acp`), Codex (`codex-acp`), Claude Code (`claude-agent-acp`), Antigravity (`agy acp` or its ACP runtime) and DeepSeek Harness (`dsh --profile acp`). Embedding gives path-aware permission decisions (`onPermissionRequest`), per-agent environment allow-lists and per-session MCP servers.
3. Sandbox: [ai-jail](https://github.com/akitaonrails/ai-jail) (GPL-3.0) wraps the process that runs acpx, so every agent inherits it. It is called as an external binary, never vendored or linked. ai-jail targets accident prevention, so estafeta adds its own layer on top for a hostile workspace; generic fixes go upstream as pull requests, and a fork is a last resort if an essential fix is refused.
4. The unit of work is a **contract**, never a free prompt. Contract kinds range from read-only (`locate`: find the places in a document or code base about a topic) to `implement` (scope, check, review, commit).
5. A **profile** is the unit of choice: model, harness, backend and billing, skills, MCP servers and sandbox policy, selected by name.
6. Skills and MCP servers are delivered natively to each harness; prompt injection of a skill is only a fallback, and every fallback is reported.
7. Two interfaces over the same core: a CLI and an MCP server. The CLI is the fallback if MCP clients fade.
8. The repository follows repo-standard (`standard.py`, profile `generic`): issues, worktrees, Conventional Commits, `check` and `review` gates.

## Consequences

- One transport and one event format instead of a parser per harness; harness-specific work shrinks to setup, skill placement and backend configuration.
- Runtime dependencies: Node, acpx and its adapters (pinned), ai-jail, and the harness CLIs.
- Security relies on ai-jail plus estafeta's layer; a hostile-workspace test suite decides whether that layer is enough.
- acpx and several adapters are pre-1.0: pin versions and record the tested versions.

## Alternatives considered

- Keep growing `delegate` in Python inside repo-standard: rejected, see Context.
- Drive the acpx CLI from Python: loses the permission callback and the environment allow-list.
- Other sandboxes: Anthropic `srt` (Apache-2.0, the main fallback), Landlock-only tools (nono, landrun; cannot keep `.git` read-only inside a writable path, mask files or give a private `$HOME`), containers and microVMs (heavier than needed).
- Other orchestrators (Composio agent-orchestrator, vibe-kanban, claude-squad, agentapi, PAL `clink`): none covers scoped contracts, sandbox, check and review loops, billing-aware profiles and a ledger.
