# Session log of DeepSeek Harness

Throwaway script for issue #101. Results: [docs/spikes/acpx-ai-jail.md](../../docs/spikes/acpx-ai-jail.md#session-log-of-deepseek-harness).

- `record.mjs`: runs DeepSeek Harness 0.3.0-rc.4 over ACP against a fake model on this machine, and saves its session logs. No login, no quota and no real model.
- `samples/`: the logs, recorded on 2026-12-25 on Node 22.24.0. The token counts are those that the fake model was told to send. The built-in prompt and the tool definitions of the harness are left out. The tests of `src/executor/` read them.

```sh
dir=$(mktemp -d)
cp ../acpx-cli/package.json ../acpx-cli/pnpm-lock.yaml "$dir/"
(cd "$dir" && pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts)
node record.mjs "$dir"        # or only some: node record.mjs "$dir" retry
```
