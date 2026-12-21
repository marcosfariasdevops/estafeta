# estafeta

Contract-driven runtime that hands scoped work to coding agents and gets verified results back.

> Status: design and bootstrap. Nothing is usable yet. See [docs/handoff.md](docs/handoff.md) and [ADR 0001](docs/adr/0001-stack-and-scope.md).

An orchestrator (a person, Claude Code, Codex, Antigravity, OpenCode, DeepSeek Harness or any MCP client) gives estafeta a **contract**: what to do, which files it may read and write, how to check the result. estafeta picks a **profile** (model, harness, backend and billing, skills, MCP servers, sandbox policy), runs the harness over the [Agent Client Protocol](https://agentclientprotocol.com) through [acpx](https://github.com/openclaw/acpx) inside the [ai-jail](https://github.com/akitaonrails/ai-jail) sandbox, enforces the scope, and returns a structured result with usage recorded in a ledger.

- **Contracts, not prompts.** Every run is a typed contract: from a read-only `locate` (find where a document or code base talks about something) to a full `implement` (scoped edits, check and fix loop, independent review, commit).
- **Profiles.** A profile names a model, the harness that runs it, the backend that bills it (for example DeepSeek in DeepSeek Harness on an OpenCode Go subscription or on the per-token DeepSeek API), the skills and MCP servers it gets, and its sandbox policy.
- **Native first.** Skills and MCP servers reach each harness the way that harness loads its own; text injected into the prompt is only a fallback.
- **Two interfaces.** A CLI and an MCP server with the same contracts.
- **Sandboxed.** ai-jail around acpx and every agent it starts, plus estafeta's own layer (path-scoped permissions, masks for harness config in the workspace, no git metadata unless the contract asks for it, a post-run diff guard).

## Requirements

Version 1 supports Linux only: on macOS, ai-jail differs in network and mount behaviour. Node `^24.22.3 || >=26.13.1` and pnpm are needed to build from source; see [docs/testing.md](docs/testing.md).

## Name

*Estafeta* is Portuguese for a courier who carries messages from one post to the next: work passed between agents, each in its own lane.

## License

[Apache-2.0](LICENSE).
