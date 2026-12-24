# Prices and cost

estafeta computes the cost of a run from its tokens and from a price table in this repository. The rules are in [ADR 0003](adr/0003-backends-and-billing.md) and [ADR 0004](adr/0004-telemetry-and-metrics.md).

## Files

| File | What it is |
| --- | --- |
| `pricing/sources.toml` | where the prices of each entry come from, and which parser reads them |
| `pricing/prices.toml` | the table, written by the script: prices per million tokens, peak hours, prices for large requests, plans and limits |
| `schemas/prices.schema.json` | the format of the table |

The name of an entry is the value of `pricing` in a backend. A harness's own login has a default: `openai` for Codex, `anthropic` for Claude Code, `google` for Antigravity, and `opencode-go` for OpenCode with a model that starts with `opencode-go/`. The model id must be the one in the table. An alias such as `sonnet` has no price.

## Update

```sh
sh scripts/dev/prices.sh
```

The script fetches every source, writes the table again and prints the diff. It needs no key. When a source fails or has a shape that its parser does not know, the script fails and writes nothing. Review the diff and open a pull request.

`version` is made from the prices, so it changes only when they do. `checked_at` is the day of the last update. The trace and the summary record the version in `estafeta.version.prices`, so a cost can be computed again from the table in the history of git.

`scripts/check/prices.ts` runs in the gate. It warns when an entry is older than 30 days, and fails when a profile in `examples/profiles.toml` has no price.

To add a source, add it to `pricing/sources.toml`. The `models.dev` parser reads the providers of [models.dev](https://models.dev), except those with a price that the table cannot hold, such as one for reasoning. Anything else needs its own parser in `scripts/dev/prices.ts` and a saved page in `tests/pricing/fixtures/`.

## Cost

| Billing | Metered cost | Quota fraction |
| --- | --- | --- |
| `free` | 0 | none |
| `metered` | tokens × prices | none |
| `flat`, `overflow = "refuse"` | 0 | metered-equivalent cost ÷ limit of the plan |
| `flat`, any other `overflow` | 0 only when the plan was below its limit before and after the run and no quota window was reset in between, else unknown | the same |

Every kind also has a metered-equivalent cost: what the tokens cost at the prices of the entry. The quota fraction needs `plan` in the backend, with a name that the table has. It is unknown when a run used more than one plan.

A cost is unknown when the model has no price, when the input or the output is unknown, or when the turn and its calls name different models and a call has no price of its own. In these cases it is a **lower bound** at the cheapest price that is possible:

- the input or the output is a lower bound, or nobody knows how much of the input came from the cache;
- the turn wrote to the cache, or may have: the table has only the lowest price, and a write that lasts longer costs more;
- the turn was cancelled or failed;
- the turn crosses the start or the end of the peak hours;
- the input of the whole turn is above the size where a request costs more, and the harness does not show each request;
- a harness reports only a total per model for several requests, and that total is above this size;
- the calls have their own prices, and the turn has a stronger count with more tokens than they have.

## Known limits

- When the model calls have their own prices, the cost of the turn is their sum. A call that the harness does not show is missing from it, without a mark, unless the turn reports a higher total.
- DeepSeek charges no peak price on Chinese public holidays. The table does not know them, so the cost is up to twice as high on those days.
- Fees of tools, such as a web search, are not included.
- A model id that a service accepts but does not list, such as `deepseek-v4-flash` on the DeepSeek API, has no price.
