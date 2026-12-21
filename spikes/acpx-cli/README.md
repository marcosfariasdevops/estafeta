# acpx CLI inside ai-jail

Throwaway scripts for issue #4. Results: [docs/spikes/acpx-ai-jail.md](../../docs/spikes/acpx-ai-jail.md).

Set up an isolated directory with the pinned tools (nothing is installed on the system):

```sh
export SPIKE_HOME=$HOME/.cache/estafeta-spike
mkdir -p "$SPIKE_HOME/bin" "$SPIKE_HOME/npm"
gh release download v3.10.1 -R akitaonrails/ai-jail -p ai-jail-linux-x86_64.tar.gz -D "$SPIKE_HOME"
echo "2ea4789372a6bf322fbfaf6ef2145d1fc5964073a97c2404e92af292f0bb1b4f  $SPIKE_HOME/ai-jail-linux-x86_64.tar.gz" | sha256sum -c
tar xzf "$SPIKE_HOME/ai-jail-linux-x86_64.tar.gz" -C "$SPIKE_HOME/bin"
cp package.json pnpm-lock.yaml "$SPIKE_HOME/npm/"
(cd "$SPIKE_HOME/npm" && pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts)
```

- `sh jail-probes.sh`: mounts, git protection, egress and limits. No harness, no login, no cost.
- `node run.mjs <harness> <case> [--model <id>] [--effort <level>] [--prompt <file>] [--option key=value] [--env NAME=VALUE] [--approve] [--backend go]`: one live run. `--prompt` replaces the text of the case. It copies only the harness's login into a per-run state directory and deletes the copy afterwards. **It spends the quota of that login.** `--backend go` uses OpenCode Go instead of the login and reads `OPENCODE_GO_API_KEY` from `~/.config/estafeta-spike/keys.env`; DeepSeek Harness needs it. The copy holds a placeholder instead of the refresh token, so a run cannot renew the login; if it has expired, start the harness once on the host.
- `--driver <dir> --steps a,b`: runs `<dir>/driver.ts`, which embeds `acpx/runtime`. `--skill <dir>:<place>` mounts skills and `--hide <entry>` leaves a workspace entry out; see [../skills](../skills/README.md).
- `node redact.mjs <run>/out samples/<name>.jsonl`: makes a recorded run safe to commit.

Each sample starts with a line that holds the prompt, the model and the exit code. The other lines are `{ms, event}`: the arrival time since the start of ai-jail, and the ACP message as acpx printed it, without account data, quotas and catalogues.
