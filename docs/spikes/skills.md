# Spike: skills on each harness

Issue #34, run on 2026-12-21 over ACP inside ai-jail, with the `acpx/runtime` driver from #6. Scripts and records: [spikes/skills](../../spikes/skills/README.md).

**Answer: all five load a skill from a read-only directory in the private `$HOME`, and all five activate it by name from an ACP prompt.** The name works only with the harness's own sign. A skill planted in the workspace is listed on all five and can be loaded there, unless its directory is not mounted.

Versions: acpx 0.27.1, ai-jail 3.10.1, codex-acp 2.16.1 (Codex 0.178.0), claude-agent-acp 0.119.0 (SDK 0.3.353), OpenCode 2.5.1, Antigravity CLI 1.6.1, DeepSeek Harness 0.3.0-rc.4. Models: `gpt-5.6-luna`, `haiku`, `gemini-4-hydrogen`, and `deepseek-v4.1-flash` on OpenCode Go for OpenCode and DeepSeek Harness.

## Results

| Harness | Listed from | Activated by | Lasts for the next turn | Planted skill loads | Blocked when not mounted | Inline text |
| --- | --- | --- | --- | --- | --- | --- |
| OpenCode | `~/.agents/skills` | `/name`, or `@name` through a tool call | yes | yes, `.agents/skills` | yes | works |
| Codex | `~/.agents/skills` | `$name` | yes | yes, `.agents/skills`, when named | yes | works |
| Claude Code | `~/.claude/skills`, **only with `ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1`** | `/name` | yes | yes, `.claude/skills` | yes | works |
| Antigravity | `~/.agents/skills` | `/name`, the model then reads the file | yes | yes, `.agents/skills` | yes | works |
| DeepSeek Harness | `~/.agents/skills` | `/name` | yes | yes, `.agents/skills` | yes | works |

"Activated by" comes from the `quiet` skill, whose description matches no question: without its name, no harness loaded it. **Put it first in the prompt:** after the question, the name with its sign did nothing on Claude Code. It still worked on OpenCode, Codex and DeepSeek Harness; Antigravity was not tried. "Inline text" is the body of the skill at the start of the prompt, on a harness without the skill.

- **The wrong sign fails without an error.** Codex answered "I'm using the `spike-quiet` skill as requested" to `/spike-quiet` and to `@spike-quiet`, and did not follow it. The executor must know the sign and must not trust the claim.
- All five have a native activation, so inline text is a fallback only. It is also the only way that needs no mount.
- A new session starts without the skill. A fix round in the same session keeps it; one in a new session must activate it again. Long sessions, where the harness compacts the context, were not tested.

## Installed is not used

With a matching description and no name in the prompt:

| Harness | "What is 2+2?" with a skill for sums |
| --- | --- |
| OpenCode, Antigravity, DeepSeek Harness, Claude Code | loaded and followed |
| Codex | **not loaded** |

OpenCode and DeepSeek Harness also loaded the skill for sums when asked for a product. One run each, with small models, so this shows only that the choice belongs to the model. A profile that needs a skill must activate it by name.

## Claude Code needs two things

1. acpx tells Claude Code to read only project and local settings, so skills in `~/.claude` are not listed, while **a planted one in the workspace is**. `ACPX_CLAUDE_INCLUDE_USER_SETTINGS=1` in the environment of the acpx process adds the user's. In the jail this is the private `$HOME`, not the host's.
2. ai-jail drops a writable map that contains a read-only one. With skills mounted at `~/.claude/skills`, the state directory cannot be one writable map: Claude Code then had no login. Map the login file on its own instead; the rest of `~/.claude` is the jail's own and disappears. If Claude Code must renew its login in that layout, it may fail to replace the mounted file; not tested.

## Adding and excluding directories

| Harness | Option | Checked |
| --- | --- | --- |
| OpenCode | `"skills": ["<dir>"]` in `OPENCODE_CONFIG_CONTENT` | works, with a directory outside the default ones |
| DeepSeek Harness | `DSH_AGENTS_HOME=<dir>` reads `<dir>/skills` instead of `~/.agents/skills` | works |
| DeepSeek Harness | `customSkillDirs`, `includeDefaultRoots: false` of its skill plugin; the second also leaves out the workspace | documentation only |
| Claude Code | `ACPX_CLAUDE_INCLUDE_USER_SETTINGS` | works |
| Codex, Antigravity | none found that is per run | not checked further |

One rule covers all five: **mount the chosen skills read-only in the private `$HOME`, and do not mount `.claude`, `.agents`, `.opencode`, `.codex`, `.gemini` and `.dsh` of the workspace.** Only `.agents/skills` and `.claude/skills` were planted here; #7 checks that none of the names is visible. A project's own skills are then missing too. A profile that wants one must stage it like any other.

The harness's built-in skills stay: Codex lists 4, Antigravity 6, Claude Code about 16, OpenCode 2, DeepSeek Harness none.

## Extra input tokens

Reported input of the first turn (for DeepSeek Harness, the context size), with a skill of 200 bytes:

| Harness | No skill | Listed only | Activated by name |
| --- | --- | --- | --- |
| OpenCode | 4,957 | 5,008 | 5,061 |
| Codex | 10,781 | 10,799 | 10,888 |
| Claude Code | 19,384 | 19,415 | 19,519 |
| Antigravity | 12,285 | 12,318 | 24,981 |
| DeepSeek Harness | 6,119 | 6,321 | 6,441 |

Listing costs little. Activation is cheap when the harness puts the text into the prompt. Antigravity spends a second model call to read the file, so it doubles the input of a short task. OpenCode and Claude Code did the same when the model decided by itself to load a skill.

## A real skill: ponytail on DeepSeek

[ponytail](https://github.com/DietrichGebert/ponytail) 5.3.3 (MIT, 3.5 kB) on OpenCode with `deepseek-v4.1-flash`, two small coding questions per session. Two sessions activated it, two did not have it, and one had it installed but did not name it.

- `/ponytail` activated it. All four answers ended with the note the skill asks for (what was skipped, and the risk). It lasted for the second turn.
- None of the other six answers had the note. Installed but not named, it was not loaded, although its description says to use it on any coding task.
- It added about 900 input tokens.
- The code was as short without it; these tasks were too small to show an effect. Whether it improves results is a question for the bench (milestone 7).
