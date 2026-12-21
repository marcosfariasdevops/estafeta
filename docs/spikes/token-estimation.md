# Spike: token estimators against reported usage

Issue #21, run on 2026-12-21. Scripts, prompts and samples: [spikes/tokenizer](../../spikes/tokenizer/README.md).

## Choice per model family

| Family | Estimator | Input error, mean and worst | Output error, mean and worst |
| --- | --- | --- | --- |
| OpenAI (`gpt-5.6-luna`) | `gpt-tokenizer` 4.1.2, `o200k_base` | 0.4 %, 0.8 % | 1.5 %, 2.2 % |
| DeepSeek (`deepseek-v4.1-flash`) | the model's `tokenizer.json` with `@huggingface/tokenizers` 0.2.0 | 2.0 %, 4.5 % | 0.4 %, 0.6 % |
| Claude (`haiku` 5.5, `sonnet`) | DeepSeek's tokenizer × 1.45 | 5.4 %, 13.0 % | `sonnet` 3.0 %, 5.1 %; `haiku` 21 %, 39 % |
| Gemini (`gemini-4-hydrogen`) | `o200k_base` × 1.1 | 7.9 %, 15.5 % | 6.1 %, 9.7 % |
| Any other | characters / 3 | 16 to 33 %, up to 59 % | 16 to 35 %, up to 83 % |

Five input texts (English prose, code, JSON, Portuguese prose, a diff) and five answers per model. For Claude and Gemini, the factor used on a text came from the other four, so the error is not measured on the text that set it; the table's factor is rounded from all of them. The last row shows the range that a character count, with its own factor per model, reached on the five models.

**The estimate covers only the text estafeta can see.** That is enough for output. For input it is a small part; see below.

## How it was measured

- **Input:** the reported input (with cache) of a prompt with a known text, minus the same prompt without the text. This removes what the harness adds. The baseline itself moved by up to 50 tokens between two runs on OpenCode, 8 on Codex and 5 on Antigravity, which is most of DeepSeek's input error.
- **Output:** the reported output without reasoning, against the answer text. OpenCode reports reasoning apart; Codex and Antigravity include it in the output and give its count; Claude Code gives no count.
- `haiku` and `sonnet` reported the same input for every text, within one token, so they share a tokenizer. The current `o200k_base` counts are 24 to 42 % too low for them.
- `haiku` reported 1,944 output tokens for a code answer of 2,586 characters, far from every other ratio. It is probably reasoning that Claude Code does not report. An estimate from the visible answer would miss it.

## What estafeta cannot see

Each model call carries the harness's system prompt and tool definitions, and the whole conversation again. Reported input for a prompt of one line:

| Harness | Hidden input per call |
| --- | --- |
| OpenCode | about 4,900 |
| DeepSeek Harness | about 6,100 (context size of a one-word run in #4) |
| Codex | about 10,800 |
| Antigravity | about 12,300 |
| Claude Code | about 19,400 with `haiku`, 18,600 with `sonnet` |

A short task with tools makes two to four calls, so its input is mostly this overhead times the number of calls. The number of calls is not always known (#4, #6). Therefore:

- Estimate output, and mark it `estimated` with the estimator and its version.
- Do not present an input estimate as the input of the run. Report the visible prompt as a lower bound, or leave input `unknown`.

## When an estimate is needed

All five harnesses report usage at the end of a normal turn; DeepSeek Harness does it in its session log. Estimates remain for a run that times out or is cancelled, where only Antigravity and Claude Code still report tokens.

## Cost of each estimator

| Estimator | License | Data | Load | Memory | Time for 7 kB |
| --- | --- | --- | --- | --- | --- |
| `gpt-tokenizer` 4.1.2 | MIT | 30 MB installed, all encodings | 0.1 s | 68 MB | 0.3 ms |
| `js-tiktoken` 1.0.21 | MIT | 22 MB installed, all encodings | 0.4 s | 165 MB | 2.6 ms |
| `@huggingface/tokenizers` 0.2.0 with DeepSeek's `tokenizer.json` | Apache-2.0; the file is MIT | 0.6 MB, and 6.4 MB for the file | 0.2 s | 84 MB | 2.9 ms |

One run on Node 26.15.0, measured in the order of the table, so memory is only a rough figure. `gpt-tokenizer` and `js-tiktoken` gave the same counts; the first is faster. `@huggingface/transformers` was not tried: it is 10 MB and only wraps what the smaller package does.

The files of DeepSeek V4 Flash and V4.1 Flash 1214 differ, but gave the same counts on all ten texts. Pin the file by commit and SHA-256.

## Not chosen

- The count-tokens APIs of Anthropic and Google need a key and send the text out. They can be an opt-in later.
- A public tokenizer for current Claude and Gemini models was not found.

## Limits of this result

- Five texts per side is little. The error on JSON and on Portuguese is the largest for the scaled estimators.
- One model per family, two for Claude. A new model needs the same check: `estimate.mjs` runs again on new samples.
