# Testing and checks

CI is the gate. The workflow is `.github/workflows/ci.yml`; branch protection requires two checks on every protected branch:

- `check`: commit policy, PR policy, secret scan, docs links, lint, standard drift and the stack gate.
- `review`: the review gate in `.github/workflows/review.yml`, which reads `review_tier.py` and verifies a verdict on the current head.

## Local

```sh
sh scripts/dev/setup.sh
sh scripts/check/commits.sh origin/dev..HEAD
sh scripts/check/secrets.sh origin/dev..HEAD
python3 scripts/check/docs.py
sh scripts/check/lint.sh
python3 scripts/check/standard.py
sh scripts/check/gate.sh
```

Hooks in `scripts/hooks/` scan for secrets and check the header on commit, and run all the checks above on push. The commits that are checked are those that git pushes. The checks that read the files run only when the checked-out commit is among them. The push includes the stack gate, even for a change to docs only, so it needs Node and pnpm; `setup.sh` does not check for them. `git push --no-verify` bypasses hooks, not CI.

## Stack gate

`scripts/check/stack.sh` needs Node (`engines.node` in `package.json`) and pnpm. It installs the locked dependencies and runs, in order:

| Command | What it does |
| --- | --- |
| `pnpm run typecheck` | `tsc` over `src/` and `tests/`, without output |
| `pnpm run lint` | Biome lint and format check; `pnpm run format` applies the fixes |
| `node scripts/check/prices.ts` | warns about prices older than 30 days, and fails when an example profile has no price ([pricing.md](pricing.md)) |
| `pnpm run test` | builds `dist/`, then runs `tests/**/*.test.ts` with `node:test` |

Node runs the TypeScript tests directly by stripping types, so the sources use only erasable syntax (no `enum`, no parameter properties) and relative imports keep the `.ts` extension. Run one file with `node --test tests/cli.test.ts` after `pnpm run build`.

`src/generated/schemas.ts` comes from `schemas/`. After a change there, run `pnpm run generate`; a test fails when the two differ.

A test that waits for more than a minute fails (`--test-timeout` in `package.json`). That limit cannot stop code that never yields, so `timeout` ends the whole run after five minutes. "failing tests" at the end of the report then names the file; "Interrupted while running" can list files that had finished. A file also waits for the five minutes when a test that failed left a timer, a server or a process open. A test that starts estafeta gives it a time limit, because the limit of the run does not reach it. Keep hostile inputs so small that a slow implementation fails its own time check first.

The package depends on itself through `link:`, so `pnpm exec estafeta` runs the built CLI from the checkout.

CI runs the gate on the lowest Node version that `package.json` accepts. The files listed in `own` in `.standard.toml`, such as `.github/workflows/ci.yml` and this one, get no updates from repo-standard; port its changes by hand.

## Hostile-workspace suite

`pnpm test:hostile` attacks the sandbox with prepared workspaces and prints pass or fail per case. It needs Linux, git, curl, a network connection and ai-jail in `PATH` (or `AI_JAIL=<path>`). It uses a throwaway home with fake secrets, runs no harness and spends no quota. CI does not run it, because the runner has no ai-jail.

A case marked with a reason is a known gap from [ai-jail-gaps.md](spikes/ai-jail-gaps.md) and does not fail the suite. `HOSTILE_LAYOUT=default` runs the same attacks against ai-jail's own defaults; many work there. `HOSTILE_LAYOUT=srt SRT=<path of its dist/cli.js>` runs them against Anthropic's `srt`, which needs `rg` and `socat` in `PATH`.

## Review tiers

`python3 scripts/check/review_tier.py --pr <n>` prints `tier=`, `agent=`, `reason=`, `review=` and `since=`. It labels the pull request `review:<tier>`:

| Tier | Agent | Scope |
| --- | --- | --- |
| light | `reviewer-light` | docs, tests, templates and low-risk files |
| standard | `reviewer-standard` | application code and scripts |
| deep | `reviewer-deep` | security, schemas, data formats, public API, build, CI, hooks, agent and forge scripts |

Paths match `.standard.toml` `[review]` arrays first; a path above the request's tier wins. Unknown paths count as standard. After an approving verdict names a commit, the next round reviews only the diff since that commit at the tier of what changed, at least light. `skip` is available only when a repo configures `[review] skip`; it is off by default.

The gate posts a commit status `review` for the current head. A new push needs a new verdict. `scripts/dev/finish.sh` checks the same state before queuing auto-merge; branch protection enforces `check` and `review` on GitHub.
