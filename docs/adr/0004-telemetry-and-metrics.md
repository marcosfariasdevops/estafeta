# ADR 0004: Telemetry and metrics

- Status: accepted
- Date: 2026-12-21

## Context

The same contract can run on many profiles: DeepSeek through OpenCode Go, through the DeepSeek API or inside DeepSeek Harness. To compare them, every run must say how many tokens it used and where each number came from, how long each part took, what it cost and how good the result was. The model is fixed now, before the runtime spikes, so the spikes collect what it needs.

What acpx 0.27.1 gives (read from its published types, to be confirmed per adapter in the spikes):

- `usage_update` events and `getStatus()` may carry input, output, cache read, cache write, thought and total tokens, and a cumulative session cost. Every field is optional; its types say a missing field means unknown, not zero.
- Usage is per turn or per session. No event marks where one model call ends and the next begins.
- Tool calls have an id, a kind and a status. `promptStarted` resolves when the transport accepts the prompt.

## Decision

### Spans

A run is a tree of spans.

| Span | Parent | Covers | OpenTelemetry operation |
| --- | --- | --- | --- |
| `run` | none | One contract execution, from accepted to final status | `invoke_agent` |
| `jail_start` | `run` or `round` | Starting ai-jail until the entry process inside it answers | none |
| `adapter_start` | `run` or `round` | Starting the ACP adapter until `initialize` returns | none |
| `session_open` | `run` or `round` | Opening the ACP session, including model and effort options. A session that estafeta refused to open is one too, without duration and with the reason as its error code (#100) | none |
| `round` | `run` | One pass of the contract loop: an attempt, a fix or a review | none |
| `turn` | `round` | One ACP prompt turn; it may hold several model calls | `invoke_agent` |
| `model_call` | `turn` | One model request; only when the adapter exposes its boundaries | `chat` |
| `tool_call` | `turn` | One tool call, from its first update to its final status | `execute_tool` |
| `permission_request` | `turn` | One permission request, from arrival to answer | none |

The three start spans belong to the round when that round opens its own session, as a review does. Checks, the diff guard and commits get their own spans with the implement contract (milestone 5), as children of `round` or `run`.

Each span has a trace id (the run), its own id, its parent's id, a name, a start and an end, a status (`ok`, `error`, `cancelled`) and attributes. Start and end are monotonic nanoseconds from the start of the run; the trace header holds the wall-clock start. The span status says how that part ended; the run status in the summary (such as `succeeded` or `interrupted`) says how the work ended. On Linux the monotonic clock is shared by the host and the jail, so spans from both sides can be compared.

The recorder stamps a span when the host starts and ends it. A start or an end that comes from the driver in the jail, or from the log of a harness, can replace that time (#96). It is untrusted, so it is moved between the start of the parent and now. A time from one clock is converted to the other by its age. Work of estafeta after a turn has stopped, such as an estimate, is not in the time of that turn or its session: the turn keeps those seconds in `estafeta.time.after_stop`, and the session leaves them out, except where the next turn had started already.

A `model_call` span is never inferred from the text stream. Claude Code reports a total per model for a whole turn, and no single requests. Such a total is a `model_call` with `estafeta.usage.several_requests`: its times say nothing, so the model time and the output rate of that turn are `unknown`.

### Attribute names

Use the OpenTelemetry GenAI name where one exists, and `estafeta.*` otherwise. The names come from [semantic-conventions-genai](https://github.com/open-telemetry/semantic-conventions-genai) at commit `2094b1f` (2026-12-21). They have development status and may change, so the trace carries its own `schema_version` and a rename there is a schema change here.

OTLP export is out of scope. It stays possible because the span fields and the names map one to one.

A `turn` names its session in `estafeta.session`, and a span with an estimated count names the estimator in `estafeta.usage.estimator`. The answer to a `permission_request` is in `estafeta.permission.outcome`. A `tool_call` and a `permission_request` have the kind of the tool in `estafeta.tool.kind`.

### Usage sources

Every token count has a source:

| Source | Meaning |
| --- | --- |
| `reported` | The adapter sent it |
| `backend` | A usage endpoint of the provider returned it |
| `estimated` | A tokenizer or heuristic computed it; the estimator's name and version are recorded |
| `unknown` | Nobody knows it; there is no number, and it is never written as 0 |

Rules:

- A number without a source is rejected.
- The source is stored next to the number, for example `gen_ai.usage.input_tokens` and `estafeta.usage.input_tokens.source`.
- An estimated input count is a **lower bound**, because the harness adds a system prompt, tool definitions and repeated context that estafeta cannot see. An estimated output count is a lower bound too when the harness does not stream the reasoning. Anything derived from a lower bound carries the same mark.
- The counts of a turn or a model call that did not end as `ok` are lower bounds, because a harness that stops early can miss tokens or send zeros.
- When sources overlap, `reported` wins over `backend`, and `backend` over `estimated`. A `backend` number is used only when it can be tied to this run; an account total that other sessions also change cannot.
- Input includes cache reads and cache writes, and output includes reasoning, as in the OpenTelemetry definitions. Adapters differ, so each adapter's fields are normalized before they are recorded. The spikes record what each adapter means by its fields.
- A cumulative session count, of tokens or of cost, is turned into a turn count by subtracting the previous value. The previous value of the first turn in a new session is 0. If an earlier turn is unknown or a lower bound, the next one is unknown.
- A total is known only when all its parts are. It lists the sources of its parts, and one lower bound makes the total a lower bound.

### Metrics

"Span" is where the metric is measured. Token, cost, time, tool and reliability metrics are also totalled per run. Any metric may be `unknown`.

**Tokens** (source: one of the usage sources above)

| Metric | Unit | Span | Name |
| --- | --- | --- | --- |
| Input | token | `turn`, `model_call` | `gen_ai.usage.input_tokens` |
| Output | token | `turn`, `model_call` | `gen_ai.usage.output_tokens` |
| Cache read | token | `turn`, `model_call` | `gen_ai.usage.cache_read.input_tokens` |
| Cache write | token | `turn`, `model_call` | `gen_ai.usage.cache_write.input_tokens` |
| Reasoning | token | `turn`, `model_call` | `gen_ai.usage.reasoning.output_tokens` |

When both levels have numbers, a total uses the turns only, so nothing counts twice. The exception is one count of one turn: when all its model calls have a stronger source for that count than the turn, or only they have it, their sum replaces the count of the turn.

**Cost**

| Metric | Unit | Source | Span | Name |
| --- | --- | --- | --- | --- |
| Metered cost | currency of the price table | tokens × price table; 0 for `free` and `flat`, and `unknown` when a `flat` plan may have overflowed (ADR 0003) | `turn` | `estafeta.cost.metered` |
| Metered-equivalent cost | currency of the price table | tokens × metered price of the same model | `turn` | `estafeta.cost.metered_equivalent` |
| Quota fraction, per quota window | ratio | `flat` only: metered-equivalent cost ÷ plan limit, when the plan states its limit in money | `run` | `estafeta.cost.quota_fraction` |
| Cost reported by the agent | currency it reports | adapter | `turn` | `estafeta.cost.reported` |

The usage endpoint of a flat plan returns an account total, so the difference between the readings before and after a run is a check and not a measure of that run (ADR 0003). The quota fraction is `unknown` when the plan does not state its limit in money, or when a turn on a `flat` plan has no prices.

The currency is in `estafeta.cost.currency`, and that of the reported cost in `estafeta.cost.reported.currency`. The price can depend on the time of the day, so a `turn` and a `model_call` have `estafeta.time.started_at` and `estafeta.time.ended_at` from the system clock.

A turn on a `flat` plan that may overflow has `estafeta.cost.may_overflow` instead of a metered cost. The run has `estafeta.cost.plan_stayed_below_limit` when every plan was below its limit before and after it and no quota window was reset in between; the cost of those turns is then 0. The quota windows are five hours, a week and a month.

Where a detail that changes the price is missing, such as the part of the input that came from the cache, the cheapest price that is possible applies and the cost is a lower bound. The one exception is a public holiday without peak hours, which the table does not know. [pricing.md](../pricing.md) lists the cases. A cost from estimated tokens is as uncertain as they are: its reader has to look at the sources of the tokens.

A turn can use more than one model, as Claude Code does with a small one on the side. Its cost is then the sum of its model calls, each at the price of its own model. When the turn and its calls name different models and one of the calls was recorded without its price, the cost of the turn is `unknown`. A call without a name has the model that the turn names, and one that ended without a name and without tokens is not another model. When the calls have their own prices, such a call still makes the cost `unknown`, because nobody knows what it used. When the turn has a stronger count with more tokens than its priced calls, the cost is a lower bound. A `model_call` that stands for several requests has the price of small requests, with the mark of a lower bound when the total is above the size where a request costs more.

The agent's own cost is kept for comparison and never replaces the computed one. A missing price makes the cost `unknown`. `free` runs keep their token counts.

**Time** (source: estafeta's monotonic clock, unless noted)

| Metric | Unit | Span | Name |
| --- | --- | --- | --- |
| Wall time | s | every span | span duration |
| Session duration | s | `run` | `estafeta.time.session`: from the start of `session_open` to the end of the last turn of that session, without the pauses after its turns, added over the sessions |
| Pause after a turn | s | `turn` | `estafeta.time.after_stop`: from the stop of the turn to its `end`; only when it was stopped before |
| Jail start | s | `jail_start` | span duration |
| Adapter start | s | `adapter_start` | span duration |
| Session open | s | `session_open` | span duration |
| Time to first token | s | `turn` | `estafeta.time.to_first_token`: from the accepted prompt to the first output or thought chunk that estafeta receives |
| Model time | s | `turn` | `estafeta.time.model`: union of the `model_call` spans |
| Tool time | s | `turn` | `estafeta.time.tool`: union of the `tool_call` spans |
| Permission wait | s | `turn` | `estafeta.time.permission_wait`: union of the `permission_request` spans |
| Output rate | token/s | `turn` | `estafeta.output_tokens_per_second`: output tokens ÷ model time |

A union counts overlapping spans once. Session duration is always measured. When the adapter does not expose model-call boundaries, model time and the output rate are `unknown`: they are never replaced by session duration, or by turn time minus tool time.

**Tools** (source: ACP updates)

| Metric | Unit | Span | Name |
| --- | --- | --- | --- |
| Calls per tool kind | count | `tool_call` | number of `tool_call` spans |
| Duration per tool kind | s | `tool_call` | span duration |
| Failures per tool kind | count | `tool_call` | `tool_call` spans that ended as `error` |
| Denials per tool kind | count | `permission_request` | `permission_request` spans with the outcome `denied` |

**Reliability** (source: the executor)

| Metric | Unit | Span | Name |
| --- | --- | --- | --- |
| Retries | count | `run` | `estafeta.retries` |
| Rate limits | count | `turn` | `estafeta.rate_limits` |
| Fallbacks taken or refused | count | `run` | `estafeta.fallbacks`, `estafeta.fallbacks_refused` |
| Timeouts | count | `run` | `estafeta.timeouts` |
| Exit code of the jailed process | integer, one per jail | `jail_exit` event | `estafeta.exit_code` |

**Outcome** (source: the executor)

| Metric | Unit | Span | Name |
| --- | --- | --- | --- |
| Status of the run | enum | `run` | `estafeta.run.status` |
| Review outcome; `skipped` when the contract asks for no review, `not_run` when the run ended before it | enum | `run` | `estafeta.run.review_outcome` |
| Observations that the agent sent | count | `run` | `estafeta.run.observations` |

**Quality** (source: estafeta's validation of the result)

The schema of the trace gets these names with the contract kind that writes them.

| Contract | Metric | Unit | Span | Name |
| --- | --- | --- | --- | --- |
| `locate` | Valid locations: the path is a target and the quote matches the lines | count | `run` | `estafeta.locate.valid` |
| `locate` | Invented locations: the path is not a target, or the quote does not match | count | `run` | `estafeta.locate.invented` |
| `locate` | Duplicated locations | count | `run` | `estafeta.locate.duplicated` |
| `implement` | Rounds until the check passes; `unknown` if it never does | count | `run` | `estafeta.implement.rounds_to_green` |
| `implement` | Scope violations found by the diff guard | count | `round` | `estafeta.implement.scope_violations` |
| `implement` | Files changed, lines added and lines removed | count | `run` | `estafeta.implement.files_changed`, `.lines_added`, `.lines_removed` |

Quality against known answers belongs to the bench (milestone 7).

### Context

The header of the trace and the summary hold what is needed to group runs:

- contract id, kind, category and language; variant and trial id, when present;
- profile, harness (`gen_ai.agent.name`), backend, provider (`gen_ai.provider.name`) and billing;
- requested model (`gen_ai.request.model`), the model that answered when the adapter says it (`gen_ai.response.model`), and effort (`gen_ai.request.reasoning.level`);
- versions of estafeta, acpx, adapter, harness, ai-jail, price table and tokenizer;
- skills: name, SHA-256, `available` or `active`, and delivery mode.

The summary also holds the outcome: the run status and the review outcome, with the enums of #11, and the counts of permission denials, observations and fallbacks taken or refused.

A fallback or a review may use another profile, so a `round` repeats the fields that differ from the run.

### Storage

- One trace per run in `$XDG_STATE_HOME/estafeta/traces/<run-id>.jsonl`. The first line is the header with `schema_version`. Each span is one line, written and flushed when it ends, so `run` comes last. The exit code is known only after `jail_start` has ended, so it goes in a `jail_exit` event line that names that span. A trace without its `run` span belongs to a run that was interrupted, and the lines before that stay readable.
- One summary per run in the ledger (#14), with its own `schema_version` and a link to the trace. The ledger survives when the trace is deleted.
- Everything stays local. Data leaves the machine only when a person publishes evidence (milestone 10).

### Privacy and trust

- Traces hold no keys, prompts, model text, tool arguments or tool output. An opt-in keeps the brief.
- A secret in a value is replaced by the word `redacted`, and secrets that overlap by one word together. A name in the context that becomes too long is only that word.
- Tool calls are recorded by ACP kind, not by title, because a title can hold paths, commands or model text. Errors are recorded as a code, not as a message.
- Numbers from an adapter come from inside the jail and are untrusted: they are checked against the schema, and a negative or malformed count becomes `unknown`.

### Price table

Prices live in a versioned file in this repository. Each backend has a fixed source, a script updates the file and a person reviews the diff. Each summary records the version of the table it used, so a cost can be computed again. Each priced turn has it too, for a run that crashed. Turns and model calls have the wall-clock time of their start and end for this. The format is in [pricing.md](../pricing.md).

## What the spikes must record

#4, #5, #6 and #21 save, per harness, adapter and backend:

- the raw usage fields, whether they are per turn or cumulative, and whether input includes cache and output includes reasoning;
- whether model-call boundaries are visible, and how;
- jail start, adapter start, session open, time to first token and session duration;
- tool kinds and statuses, whether the start and the end of each tool call are visible, whether the permission wait can be measured, and how a rate limit or a refusal looks;
- all versions.

## Consequences

- Many runs will show `unknown` model time and output rate. That is the honest answer until an adapter exposes model calls.
- Comparisons between profiles must show the source of the tokens: `reported` against `estimated` is not a fair comparison.
- Normalizing usage needs a small table per adapter, tested with samples from the spikes, which can break when an adapter is updated.

## Alternatives considered

- **OpenTelemetry SDK and OTLP from the start**: adds dependencies and a collector to a local CLI. The names keep the door open.
- **Totals per run only**: cannot explain why one profile is slower than another.
- **Estimating model time from gaps in the stream**: mixes model, network and harness time and looks more exact than it is.
- **Trusting the cost the agent reports**: adapters may omit it, and it uses prices estafeta cannot trace.
- **SQLite**: a dependency or a Node-version constraint for data that is appended once and read rarely.
