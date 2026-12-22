# Spike: token estimators against reported usage

Issue #21, run on 2026-12-21. Scripts, prompts and samples: [spikes/tokenizer](../../spikes/tokenizer/README.md).

## Choice per model family

| Family | Estimator | Input error, mean and worst | Output error, mean and worst |
| --- | --- | --- | --- |
| OpenAI (`gpt-5.6-luna`) | `gpt-tokenizer` 4.1.2, `o200k_base` | 0.4 %, 0.8 % | 1.5 %, 2.2 % |
| DeepSeek (`deepseek-v4.1-flash`) | the model's `tokenizer.json` with `@huggingface/tokenizers` 0.2.0 | 2.0 %, 4.5 % | 0.4 %, 0.6 % |
| Claude (`haiku` 5.5, `sonnet`) | DeepSeek's tokenizer × 1.45 | 5.4 %, 13.0 % | `sonnet` 3.0 %, 5.1 %; `haiku` 21 %, 39 % |
| Gemini (`gemini-4-hydrogen`) | `o200k_base` × 1.1 | 7.9 %, 15.5 % | 6.1 %, 9.7 % |
| Any other | characters / 3 | 20 to 29 %, 48 % | 21 to 38 %, 72 % |

Five input texts (English prose, code, JSON, Portuguese prose, a diff) and five answers per model. For Claude and Gemini, the factor used on a text came from the other four, so the error is not measured on the text that set it; the table's factor is rounded from all of them. The last row is the fixed rule of three characters per token, with the range of the means over the five models and the worst text of all. With the rounded factor of 1.45 the worst output error of `haiku` is 41 %, which is what estafeta uses and tests. The output errors compare the visible answer with the output without reasoning.

**The estimate covers only the text estafeta can see, so it is a lower bound for the input, and for the output when the harness does not stream its reasoning.** The hidden part is large; see below.

## Versions

ai-jail 3.10.1, acpx 0.27.1, Node 26.15.0, one model call per run.

| Model | Harness | Backend | Effort |
| --- | --- | --- | --- |
| `gpt-5.6-luna` | codex-acp 2.16.1 with Codex 0.178.0 | subscription | `low` |
| `claude-haiku-5-5` | claude-agent-acp 0.119.0 with its SDK 0.3.353 | subscription | default |
| `claude-sonnet-5-5` (asked for as `sonnet`) | the same | subscription | `low` |
| `gemini-4-hydrogen` | Antigravity CLI 1.6.1 | subscription | `low` |
| `deepseek-v4.1-flash` (DeepSeek V4.1 Flash 1214) | OpenCode 2.5.1 | OpenCode Go | default |

## How it was measured

- **Input:** the reported input (with cache) of a prompt with a known text, minus the same prompt without the text. This removes what the harness adds. The baseline itself moved by up to 50 tokens between two runs on OpenCode, 8 on Codex and 5 on Antigravity, which is most of DeepSeek's input error.
- **Output:** the reported output without reasoning, against the answer text. OpenCode reports reasoning apart; Codex and Antigravity include it in the output and give its count; Claude Code gives no count.
- `haiku` and `sonnet` reported the same input for every text, within one token, so they share a tokenizer. The current `o200k_base` counts are 24 to 42 % too low for them.
- `haiku` reported 1,944 output tokens for a code answer of 2,586 characters, far from every other ratio. It is probably reasoning that Claude Code does not report. An estimate from the visible answer would miss it.

## What estafeta cannot see

**Input.** Each model call carries the harness's system prompt and tool definitions, and the whole conversation again. Reported input for a prompt of one line:

| Harness | Hidden input per call |
| --- | --- |
| OpenCode | about 4,900 |
| DeepSeek Harness | about 6,100 (context size of a one-word run in #4) |
| Codex | about 10,800 |
| Antigravity | about 12,300 |
| Claude Code | about 19,400 with `haiku`, 18,600 with `sonnet` |

A task with tools makes several calls, so its input is mostly this overhead times the number of calls. The number of calls is not always known (#4, #6).

**Output.** ADR 0004 counts reasoning as output. Its share of the whole output in the five answers:

| Model | Share of reasoning | Sent as text during the run |
| --- | --- | --- |
| `gpt-5.6-luna`, effort `low` | 0 to 18 % | no |
| `gemini-4-hydrogen`, effort `low` | 7 to 40 % | no |
| `deepseek-v4.1-flash` | 3 to 80 % | yes, by OpenCode, as thought chunks |
| Claude | not reported | no |

Therefore:

- Count the answer, and the thought chunks where the harness sends them. Mark the result `estimated` with the estimator and its version, and as a lower bound when the harness does not stream the reasoning (ADR 0004).
- Do not present an input estimate as the input of the run. Report the visible prompt as a lower bound, or leave input `unknown`.

## When an estimate is needed

All five harnesses report usage at the end of a normal turn; DeepSeek Harness does it in its session log. Estimates remain for a run that is stopped. After a cancel, Antigravity reported its usage and Claude Code did so per model (#6). When acpx reaches its own timeout there is no final message at all; then only Antigravity, which sends token counts during the turn, leaves a partial number (#4). No stopped run was compared with an estimate here.

## Cost of each estimator

| Estimator | License | Data | Load | Memory | Time for 7 kB |
| --- | --- | --- | --- | --- | --- |
| `gpt-tokenizer` 4.1.2 | MIT | 30 MB installed, all encodings | 0.1 s | 68 MB | 0.3 ms |
| `js-tiktoken` 1.0.21 | MIT | 22 MB installed, all encodings | 0.4 s | 165 MB | 2.6 ms |
| `@huggingface/tokenizers` 0.2.0 with DeepSeek's `tokenizer.json` | Apache-2.0; the file is MIT | 0.6 MB, and 6.4 MB for the file | 0.2 s | 84 MB | 2.9 ms |

One run on Node 26.15.0, measured in the order of the table, so memory is only a rough figure. `gpt-tokenizer` and `js-tiktoken` gave the same counts; the first is faster. `@huggingface/transformers` was not tried: it is 10 MB and only wraps what the smaller package does.

The files of DeepSeek V4 Flash and V4.1 Flash 1214 differ, but gave the same counts on all ten texts. (V4 Flash: commit `60d8d70770c6776ff598c94bb586a859a38244f1`, SHA-256 `8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf`; V4.1 Flash 1214: commit `1589ebaad349c28fa53ee02584ff0b48c1728522`, SHA-256 `c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b`.) Pin the file by commit and SHA-256.

## Not chosen

- The count-tokens APIs of Anthropic and Google need a key and send the text out. They can be an opt-in later.
- A public tokenizer for current Claude and Gemini models was not found.

## Limits of this result

- Five texts per side is little. The error on JSON and on Portuguese is the largest for the scaled estimators.
- One model per family, two for Claude. A new model needs the same check: `estimate.mjs` runs again on new samples.
