# Privacy: who may receive your code

A harness sends the code it reads to the provider of its backend. Rules in your configuration say which providers may receive the code of which repositories. estafeta checks them before every session: the first one, a fallback and a review.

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
- **Every rule that matches applies.** A provider must be in each `allow` list and in no `deny` list. `privacy.default` applies when no other rule matches.
- `paths` are directories or globs, and cover everything below them. `*` and `?` stay within one directory name, `**` does not. Symlinks are resolved. The path of the main repository counts for a linked worktree, and a workspace above the directory of a rule is covered too.
- `remotes` are written as `host/path`, in any case. All remotes of the repository count, for fetching and for pushing, after the `insteadOf` rewrites of your git configuration.
- The names of the providers are those of [ADR 0003](adr/0003-backends-and-billing.md#provider-names) and those of your backends. An unknown name in a rule is an error, because a typing error would let the code out. A backend with the provider `unknown` is refused wherever a rule applies.
- When git cannot read the repository, the run is refused.

A forbidden first or review profile ends the run as `refused`; a forbidden fallback is skipped and recorded. The error names the rule and the file. Neither a contract nor an MCP call can change a rule: they live only in your configuration.

## Limits

- The rules control where estafeta sends code, **not what a provider does with it**. `opencode` is a gateway: it passes the code to the company that hosts the model.
- They match the provider that the configuration names. A backend with a wrong `provider` is judged by that wrong name.
- They hold for the model. An MCP server or an extra host of a sandbox policy can also receive code, and a hostile agent can send out what it reads ([ADR 0002](adr/0002-sandbox-strategy.md#consequences)).
- A host alias in your SSH configuration is not resolved: `git@work:acme/app` is `work/acme/app`. Name the alias in `remotes`, or use `paths`.
- A submodule or a nested clone is judged as a repository of its own only when the executor asks for it (#13).
