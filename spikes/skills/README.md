# Skills per harness

Throwaway scripts for issue #34. Results: [docs/spikes/skills.md](../../docs/spikes/skills.md).

- `home/`, `planted/`, `quiet/`: three tiny skills. Each asks for its own marker in every answer. The first two describe a kind of question (sums, products); the third describes nothing that a prompt could match, so only its name can load it.
- `driver.ts`: runs in the jail, asks the questions and prints one line per turn: answer, markers, tools, context size and usage. It allows every permission request, shell commands included: use it only with these prompts and skills.
- `records.jsonl`: the facts of the live runs, one line per turn, with the run and the step.

```sh
# spends the quota of the login; <dir> is ~/.claude/skills for claude and ~/.agents/skills for the others
node ../acpx-cli/run.mjs <harness> s1 --model <id> --driver . --steps list,auto,auto-planted,native/ \
  --skill home:<dir> --skill planted:ws/.agents/skills
```

For `claude`, plant in `ws/.claude/skills` and add `--env ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1`.

| Run in the records | Change to the command |
| --- | --- |
| `full` | none; the steps also were `inline` and `native` with a second sign (`$` or `@`), and `planted$` on Codex |
| `hidden` | steps `list,auto-planted`, and `--hide .agents` (`.claude` for `claude`) |
| `none` | steps `auto`, `inline` and `coding`, without skills |
| `quiet` | steps `auto,quiet/,quiet$,quiet@`, then `middle/` (`middle$` on Codex, not run on Antigravity), with `--skill quiet:<dir>` only |
| `config-dirs` | steps `list,native/`, with `--skill home:~/extra-skills --env 'OPENCODE_CONFIG_CONTENT={"skills":["<home>/extra-skills"]}'` |
| `agents-home` | steps `list,native/`, with `--skill home:~/extra/skills --env DSH_AGENTS_HOME=<home>/extra` |
| `user-settings-off` | `claude` without the variable above |
| `ponytail` | steps `coding-ponytail,coding`, with a directory that holds the `ponytail` skill 5.3.3, which is not copied here |
