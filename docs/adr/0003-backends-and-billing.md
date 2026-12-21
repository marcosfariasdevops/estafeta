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
| `overflow` | `refuse`, `metered` or `unknown`: what the plan does after its limit |
| `plan`, `pricing` | for `flat`: the plan; the entry in the price table (ADR 0004) |

- A profile without a backend uses the harness's own login. That login is a built-in backend with a provider and a billing too.
- The harness picks the first protocol it can speak. A profile whose harness speaks none of them, or cannot use another endpoint, is invalid. Antigravity runs only on its own login.
- The host of `base_url` is the only model host opened in the jail.

### Pointing a harness at a backend

estafeta generates the configuration for each run, in the private `$HOME` or in the environment, and never edits the user's files.

| Harness | Protocol | How |
| --- | --- | --- |
| OpenCode | its own provider | the login, and a model id with the prefix `opencode-go/` |
| Codex | `openai-responses` | `model_providers` in `config.toml`, with `env_key` |
| Claude Code | `anthropic-messages` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and the four model variables |
| DeepSeek Harness | `openai-chat`, or `anthropic-messages` | a provider in `cordis.patch.yml`, with `apiKeyEnv` |
| Antigravity | none | own login only |

The model and the effort go through ACP session options, as they do without a backend.

**Session header.** OpenCode Go asks for `x-opencode-session`. The Go backend sets it from the run id. Go accepted runs without it, so its absence is not an error to detect.

### Billing

- `metered` needs an explicit opt-in from the caller for each run. A profile, a contract, a fallback or a review cannot give it. Without it, the run is refused before the harness starts.
- A `flat` backend can turn into a metered one when its limit is reached: OpenCode Go does so when "Use balance" is on. No API tells estafeta whether it is. A `flat` backend with `overflow = "metered"` therefore needs the same opt-in, and one with `overflow = "unknown"` runs with a warning in the result.
- Where a usage endpoint exists, the executor reads it before the run and does not start on a `flat` backend whose limit is reached. The endpoint of Go gives whole percents, so it is a check and not a measure of one run.
- The price that a harness reports is stored but never used as the cost. On Go, Claude Code reported more than 30 times the list price.

### Keys and logins

**Keys** live in environment variables of the host. estafeta passes them to the jail by name (`--env NAME`), only the one of the chosen backend. They are redacted from every trace, log and result. An agent can therefore read the key of its backend. ai-jail's `--secret`, which should keep the value outside the jail, does not help: over HTTPS the placeholder itself reached Go, which answered 401.

**A harness's own login** is copied into the per-run state directory, with mode 0700, and deleted with it. Only the login file is copied: never settings, history, skills or other accounts.

**The copy has no refresh token.** estafeta replaces it with a fixed placeholder. Codex, Claude Code and Antigravity ran normally with one; an empty value stopped Antigravity, and a missing one stopped Codex and Antigravity. This settles what #4 left open:

- *Renewal:* a run cannot renew the login, so it cannot invalidate the host's. Before the start, the executor reads the expiry of the access token and refuses the run if it ends before the time limit of the run. The error tells the user to start the harness once on the host, which renews it.
- *Write-back:* **nothing is written back to the host.** A login file that comes out of the jail is untrusted: it could be another account.
- *Two runs at once:* both only read the same access token. #4 ran two at once on every harness.
- *Theft:* an agent can read its own login. It now gets a token that expires within hours, not one that lasts.

A login that is only a key, as that of OpenCode, has no such protection. A login format that estafeta does not know is refused, not copied as it is.

### Provider names

The privacy rules (#48) match on `provider`: who receives the code, not who made the model.

| Provider | Used by |
| --- | --- |
| `openai` | Codex with its own login |
| `anthropic` | Claude Code with its own login |
| `google` | Antigravity with its own login |
| `opencode` | OpenCode's own login, OpenCode Go from any harness |
| `deepseek` | the DeepSeek API |
| `unknown` | a backend of the user without a name |

A user can name other providers. `opencode` is a gateway: it passes the code to whoever hosts the model, and estafeta cannot see who that is. A rule that must exclude those hosts has to deny `opencode`. A harness on another backend can still contact its maker: Codex tried `chatgpt.com` and `github.com` on Go. The closed hosts of the jail stop that.

## Consequences

- One Go key serves four harnesses, so a comparison between harnesses can hold the model and the account fixed.
- Runs longer than the life of an access token are not possible with a harness's own login. The lifetimes seen are hours.
- estafeta must know the login format of each harness and must be tested again when one changes.
- The DeepSeek API is described but not tested (#65). Its billing is `metered`.

## Alternatives considered

- **Mount the host's login**, writable: one bad run could change or leak it, and a hostile one could plant settings next to it.
- **Copy the login with its refresh token and write a new one back** under a lock: needs a comparison with the host's copy, breaks when the user works at the same time, and trusts a file written in the jail.
- **Renew the login from estafeta**: means acting as the OAuth client of each vendor.
- **A proxy of estafeta that holds the keys**: also gives exact usage per request. It would keep the key out of the jail. Worth another look when keys in the jail become a real risk; a key with a spending limit is the cheaper defence.
