# acpx/runtime inside ai-jail

Throwaway scripts for issue #6. Results: [docs/spikes/acpx-runtime.md](../../docs/spikes/acpx-runtime.md). They use the isolated tools and the runner of [../acpx-cli](../acpx-cli/README.md).

- `driver.ts`: embeds `acpx/runtime`, runs named steps and prints one JSON line per fact. It runs inside ai-jail.
- `records/`: the facts of the live runs, redacted with `../acpx-cli/redact.mjs`. The first `mcp` step of each `-1` file ran with a wrong server entry, which acpx skipped; there OpenCode and DeepSeek Harness reached the server by shell.
- `fake-agent.mjs`: a scripted ACP agent that calls `fs/*` and `terminal/*`. It needs no login and no model.

```sh
node spikes/acpx-cli/run.mjs fake s1 --driver spikes/acpx-runtime --steps fake-deny,fake-reads,fake-all,fake-off,fake-throws,fake-throws-all,inherit
node spikes/acpx-cli/run.mjs codex s1 --driver spikes/acpx-runtime --steps paths,shell,shell-two,throws,silent,hangs,bypass,mcp,turns,cancel --model gpt-5.6-luna --effort low --option mode=read-only
```

The other harnesses need the setting that makes them ask: `--option mode=default` for Claude Code, `--env 'OPENCODE_CONFIG_CONTENT={"permission":{"edit":"ask","bash":"ask","webfetch":"ask"}}'` for OpenCode, and `--backend go --env DSH_PERMISSION_MODE=read-only` for DeepSeek Harness. **These runs spend the quota of the login.**
