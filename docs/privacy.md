# Privacy: who may receive your code

A harness sends the code it reads to the provider of its backend. Rules in your configuration say which providers may receive the code of which repositories. They hold for every session: the first one, a fallback and a review. Nothing runs a session yet: today `estafeta validate` and `estafeta profiles` apply the rules. `Gate` in `src/executor/gate.ts` enforces them once the executor (#13) opens sessions.

```toml
# ~/.config/estafeta/profiles.toml
[privacy.work]
paths = ["~/work"]
remotes = ["github.com/acme/*"]
allow = ["openai"]

[privacy.default]
deny = ["google"]
```

## Rules

- A rule matches a repository when one of its `paths` or one of its `remotes` does.
- **Every rule that matches applies.** A provider must be in each `allow` list and in no `deny` list. `privacy.default` applies when no other rule covers the whole workspace: a rule for one directory inside it is added to the default and does not replace it. Rules with `remotes` replace the default only when together they match every remote, so a public `upstream` does not open a private fork. An address that only a branch names, or that git rewrites, adds its rules but has no say in this: it neither replaces the default nor keeps it.
- `paths` are directories or globs, and cover everything below them. `*` and `?` stay within one directory name, `**` does not. `{}`, `[]` and `..` are refused. Symlinks are resolved, and a workspace that you open through a symlink is judged by every path on the way; the default then applies too. The path of the main repository counts for a linked worktree.
- In a linked worktree, `paths` replace the default only when the matching rules together cover both the worktree and the main repository: `allow` for `~/scratch` does not open a worktree in it that belongs to `~/secret`. The same holds for a submodule in a linked worktree of its superproject. When git does not know where the main repository is, `paths` never replace the default.
- A workspace above the directory of a rule is covered too, and so are the other directories of the same repository: a `deny` for `~/mono/private` also holds in `~/mono/public`. With a wildcard it is enough that such a directory could exist below the workspace: `~/**/secret` applies to every workspace in your home.
- `remotes` are written as `host/path`, in any case; an ending `.git`, a final dot of the host and the prefix of a remote helper, as in `git::https://...`, are ignored. The host needs a dot or a `*`, because `acme/*` is most often a forgotten host. All remotes of the repository count, for fetching and for pushing, after the `insteadOf` rewrites of your git configuration.
- The names of the providers are those of [ADR 0003](adr/0003-backends-and-billing.md#provider-names) and those of your backends. An unknown name in a rule is an error, because a typing error would let the code out. A backend with the provider `unknown` is refused wherever a rule applies.
- A contract with `history = true` is judged as the whole repository, because its session can read the history of every directory. A rule for one directory then does not replace the default.
- **Each submodule and nested clone that a contract shows to the agent is judged too**, by its own paths and remotes, and one refusal is enough. Denied paths do not count, and neither do paths that git ignores and the contract does not name. The directories that a harness reads its configuration from, such as `.claude`, are never in the jail and do not count either. A bare repository in the workspace counts like a clone. With `history = true`, so does every repository in `.git`, such as the history of a submodule that is not checked out or was removed. A nested repository that git does not accept refuses the run, and is not taken for a part of the one above. `estafeta profiles` judges only the workspace.
- When git cannot read one of these repositories, or a directory of the scope cannot be read, the run is refused. Put it in `deny` when the agent does not need it.

In a run, a forbidden first or review profile will end it as `refused`, and a forbidden fallback will be skipped and recorded (#13). The error names the rule and the file. Neither a contract nor an MCP call can change a rule: they live only in your configuration.

## Limits

- The rules control where estafeta sends code, **not what a provider does with it**. `opencode` is a gateway: it passes the code to the company that hosts the model.
- They match the provider that the configuration names. A backend with a wrong `provider` is judged by that wrong name.
- They hold for the model. An MCP server or an extra host of a sandbox policy can also receive code, and a hostile agent can send out what it reads ([ADR 0002](adr/0002-sandbox-strategy.md#consequences)).
- A host alias in your SSH configuration is not resolved: `git@work:acme/app` is `work/acme/app`. Use `*/acme/*` in `remotes`, or use `paths`. In the same way, `ssh.github.com` is not `github.com`.
- A linked worktree of a repository made with `--separate-git-dir`, or whose `.git` is a symlink, does not know where its main repository is. Every rule with `paths` then applies to it, and so does the default. When the symlink leads to a directory that is also named `.git`, estafeta takes the directory above that one for the main repository.
- A repository that is linked into the directory of a rule is not covered when you open it by its real path, and neither is a linked worktree made from it: git stores only the real path. Name the real path in the rule.
- A linked worktree made from a submodule that itself lies in a linked worktree of its superproject knows the main superproject only through that submodule. When the directory of the submodule is gone or was moved, the rules for the main superproject no longer apply. The default still does, until rules cover the worktree and the old path of the submodule.
- The `origin` of a local clone is a path. It is not followed to the rules of the repository that it was cloned from.
- The workspace is searched once, before the first session. A repository that appears during the run is not judged.
