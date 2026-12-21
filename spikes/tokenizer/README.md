# Token estimators

Throwaway scripts for issue #21. Results: [docs/spikes/token-estimation.md](../../docs/spikes/token-estimation.md).

- `prompts/`: synthetic prompts. `in-*` hold a known text after one line of instruction (`in-base` has only that line); `out-*` ask for a longer answer.
- `samples.jsonl`: the usage and the answer of each prompt on five models, recorded on 2026-12-21 with the commands below.
- `collect.mjs`: turns recorded runs into samples.
- `estimate.mjs`: compares the estimators with the samples. No login, no model call.

```sh
dir=$HOME/.cache/estafeta-spike/tok
mkdir -p "$dir" && cp package.json pnpm-lock.yaml "$dir/"
(cd "$dir" && pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts)
for f in tokenizer.json tokenizer_config.json; do
  curl -fsSL -o "$dir/$f" "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/resolve/1589ebaad349c28fa53ee02584ff0b48c1728522/$f"
done
node estimate.mjs "$dir"
```

The samples came from `node ../acpx-cli/run.mjs <arguments> --prompt prompts/<name>.txt`, which spends the quota of the login, with these arguments:

| Model in the samples | Arguments |
| --- | --- |
| `gpt-5.6-luna` | `codex s1 --model gpt-5.6-luna --effort low` |
| `claude-haiku-5-5` | `claude s1 --model haiku` |
| `claude-sonnet` | `claude s1 --model sonnet --effort low` |
| `gemini-4-hydrogen` | `antigravity s1 --model gemini-4-hydrogen --effort low` |
| `deepseek-v4.1-flash` | `opencode s1 --model opencode-go/deepseek-v4.1-flash` |

Then `node collect.mjs <model> <prompt name>=<run directory>/out ... >> samples.jsonl`.
