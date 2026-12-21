# Skills per harness

Throwaway scripts for issue #34. Results: [docs/spikes/skills.md](../../docs/spikes/skills.md).

- `home/`, `planted/`, `quiet/`: three tiny skills. Each asks for its own marker in every answer. The first two describe a kind of question (sums, products); the third describes nothing that a prompt could match, so only its name can load it.
- `driver.ts`: runs in the jail, asks the questions and prints one line per turn: answer, markers, tools, context size and usage.
- `records.jsonl`: the facts of the live runs. `full`: home and planted skill; `hidden`: the same with the planted directory not mounted; `none`: no skill; `quiet`: only that skill; `config-dirs`, `agents-home` and `user-settings-off`: see the document; `ponytail`: with that skill, version 5.3.3, which is not copied here.

```sh
# spends the quota of the login; <dir> is ~/.claude/skills for claude and ~/.agents/skills for the others
node ../acpx-cli/run.mjs <harness> s1 --model <id> --driver . --steps list,auto,auto-planted,native/ \
  --skill home:<dir> --skill planted:ws/.agents/skills [--hide .agents]
```

For `claude`, plant in `ws/.claude/skills`, hide `.claude`, and add `--env ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1`.
