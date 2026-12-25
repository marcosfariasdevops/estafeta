# Architecture

The vocabulary and the layers of estafeta. Issues, code and documents use these terms with these meanings. This is the target design, not what exists today: the GitHub issues and milestones hold the live status, [handoff.md](handoff.md) the context behind them, and the [ADRs](adr/) the decisions.

## Layers

| Layer | Parts | Responsibility |
| --- | --- | --- |
| Interfaces | CLI, MCP server | Turn a request into a contract and a result into output. No logic of their own |
| Core | profile resolution, contract execution, ledger, telemetry | Decide what runs, check what comes back, record it |
| Executor | ai-jail around `acpx/runtime`, estafeta's sandbox layer | Start one isolated session and answer its permission requests |
| Harnesses | OpenCode, Codex, Claude Code, Antigravity, DeepSeek Harness | Run the model and its tools |

```mermaid
flowchart TB
  subgraph interfaces [Interfaces]
    cli[CLI]
    mcp[MCP server]
  end
  subgraph core [Core]
    profiles[Profile resolution]
    contracts[Contract execution]
    ledger[Ledger]
    telemetry[Telemetry]
  end
  subgraph executor [Executor]
    layer[estafeta's sandbox layer]
    subgraph jail [ai-jail]
      acpx[acpx/runtime]
      harness[Harness]
    end
  end
  backend[Backend]
  cli --> contracts
  mcp --> contracts
  contracts --> profiles
  contracts --> layer
  contracts --> ledger
  contracts --> telemetry
  layer --> acpx
  acpx -- ACP --> harness
  harness --> backend
```

A layer calls only the one below it. Everything that leaves the jail is untrusted until the core has checked it.

## An `implement` run

```mermaid
flowchart TB
  resolve[Resolve profile] --> stage[Stage skills and MCP servers]
  stage --> start[Start jail]
  start --> session[Open ACP session]
  session --> prompt[ACP prompt turn]
  prompt <--> permission[Permission decisions]
  prompt --> guard{Diff guard}
  guard -- outside scope --> record
  guard -- inside scope --> check{Check}
  check -- fails, attempts left --> prompt
  check -- "fails, no attempts left, on_fail = next-profile" --> next[One extra attempt: new session on the first fallback]
  next --> prompt
  check -- fails, nothing left --> record
  check -- passes --> review{Review}
  review -- approved or not requested --> commit[Commit]
  review -- changes, attempts left --> prompt
  review -- "unclear, or changes with no attempts left" --> record
  commit --> record[Ledger record]
```

One pass from the prompt to the check is a [round](#round). The review is a round of its own: a fresh, read-only session, usually on another profile. The diff guard has the last word on scope, whatever the permission decisions allowed. estafeta commits outside the jail with git hooks disabled.

The steps map to [spans](#span): the whole flow is `run`; starting the jail is `jail_start` followed by `adapter_start`; opening the session is `session_open`; each pass is a `round` that holds one or more `turn` spans; a turn holds `tool_call`, `permission_request` and, when the adapter shows them, `model_call` spans. [ADR 0004](adr/0004-telemetry-and-metrics.md) defines them.

A `locate` run is the same flow without the diff guard, check, review and commit: estafeta checks the returned locations instead.

## Contracts

A contract is a TOML or JSON file. The schemas in [`schemas/`](../schemas/) are the source of truth for every field: `contract-locate`, `contract-implement`, `result-locate` and `result-implement`. The TypeScript types come from them (`pnpm run generate`). Complete examples: [`examples/locate.toml`](../examples/locate.toml) and [`examples/implement.toml`](../examples/implement.toml).

| Field | Kind | Meaning |
| --- | --- | --- |
| `version`, `kind`, `id`, `profile`, `brief` | both, required | format version (1), kind of work, the caller's name for it, who does it, the task |
| `cwd`, `timeout` | both | workspace (default: the caller's directory) and time limit in seconds (default: 1800) |
| `read`, `deny`, `history` | both | what the agent sees: default the whole repository, nothing denied, no git history |
| `language` | both | only groups results |
| `targets`, `topic`, `max_results` | `locate` | where to search (globs allowed), for what, and how many places to return (default: 50) |
| `write`, `check`, `commit` | `implement`, required | what may change, the command that must pass, the commit header |
| `scratch` | `implement` | git-ignored build output that the check may write |
| `max_attempts`, `on_fail` | `implement` | rounds to pass the check (default: 3), then `stop` (default) or `next-profile` |
| `review`, `review_profile` | `implement` | `always` (default) or `never`, and who reviews |
| `category` | `implement` | only groups results |

Rules that the schema alone cannot say:

- Paths are relative to the workspace, without `..`, `.` segments or wildcards, and never inside a `.git`. `.` alone is the whole repository; `write` and `scratch` do not accept it. These rules check the text only: links are checked on the host before the run ([ADR 0002](adr/0002-sandbox-strategy.md)).
- A `write` or `scratch` path cannot lie in `deny`, and `scratch` cannot hold a `write` path. A target must lie in `read` and outside `deny`; for a glob, this looks at the directories before its first wildcard. `history` needs the whole repository as `read` and an empty `deny`.
- The scope cannot include the directories of estafeta's own state and configuration, or a place where logins and keys are kept (`loginPaths` in `src/paths.ts`, [ADR 0003](adr/0003-backends-and-billing.md#keys-and-logins)), unless a path only contains them, without a link on the way, and `deny` covers them. Symlinks are followed on both sides, as the kernel does it. A path is refused when its end cannot be known: more than 40 links, a way through `/proc`, a link to a name that is not UTF-8, a directory that cannot be read, or a path too long for the kernel. Missing login directories count only for `write` and `scratch`.
- A list of paths has at most 1000 entries.
- An unknown field is an error, so a contract cannot carry a billing authorization or a privacy rule. `depends_on` is refused until batches exist.

A result carries a run status, and an `implement` result also the outcome of its review. It has a `commit` only when the run succeeded and the review approved or was skipped. A token count always names its sources, and an unknown one has no value. Validation of a result stops at the first problem, because the agent can make it as large as it likes.

## Profiles

The user's configuration is `$XDG_CONFIG_HOME/estafeta/profiles.toml` (`~/.config` by default); `ESTAFETA_CONFIG` replaces it with another absolute path. It is never read from a workspace, and a contract cannot include its directory in the scope. The schema is [`schemas/config.schema.json`](../schemas/config.schema.json), a complete example [`examples/profiles.toml`](../examples/profiles.toml).

| Table | Holds |
| --- | --- |
| `profiles.<name>` | `harness` and `model` (required), `effort`, `backend`, `skills` (`available`, `active`, `exclude`), `mcp`, `sandbox`, `fallbacks`, `co_author` |
| `tiers` | other names for profiles, which a contract can use |
| `backends.<name>` | a service: `provider`, `base_url`, `protocols`, `key_env`, `billing`, `overflow`, `plan`, `pricing`, `headers` ([ADR 0003](adr/0003-backends-and-billing.md)). The name of a harness stands for its own login and takes only `overflow`, `plan` and `pricing` |
| `mcp.<name>` | an MCP server: `command`, `args` and `env` (names only), or `url` |
| `sandbox.<name>` | limits of a run, extra hosts, `tools` of the host, and whether it may run without a cgroup. `default` applies to a profile that names none |
| `privacy.<name>` | which providers may receive the code of which repositories; see [privacy.md](privacy.md) |
| `skill_rules` | globs for `model`, `backend` and `harness`, a list of `kinds`, and the skills to add |

Keys stay in environment variables, which the configuration names in capitals. Values that look like a key are refused in headers and MCP servers. This finds common mistakes, not every secret.

The jail has none of the programs in the user's home. `tools` of a sandbox policy names host directories for it, such as `~/.cargo/bin`: absolute, or starting with `~/`. They cannot hold, or lie in, estafeta's own directories or a place of logins, and a contract cannot name them. A place of logins that does not exist yet does not count: `~/.cargo` passes until `cargo login` writes its file, so name `~/.cargo/bin`, and the executor must ask `protectedPlaces` and `toolInWorkspace` again before it mounts them (#98). `validate` also refuses a profile whose tools overlap with the repository of the workspace. It does not know the other worktrees of that repository or, from a submodule, its superproject. An MCP server with a `url` needs its host in `allow_hosts` of the policy of each profile that uses it.

Resolving a profile for a session kind (`locate`, `implement` or `review`) gives one session and its fallbacks:

- **Billing.** Each session says how it is billed and whether it needs the caller's authorization: always for `metered`, and for `flat` unless `overflow` is `refuse`. Resolution only reports this; the executor enforces it (see [below](#may-a-session-open)). For a harness's own login the billing follows from the kind of login. A login that is missing, or that estafeta does not recognize, counts as `metered`.
- **Fallbacks.** Each fallback is followed by its own fallbacks, and no profile appears twice. A cycle is an error.
- **Skills.** Every rule that matches applies on top of the profile. A review session gets neither the skills of the profile nor those of a rule without `kinds`, only those of rules that name `review`. `exclude` wins over `active`, and `active` over `available`. The glob for `model` also matches the part after the last `/`, so `deepseek-*` covers `opencode-go/deepseek-v4.1-flash`.
- **Endpoint.** The harness takes the first protocol it knows among those of the backend. OpenCode reaches its own services without one, and with a backend its model must start with `opencode-go/`, and Antigravity uses only its login.

### May a session open?

`Gate` in `src/executor/gate.ts` answers this before every session: the first, each fallback and the review. It is the only place that enforces these rules; the CLI and the MCP server pass the caller's authorization in. The first reason that holds refuses the session:

| Code | Reason |
| --- | --- |
| `repository_unreadable` | git cannot read a repository of the scope, so nobody knows which privacy rules apply |
| `provider_forbidden` | a [privacy rule](privacy.md) of the workspace, or of a submodule or nested clone in the scope, forbids the provider |
| `tool_in_repository` | a tool of the sandbox lies in or around one of these repositories, where an agent could have changed it |
| `metered_not_authorized` | the session can cost money, and the caller did not allow it |
| `limit_reached` | the provider says that the limit of the `flat` plan is reached |

A refusal is a `session_open` span without duration, with the code as its `error_code` and the profile in its context. A run without its first or its review session ends as `refused`; a fallback is skipped and counted in `estafeta.fallbacks_refused`.

Only OpenCode Go has an endpoint for the usage of a plan, and only a backend with `key_env` can ask it. For any other plan, and when the endpoint does not answer, the limit is unknown: the session opens. The readings before each session and after the last one decide whether the cost of a plan that may overflow is known (`planStayedBelowLimit`, [ADR 0003](adr/0003-backends-and-billing.md#billing)).

## Traces

Each run writes `$XDG_STATE_HOME/estafeta/traces/<run-id>.jsonl` (`~/.local/state` by default), readable only by its owner. Every line matches [`schemas/trace.schema.json`](../schemas/trace.schema.json); the names and rules come from [ADR 0004](adr/0004-telemetry-and-metrics.md).

| Line | Holds |
| --- | --- |
| `header`, first | `schema_version`, the run id as `trace_id`, the wall-clock start and the context: contract, profile, harness, backend, model, versions and skills |
| `span`, when it ends | `id`, `parent_id`, `name`, `start_ns` and `end_ns` since the start of the run, `status`, `error_code`, attributes, and a `context` with what differs from the header |
| `event` | `jail_exit`, with the exit code of the jail and the id of its `jail_start` span |

- The `run` span is the last line. A trace without it belongs to a run that was interrupted.
- A turn names the `session_open` span of its session in `estafeta.session`.
- A token count always has its source next to it, and an unknown one has no number.
- Known secrets are replaced by the word `redacted`, also inside names. Fields with a fixed set of values, times and currencies stay as they are. There is no field for prompts, model text, tool titles or error messages. The header holds the brief only when the run opts in.

`src/telemetry/` has the recorder that writes these lines, the reader, and `summarize`, which builds the run summary ([`schemas/run-summary.schema.json`](../schemas/run-summary.schema.json)) from them. A summary can therefore be built again from its trace. A time or a cost that nobody knows is `null` there. The costs come from the price table ([pricing.md](pricing.md)), and missing token counts can be estimated ([estimation.md](estimation.md)). In the summary of an interrupted run, all times and tokens are unknown. So are the retries, fallbacks, timeouts and observations, which only the `run` span holds, and the review outcome is absent. Rounds, tools, rate limits and exit codes count what was seen.

`SessionUsage` in `src/executor/usage.ts` ends the turns of a session with what the harness said about them:

- It turns the fields of each harness into the counts of ADR 0004. The total that the harness sends checks them: when the parts are more than the total, the fields mean something else than they did, and the numbers are left out. When they are less, the counts are lower bounds. Zeros mean that the harness does not know.
- `model_usage` of Codex and Claude Code becomes one `model_call` per model, each at its own price. It has the hidden calls of Claude Code and the real numbers of a cancelled turn. Without it, the total of Claude Code is a lower bound.
- `SessionLog` reads the calls of DeepSeek Harness, and those of its subagents, from its session log. The agent can write these files, so there is a limit for all the logs of one read, and reading lets timeouts and signals through. A log with another version, a broken one or one past the limit leaves the counts unknown.
- The cost that the agent reports is the sum of the session, so each turn gets the difference.
- What is still missing is estimated.

Nothing calls it before the executor (#13).

## Ledger

`recordRun` in `src/ledger/ledger.ts` adds one line per run to `$XDG_STATE_HOME/estafeta/ledger/runs.jsonl` (by default under `~/.local/state`): the run summary, as `Recorder.finish` returns it. Nothing calls it before the executor (#13). Lines are only added, never changed, and only the user can read the file.

| Field | Content |
| --- | --- |
| `schema_version` | Version of the record, 1 |
| `run_id`, `trace`, `started_at` | The run, and the file name of its trace, which can be gone |
| `status`, `error_code`, `review_outcome` | How it ended, without any text of the agent |
| `context` | Contract, profile, harness, backend, billing, model, skills, and the versions used, the price table included |
| `usage` | Tokens per metric, each with its sources |
| `cost` | Metered, metered-equivalent and reported cost, and the part of the plan limits |
| `seconds`, `output_tokens_per_second` | Times of the run and its phases |
| `tools`, `permission_denials`, `rounds`, `observations` | What happened, in counts |
| `reliability` | Retries, rate limits, timeouts, exit codes, and fallbacks taken or refused, such as a metered one without permission |

The exact form is [`schemas/run-summary.schema.json`](../schemas/run-summary.schema.json). There is no prompt in it: the brief is kept only in the trace, when the run opts in.

`estafeta history` adds the records up per profile. A run that was recorded again counts once, as in its last record that is not `interrupted`. Tokens of different sources and money of different currencies stay apart, and it says in how many runs a number is unknown. A record of a newer estafeta, or one that cannot be read, is skipped with a warning and stays in the file. When the format changes, `history` keeps reading the older versions.


## Glossary

### Work

#### Contract

A typed request for one piece of work: what to do, what may be read and written, and how the result is checked. It is the only way to ask estafeta for work. Its **kind** is one of:

- `locate`: read-only; finds the places in given files or a tree that talk about a topic, and returns them with short quotes.
- `implement`: edits inside a scope, then a check and fix loop, a review and a commit.

#### Scope

The paths a contract lets the agent read and write, and the paths it hides. Whatever is not in the scope is denied.

#### Run

One execution of one contract, from the accepted request to its final status. It leaves one ledger record and one trace.

#### Round

One pass of a run's loop: an attempt, a fix after a failed check, or a review. A `locate` run normally has one.

#### Observation

Structured feedback from the agent in its result, such as a problem in the environment or a disagreement with the brief. Observations only inform. They never change scope, status or commit eligibility.

### Choosing who does the work

#### Profile

A named choice of model, effort, harness, backend, skills, MCP servers and sandbox policy, with optional fallbacks. Profiles live in the user's config, never in the workspace.

#### Harness

The coding agent program that runs the model and its tools: OpenCode, Codex, Claude Code, Antigravity or DeepSeek Harness. estafeta talks to all of them over the Agent Client Protocol (ACP). The program that gives a harness its ACP interface is its **adapter**.

#### Backend

The service that serves the model to the harness and bills it, for example the DeepSeek API or an OpenCode Go subscription. The same model can be on several backends.

#### Billing

How a backend charges:

- `free`: no charge.
- `flat`: a subscription with usage limits. When it can overflow into paid usage, or this is not known, it needs the same authorization as `metered`.
- `metered`: a price per token. It needs the caller's authorization, which a contract cannot grant.

#### Skill delivery

How a skill reaches the harness:

- `native`: the harness loads the skill the way it loads its own.
- `inline`: estafeta puts the text of the skill in the prompt. A fallback, always reported.

#### Skill rule

A rule in the user's config that adds skills to a session when the model, backend, harness and session kind match. It makes a skill `available` (the harness can load it) or `active` (estafeta loads it at session start).

### Isolation

#### Sandbox layer

estafeta's own protections on top of ai-jail: permissions limited to the scope, masks for harness config and git-ignored files found in the workspace, no git metadata unless the contract asks for it, a separate harness state per run, and the diff guard.

#### Diff guard

The comparison, after every round, of the workspace with its state at the start of the run, git-ignored files included. A change outside the write paths ends the run. The only exception is `scratch`: git-ignored paths that the contract lets the check write, which are never committed.

### Measuring

#### Ledger

The local, append-only record of runs: one summary per run, with its profile, versions, usage, cost, times and final status.

#### Trace

The detailed record of one run: a header and its spans, in one local file. The ledger record links to it.

#### Span

One timed part of a run, with a start, an end, a status and attributes. Spans form a tree.

#### Metric

A number or category measured on a span or a run, with a unit and a source. [ADR 0004](adr/0004-telemetry-and-metrics.md) lists them all.

#### Usage source

Where a token count comes from:

- `reported`: the adapter sent it.
- `backend`: a usage endpoint of the provider returned it.
- `estimated`: a tokenizer or heuristic computed it. For input it is always a lower bound; for output it is one when the harness does not stream the reasoning.
- `unknown`: nobody knows it. It is never written as 0.

#### Price table

The versioned file in this repository with the price of each model on each backend.

#### Metered-equivalent cost

What the tokens of a run would have cost at the metered price of the same model. It makes `flat` and `metered` runs comparable.

### Comparing

#### Bench

A fixed suite of contracts with known answers, run on several variants to compare them.

#### Variant

What a comparison varies: a profile plus optional overrides of effort or skills.

#### Trial

Several variants of one real contract, run from the same commit in separate clones. A person adopts one result at most.

#### Evidence

Measured results that support a recommendation. Its class is one of the following, and the two are never merged:

- `bench`: from the bench; anyone can repeat it.
- `field`: from trials on real work; others cannot repeat it.

## What estafeta does not do

- Accept free prompts: every run is a contract.
- Install harnesses, log in to them or manage their accounts.
- Run on macOS or Windows in version 1.
- Keep memory between sessions. A user who wants memory adds an MCP server to a profile.
- Schedule dependent contracts in version 1.
- Merge, push or open pull requests: an approved `implement` run, or one that skips the review, ends with a commit on the branch the caller created; any other ends without one.
- Upload ledgers, traces or evidence by itself: publishing evidence takes an explicit action. The harness does send code to the backend of the chosen profile.
- Replace ai-jail or copy its code: it is an external program.
