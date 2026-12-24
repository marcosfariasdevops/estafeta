# ADR 0003: Backends and billing

- Status: accepted
- Date: 2026-12-21

## Context

The same model can be reached through several accounts: a harness's own subscription, OpenCode Go, or a metered API. The harness must not decide which one pays. #5 showed that OpenCode, Codex, Claude Code and DeepSeek Harness all run on OpenCode Go inside ai-jail, each configured in its own way ([backends.md](../spikes/backends.md)). #4 left a risk open: a harness that renews its login inside a run could log the user out on the host.

## Decision

### Backend

A backend is a named entry in the user's configuration, never in the workspace or in a contract.

| Field | Meaning |
| --- | --- |
| `provider` | who receives the code, from the list below |
| `base_url` | HTTPS root of the service, without the path of a protocol |
| `protocols` | the APIs it speaks, each with its path: `openai-responses`, `openai-chat`, `anthropic-messages` |
| `key_env` | name of the variable that holds the key; never the key |
| `billing` | `free`, `flat` or `metered` |
| `headers` | extra headers; a value may use `{run_id}`, and never holds a secret |
| `overflow` | for `flat`: `refuse`, `metered` or `unknown`, what the plan does after its limit. Left out, it is `unknown` |
| `plan`, `pricing` | for `flat`: the plan; the entry in the price table (ADR 0004) |

- A profile without a backend uses the harness's own login, which is a built-in backend (see [below](#a-harnesss-own-login)). DeepSeek Harness has none and always needs a backend.
- The harness picks the first protocol it can speak. A profile whose harness speaks none of them, or cannot use another endpoint, is invalid. Antigravity runs only on its own login.
- The host of `base_url` is the only model host opened in the jail.

### Pointing a harness at a backend

estafeta generates the configuration for each run, in the private `$HOME` or in the environment, and never edits the user's files.

| Harness | Protocol | How |
| --- | --- | --- |
| OpenCode | its own provider for Go; other backends were not tried | a model id with the prefix `opencode-go/`, and `OPENCODE_API_KEY`; no login is copied |
| Codex | `openai-responses` | `model_providers` in `config.toml`, with `env_key` |
| Claude Code | `anthropic-messages` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and the four model variables |
| DeepSeek Harness | `openai-chat`, or `anthropic-messages` | a provider in `cordis.patch.yml`, with `apiKeyEnv` |
| Antigravity | none | own login only |

The model and the effort go through ACP session options, as they do without a backend.

**Headers.** OpenCode Go asks for `x-opencode-session`, with the run id as its value. The spikes set it only in the provider file of DeepSeek Harness. How to set a header in the generated configuration of Codex and Claude Code was not tried, and #13 has to add it. OpenCode is Go's own client. Go accepted runs without the header, so its absence is a warning and not an error.

### Billing

- `metered` needs an explicit opt-in from the caller for each run. A profile, a contract, a fallback or a review cannot give it. Without it, the run is refused before the harness starts.
- A `flat` backend can turn into a metered one when its limit is reached: OpenCode Go does so when "Use balance" is on, and no API tells estafeta whether it is. So only `overflow = "refuse"` runs without the opt-in; `metered` and `unknown` need it. The error tells the user to look at the setting of the account and to write the answer in the configuration, once.
- When a plan with overflow was at its limit before or after a run, a quota window was reset during it, or estafeta cannot read the limit, the metered cost of that run is `unknown`, not the 0 that ADR 0004 gives a `flat` run.
- Where a usage endpoint exists, the executor reads it before the run and does not start on a `flat` backend whose limit is reached. The endpoint of Go gives whole percents, so it is a check and not a measure of one run.
- The price that a harness reports is stored but never used as the cost. On Go, Claude Code reported more than 30 times the list price.

### A harness's own login

estafeta reads the kind of login, never its owner, before each run:

| Harness | Provider | `flat` when | `metered` when |
| --- | --- | --- | --- |
| Codex | `openai` | the login is a ChatGPT account | it is an API key |
| Claude Code | `anthropic` | the login is a Claude account on a Pro, Max or Team plan | any other kind, such as an API key or an Enterprise plan, which can charge per use |
| Antigravity | `google` | the login is a Google account | any other kind |
| OpenCode | `opencode`; `unknown` for a model id of another service | the model id starts with `opencode-go/` | any other model id |

- A kind that estafeta does not recognize counts as `metered`.
- A built-in backend has the name of its harness. The user's configuration can set `overflow`, `plan` and `pricing` under that name; `overflow` is `unknown` until then, because these accounts can also have paid extra usage.
- Only subscription logins and the Go model were tried. The kinds in the last column come from the format of the files and must be tested in #10.

### Keys and logins

**Keys** live in environment variables of the host. estafeta passes them to the jail by name (`--env NAME`), only the one of the chosen backend. They are redacted from every trace, log and result. An agent can therefore read the key of its backend, and it can send it out: the egress filter does not hold behind a shared CDN ([ai-jail-gaps.md](../spikes/ai-jail-gaps.md#the-allowed-host-is-only-a-name)). ai-jail's `--secret`, which should keep the value outside the jail, does not help over HTTPS ([backends.md](../spikes/backends.md#keeping-the-key-out-of-the-jail)). Use a key made for estafeta, with a spending limit where the provider has one.

**A harness's own login** is copied into the per-run state directory, with mode 0700, and deleted with it. Only what the login needs is copied: one file, and for Antigravity also a marker and its onboarding state. OpenCode's `auth.json` can hold several accounts, so only its `opencode` entry is taken. Never settings, history, skills or other accounts.

**The copy has no refresh token.** estafeta replaces it with a fixed placeholder. Codex, Claude Code and Antigravity ran normally with one; an empty value stopped Antigravity, and a missing one stopped Codex and Antigravity. This settles what #4 left open:

- *Renewal:* a run cannot renew the login, so it cannot invalidate the host's. Before each session, the executor reads the expiry of the access token and refuses to start if it ends before the time limit of the session plus a margin, because a harness may try to renew early. The error tells the user to start the harness once on the host, which renews it.
- *Write-back:* **nothing is written back to the host.** A login file that comes out of the jail is untrusted: it could be another account.
- *Two runs at once:* both only read the same access token. #4 ran two at once on every harness.
- *Theft:* an agent can read its own login. It now gets a token that expires, not one that can be renewed.

A login that is only a key, as that of OpenCode, has no such protection. A login format that estafeta does not know is refused, not copied as it is.

**A contract cannot reach the logins and keys of the host** (decided in #95, 2026-12-24). A caller over MCP can be tricked by something it read, and could ask for a contract that sends `~/.ssh` or a refresh token to a model provider. Validation refuses a contract with a `read`, `write` or `scratch` path that is in, or contains, the login directory of a harness, `~/.ssh`, `~/.gnupg` or a known place of other credentials, such as `~/.aws` and `~/.netrc`. The list is `loginPaths` in `src/paths.ts`.

- It follows symlinks, and the variables that move a harness's directory, such as `CODEX_HOME`.
- `deny` lifts the refusal for a path that contains such a place, because a denied path is not in the jail. It does not lift it for a path inside the place, or for one that reaches it through a link: the mask is on the denied path only. A `write` path is refused even when the directory does not exist yet: an agent could create `~/.ssh/authorized_keys`.
- A repository inside such a directory, for example one with the skills in `~/.claude`, cannot be a workspace. Work in a clone elsewhere. The same holds for a tool that keeps its worktrees there, for example below `CODEX_HOME`: an orchestrator that runs in such a worktree cannot use it as the workspace of a contract.
- The list is not complete: a secret in any other place is not recognized, nor is a listed one under a second path, such as a home directory that is also mounted elsewhere. So the MCP server (#16) also accepts only workspaces below roots that the user configured.

### Provider names

The privacy rules (#48) match on `provider`: who receives the code, not who made the model.

| Provider | Used by |
| --- | --- |
| `openai` | Codex with its own login |
| `anthropic` | Claude Code with its own login |
| `google` | Antigravity with its own login |
| `opencode` | OpenCode's own login with a model id that starts with `opencode/` or `opencode-go/`, OpenCode Go from any harness |
| `deepseek` | the DeepSeek API, from DeepSeek Harness or another one |
| `unknown` | a backend of the user without a name, OpenCode with a model id of another service |

A user can name other providers. `opencode` is a gateway: it passes the code to whoever hosts the model, and estafeta cannot see who that is. A rule that must exclude those hosts has to deny `opencode`. A harness on another backend can still contact its maker: Codex tried `chatgpt.com` and `github.com` on Go. The jail closes those hosts, within the limits of its egress filter ([ADR 0002](0002-sandbox-strategy.md)).

## Consequences

- One Go key serves OpenCode, Codex, Claude Code and DeepSeek Harness, so a comparison between harnesses can hold the model and the account fixed.
- Runs longer than what is left of an access token are not possible with a harness's own login. The tokens used in the spikes had hours left; their full life was not measured.
- estafeta must know the login format of each harness and must be tested again when one changes.
- The DeepSeek API is described but not tested (#65). Its billing is `metered`.

## Alternatives considered

- **Mount the host's login**, writable: one bad run could change or leak it, and a hostile one could plant settings next to it.
- **Copy the login with its refresh token and write a new one back** under a lock: needs a comparison with the host's copy, breaks when the user works at the same time, and trusts a file written in the jail.
- **Renew the login from estafeta**: means acting as the OAuth client of each vendor.
- **A proxy of estafeta that holds the keys**: also gives exact usage per request. It would keep the key out of the jail. Worth another look when keys in the jail become a real risk; a key with a spending limit is the cheaper defence.
