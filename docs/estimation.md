# Estimated tokens

When a harness does not report the tokens of a turn, `estimateUsage` counts the text that estafeta can see. It works offline and sends nothing out. How the estimators were chosen and how exact they are is in [the spike](spikes/token-estimation.md).

## What is counted

| Count | Text |
| --- | --- |
| Input | the prompt and what the tools returned, once |
| Output | the answer, what the model wrote to call its tools, and the reasoning |
| Reasoning | the thought chunks, only from a harness and model that were seen to send them; today that is DeepSeek V4.1 Flash on OpenCode |
| Cache | never estimated |

- A count that the harness reported stays, and only the others are filled in. The trace has the source next to each one.
- The estimated input is always a **lower bound**: the system prompt, the tool definitions and the repeated conversation are hidden. For a run with tools this is most of the input.
- When the model calls of a turn reported a count, it is used. If only some did, the estimate is at least their sum. Such a count shows only the source `estimated`, also when its number is the reported sum; each call in the trace keeps its own source.
- The estimated output is a lower bound when the reasoning is neither reported nor visible. That includes a turn that sent no thought: nobody knows whether there was none.
- A cost from a lower bound is one too. A cost from any other estimate has no mark, so look at the sources of the tokens ([pricing.md](pricing.md)).
- The time of the estimate is not in the turn: `estimateUsage` stops the clock of its span, and the session leaves that time out too. An estimate of a model call stops only the clock of that call, because its turn can go on; stop the turn first when it is over. A long text is counted in pieces, and timers and events run between them.
- At most 400,000 characters of each count are read, because the text comes from the jail. A longer text gives a lower bound.

"Lower bound" describes what is hidden. The count of the visible text has an error in both directions, up to the percentages of the spike.

## Estimators

`pricing/estimators.toml` maps the start of a model id to a tokenizer and a factor. A model that is not in it gets one token for every three characters. The name in the trace has the tokenizer, its version and the factor, such as `deepseek (v4.1-flash-1214) × 1.45`.

| Tokenizer | From |
| --- | --- |
| `o200k_base` | the package `gpt-tokenizer` |
| `deepseek` | `tokenizers/deepseek-v4.1-flash-1214/`, a copy of the file that DeepSeek publishes under the MIT license, read with `@huggingface/tokenizers` |
| `characters` | the number of characters |

A tokenizer is loaded when it is first needed.

To add a model, collect samples as in [spikes/tokenizer](../spikes/tokenizer/README.md), compare the errors and change the map. To move to another file of DeepSeek, change the commit and the hash in `scripts/dev/tokenizer.sh` and run it. A test checks the version of the package and the hash of the file, so that the name in the trace stays true.
