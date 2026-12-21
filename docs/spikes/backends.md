# Spike: harnesses on OpenCode Go and the DeepSeek API

Issue #5, run on 2026-12-21 with the setup of [acpx-ai-jail.md](acpx-ai-jail.md), on the same versions. Model: `deepseek-v4.1-flash`. Command: `node spikes/acpx-cli/run.mjs <harness> <case> --backend go --model deepseek-v4.1-flash`; for OpenCode, without `--backend` and with `--model opencode-go/deepseek-v4.1-flash --hosts opencode.ai`. Samples in `spikes/acpx-cli/samples/`: `opencode-*` (recorded in #4 with `--effort low` and `models.dev` also open), `*-go-*` and `deepseek-harness-*`.

**Answer: OpenCode, Codex, Claude Code and DeepSeek Harness all run on OpenCode Go**, inside ai-jail, with only `opencode.ai` open. One Go API key serves all four. The DeepSeek API was not tried: there is no key for it yet.

## Harness and backend

| Harness | Own subscription | OpenCode Go | DeepSeek API |
| --- | --- | --- | --- |
| OpenCode | not applicable, Go is its subscription | works, with its own login | not tried |
| Codex | works (ChatGPT) | works | not tried |
| Claude Code | works (Claude) | works | not tried |
| Antigravity | works (Google) | no custom endpoint found in its login methods, not tried | not tried |
| DeepSeek Harness | not tried | works, over Chat Completions and Anthropic Messages | not tried |

On Go, each of Codex, Claude Code and DeepSeek Harness read files, called an MCP server and wrote a file. The samples hold only the read tasks, and the write for DeepSeek Harness.

The workspace needs the `Global` region enabled in its privacy settings for `deepseek-v4.1-flash`, according to the Go documentation; here it already was.

## Configuration

The key reaches the jail as an environment variable, with `--env NAME` and never as an argument. The base URL is `https://opencode.ai/inference/go` plus a path per API.

**OpenCode** needs only a model id that starts with `opencode-go/`, and either its own login (see [acpx-ai-jail.md](acpx-ai-jail.md#flags)) or the Go key in `OPENCODE_API_KEY`. With the variable and no login file it answered (`node run.mjs opencode noauth --model opencode-go/deepseek-v4.1-flash --hosts opencode.ai --env OPENCODE_API_KEY`, with the key in the environment); without both, the model is not offered. Once, in #8, it did not offer the Go models although the login was there, and the same command worked afterwards.

**Codex**, in `~/.codex/config.toml`. No `auth.json` is needed.

```toml
model = "deepseek-v4.1-flash"
model_provider = "opencode-go"

[model_providers.opencode-go]
name = "OpenCode Go"
base_url = "https://opencode.ai/inference/go/openai/v1"
env_key = "OPENCODE_API_KEY"
wire_api = "responses"
```

**Claude Code**, in the environment, with no login file: `ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic`, the key in `ANTHROPIC_AUTH_TOKEN`, and the model in `ANTHROPIC_MODEL` and in `ANTHROPIC_DEFAULT_OPUS_MODEL`, `…_SONNET_MODEL` and `…_HAIKU_MODEL`. The documentation asks for the last three, because background calls use them; running without them was not tried.

**DeepSeek Harness**, in `~/.dsh/profiles/acp/cordis.patch.yml`:

```yaml
- id: llm-pi-ai
  config:
    providers:
      opencode-go:
        apiKeyEnv: OPENCODE_API_KEY
        api: openai-completions
        baseURL: https://opencode.ai/inference/go/openai/v1
        headers:
          x-opencode-session: ses_<one id per run>
        models:
          - id: deepseek-v4.1-flash
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              high: high
              max: max
```

`acpx --model '["opencode-go","deepseek-v4.1-flash"]'` selects it. With `api: anthropic-messages`, `baseURL: https://opencode.ai/inference/go/anthropic` and no `compat`, it works too. That variant and the runs without the session header used edited copies of the runner, which are not committed.

### Keeping the key out of the jail

ai-jail 3.10.1 has `--secret KEY=host`: the jail sees a placeholder, and the proxy puts the real value into requests to that host. Tried with `curl` in the jail:

```sh
ai-jail --clean --no-save-config --exec --no-network --allow-host opencode.ai \
  --env OPENCODE_API_KEY --secret OPENCODE_API_KEY=opencode.ai -- \
  sh -c 'curl -w "%{http_code}" -H "Authorization: Bearer $OPENCODE_API_KEY" https://opencode.ai/inference/go/v1/usage'
```

Go answered 401, and 200 to the same request with the real key outside the jail. Over HTTPS the proxy sees only a tunnel, so the placeholder goes through unchanged.

## Behaviour on Go

- **Session header.** Go's documentation lists DeepSeek Harness as a client with incomplete session support. Runs were accepted with and without `x-opencode-session`, and both reused the cache: 5,888 of about 6,200 input tokens from the second model call on. Keep the header, because the documentation requires it.
- **Codex** warns in the answer text: "Model metadata for `deepseek-v4.1-flash` not found. Defaulting to fallback metadata". The executor must not take this for the agent's answer. It also tries `chatgpt.com` and `github.com`; refusing them did no harm.
- **Claude Code** adds a warning to the answer that auto mode charges for classifier requests on this endpoint. It reports a price in USD from its own table, which is wrong here: 0.063 for a one-word answer that costs about 0.0018 at Go's list price (11,385 input, 512 cache read and 77 output tokens). Its `model_usage` lists more tokens than the total of the turn, so there is a hidden call, as on its own subscription; with it the cost is about 0.0019. The executor must add up `model_usage`.
- **Free models** are not part of Go: a request for one gives HTTP 400, "isn't included in OpenCode Go". The documentation says 403 for other harnesses.

### Time to first token

One-word prompt, no effort set, so each harness used its own default (`medium` on Codex, `off` on DeepSeek Harness), three runs each, one after the other, in ms from the start of ai-jail. The DeepSeek API is missing.

| Harness on Go | First chunk | Whole run |
| --- | --- | --- |
| OpenCode | 4100, 5063, 4237 | 4215, 5212, 4364 |
| Codex | 1616, 1694, 1560 | 4259, 3910, 3923 |
| Claude Code | 2342, 2455, 2726 | 2443, 2562, 2807 |
| DeepSeek Harness | 3014, 2462, 2937 | 3127, 2592, 3085 |

Codex's first chunk is its own warning, not model output. Direct requests without a harness took about 1 s in total.

## Usage and limits

**Per response.** Go adds its own block to the usage of every response, on both APIs:

```json
{"prompt_tokens":38,"completion_tokens":9,"total_tokens":47,
 "prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":7},
 "cost":0,"opencode":{"billing_source":"go","list_cost":0.0000111,"allowance":0.00000666,
 "tokens":{"input":38,"output":9,"reasoning":7,"cache_read":0,"cache_write_5m":0,"cache_write_1h":0}}}
```

`allowance` was 60 % of `list_cost` in both requests. The documentation says that a request counts by the monthly limit of its model. This model's limit on Go is 100 USD, which fits a factor of 60 ÷ 100; that reading is ours. The factor differs per model, and may differ per plan. This is the only exact figure for what a run takes from the subscription, and **no harness passes it on**. Without a proxy, the executor can only estimate it from tokens and prices.

Through ACP, Codex and Claude Code report the same token fields as on their own subscription. DeepSeek Harness reports only the size of the context; its session log has input, output and cache read per model call.

**Per account.** `GET https://opencode.ai/inference/go/v1/usage` with the same key (real shape, example values):

```json
{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"2026-12-22T00:00:00.000Z"},
 "weekly":{"status":"ok","percent":20,"resetsAt":"2026-12-28T00:00:00.000Z"},
 "monthly":{"status":"ok","percent":50,"resetsAt":"2027-01-15T00:00:00.000Z"}}}
```

- Whole percent only, per window of 5 hours, week and month. Fourteen small runs in a row did not move any of them, so the difference around one run says nothing. It is good for a check before a run.
- At a limit, `status` is `rate-limited` according to the documentation; not seen here. Requests are then refused, **unless the workspace has "Use balance" on: then they are billed**. It is on by default for Go Teams.
- Responses carry no rate-limit headers. `x-opencode-log-id` and `server-timing` (gateway, upstream and total ms) are present.
- An invalid key gives `{"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}`.

## Price sources, for #23

- `GET https://opencode.ai/inference/go/openai/v1/models` (the documentation lists `/inference/go/v1/models`) returns, per model, prices, limits, efforts, the monthly allowance per plan and the dated upstream model. For `deepseek-v4.1-flash` on 2026-12-21: 0.15 USD per million input tokens, 0.003 for cache reads, 0.60 for output, **doubled on weekdays from 01:00 to 04:00 and from 06:00 to 10:00 UTC**. A price table needs the time of the run.
- The two direct requests match these prices exactly.
- <https://opencode.ai/docs/go/> and <https://opencode.ai/console/go#pricing>, for people.

## Still open

Tracked in #65:

- The DeepSeek API: works or not, its usage fields, and its time to first token. It needs a `DEEPSEEK_API_KEY`.
- A reached limit on Go.
