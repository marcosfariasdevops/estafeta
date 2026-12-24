import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { validateConfig } from "../../src/config/config.ts";
import { resolveProfile } from "../../src/config/resolve.ts";
import {
  findRepository,
  normalizeRemote,
  refuseSession,
} from "../../src/policy/privacy.ts";
import { InputError } from "../../src/validation.ts";

let dir: string;
let repo: string;
const saved = { ...process.env };

function git(cwd: string, ...args: string[]) {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, stdio: "pipe" },
  );
}

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  // the user's own git configuration must not change the result
  for (const name of Object.keys(process.env))
    if (name.startsWith("GIT_")) delete process.env[name];
  process.env.HOME = dir;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  repo = join(dir, "work", "app");
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "a");
  git(repo, "worktree", "add", "-q", join(dir, "elsewhere"));
  symlinkSync(join(dir, "work"), join(dir, "link"));
  mkdirSync(join(dir, "plain"));
});
after(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

const config = (privacy: object) =>
  validateConfig({
    version: 1,
    backends: {
      unnamed: {
        provider: "unknown",
        base_url: "https://a.example",
        key_env: "K",
        billing: "metered",
        protocols: { "openai-responses": "" },
      },
    },
    profiles: {
      codex: { harness: "codex", model: "m", fallbacks: ["claude"] },
      claude: { harness: "claude", model: "m" },
      unnamed: { harness: "codex", model: "m", backend: "unnamed" },
    },
    privacy,
  });
/** The refusal of a profile in a workspace; undefined when it may run. */
function refusal(privacy: object, profile: string, workspace = repo) {
  const all = config(privacy);
  return refuseSession(
    all,
    findRepository(workspace),
    resolveProfile(all, profile, "locate", () => "flat"),
    "/etc/profiles.toml",
  );
}

test("a denied provider is refused as first, fallback and review profile", () => {
  const all = config({ work: { paths: ["~/work"], deny: ["anthropic"] } });
  const repository = findRepository(repo);
  const first = resolveProfile(all, "codex", "implement", () => "flat");
  const [fallback] = first.fallbacks;
  const review = resolveProfile(all, "claude", "review", () => "flat");
  assert.ok(fallback);
  assert.equal(refuseSession(all, repository, first), undefined);
  assert.equal(refuseSession(all, repository, fallback)?.rule, "work");
  assert.equal(refuseSession(all, repository, review)?.provider, "anthropic");
});

test("the error names the rule, the file and the provider", () => {
  const { message = "" } =
    refusal({ work: { paths: ["~/work"], allow: ["openai"] } }, "claude") ?? {};
  for (const part of [/privacy\.work/, /\/etc\/profiles\.toml/, /anthropic/])
    assert.match(message, part);
});

test("a rule holds from a subdirectory, a linked worktree and a symlink", () => {
  const paths = [repo, join(dir, "link", "app"), "~/work/*", "~/work/**"];
  for (const path of paths)
    for (const workspace of [
      repo,
      join(repo, "src", "lib"),
      join(dir, "elsewhere"),
      join(dir, "link", "app", "src"),
    ])
      assert.ok(
        refusal({ r: { paths: [path], deny: ["openai"] } }, "codex", workspace),
        `${path} in ${workspace}`,
      );
});

test("a workspace above the directory of a rule is covered too", () => {
  const rule = { r: { paths: ["~/work/app/src"], deny: ["openai"] } };
  assert.ok(refusal(rule, "codex", join(dir, "work")));
  assert.ok(refusal(rule, "codex", repo));
});

test("a rule does not reach a neighbour with a similar name", () => {
  for (const path of ["~/wor", "~/work/ap", "~/work/app/other", "~/w?rk/a"])
    assert.equal(
      refusal(
        { r: { paths: [path], deny: ["openai"] } },
        "codex",
        join(dir, "plain"),
      ),
      undefined,
      path,
    );
  assert.ok(
    refusal({ r: { paths: ["~/**/app"], deny: ["openai"] } }, "codex"),
    "** also stands for no directory",
  );
});

test("a glob with many wildcards is matched quickly", () => {
  const rule = { r: { paths: [`/${"*a".repeat(5)}b`], deny: ["openai"] } };
  const repository = {
    paths: [`/${"a".repeat(150)}`],
    places: [`/${"a".repeat(150)}`],
    aliases: [],
    remotes: [],
    mentions: [],
    detached: false,
  };
  const all = config(rule);
  const session = resolveProfile(all, "codex", "locate", () => "flat");
  const start = performance.now();
  assert.equal(refuseSession(all, repository, session), undefined);
  assert.ok(performance.now() - start < 1000);
});

test("a rule for the whole disk covers everything", () => {
  assert.ok(refusal({ r: { paths: ["/"], deny: ["openai"] } }, "codex"));
});

test("a rule matches every remote, however it is written", () => {
  const rule = { r: { remotes: ["github.com/Acme/*"], deny: ["openai"] } };
  assert.equal(refusal(rule, "codex"), undefined);
  git(repo, "remote", "add", "origin", "https://example.com/mirror");
  assert.equal(refusal(rule, "codex"), undefined);
  git(repo, "remote", "add", "up", "git@github.com:acme/app.git");
  try {
    assert.ok(refusal(rule, "codex"));
    assert.ok(refusal(rule, "codex", join(dir, "elsewhere")));
    git(repo, "remote", "set-url", "up", "gh:acme/app");
    assert.equal(refusal(rule, "codex"), undefined);
    writeFileSync(
      join(dir, ".gitconfig"),
      '[url "https://github.com/"]\n\tinsteadOf = gh:\n',
    );
    assert.ok(refusal(rule, "codex"), "rewritten by the git configuration");
    git(repo, "remote", "set-url", "up", "https://example.com/x");
    git(repo, "remote", "set-url", "--push", "up", "git@github.com:acme/x");
    assert.ok(refusal(rule, "codex"), "the address for pushing");
  } finally {
    rmSync(join(dir, ".gitconfig"), { force: true });
    git(repo, "remote", "remove", "up");
    git(repo, "remote", "remove", "origin");
  }
});

test("remotes have one form", () => {
  for (const url of [
    "https://github.com/Acme/App.git",
    "https://user:secret@github.com/acme/app/",
    "ssh://git@github.com:22/acme/app.git",
    "git@github.com:acme/app.git",
    "git@github.com:/acme/app",
    "github.com:acme/app",
    "https://github.com./acme/app",
    "https://github.com.:443/acme/app",
    "git@github.com.:acme/app",
    "git::https://github.com/acme/app",
    "GIT::git@github.com:acme/app",
    "github.com./acme/app",
  ])
    assert.equal(normalizeRemote(url), "github.com/acme/app", url);
  assert.equal(normalizeRemote("../app"), "../app");
});

test("every matching rule applies, deny wins, and default covers the rest", () => {
  const rules = {
    open: { paths: ["~/work"], allow: ["openai", "anthropic"] },
    closed: { paths: ["~/work/app"], deny: ["openai"] },
    default: { deny: ["anthropic"] },
  };
  assert.equal(refusal(rules, "codex")?.rule, "closed");
  assert.equal(refusal(rules, "claude"), undefined);
  const plain = join(dir, "plain");
  assert.equal(refusal(rules, "codex", plain), undefined);
  assert.equal(refusal(rules, "claude", plain)?.rule, "default");
  assert.ok(refusal({ none: { paths: ["~/work"], allow: [] } }, "codex"));
});

test("a provider that nobody can name is refused wherever a rule applies", () => {
  const rule = { r: { paths: ["~/work"], deny: ["google"] } };
  assert.match(refusal(rule, "unnamed")?.message ?? "", /nobody can tell/);
  assert.equal(refusal(rule, "unnamed", join(dir, "plain")), undefined);
  assert.equal(refusal({}, "unnamed"), undefined);
});

test("GIT_DIR in the environment does not hide the repository", () => {
  process.env.GIT_DIR = join(dir, "nowhere");
  try {
    assert.ok(findRepository(join(dir, "elsewhere")).paths.includes(repo));
  } finally {
    delete process.env.GIT_DIR;
  }
});

test("a repository that git cannot read is an error, not a free pass", () => {
  const broken = join(dir, "broken");
  mkdirSync(join(broken, ".git"), { recursive: true });
  assert.throws(() => findRepository(broken), /git cannot read/);
});

test("a rule that could never work is refused", () => {
  const refused = (privacy: object, message: RegExp) =>
    assert.throws(
      () => config(privacy),
      (error) => error instanceof InputError && message.test(error.message),
    );
  refused({ r: { paths: ["/x"], deny: ["opnai"] } }, /"opnai" is not a prov/);
  refused({ r: { paths: ["/x"], allow: ["unknown"] } }, /not a provider/);
  refused({ r: { deny: ["openai"] } }, /matches nothing/);
  refused({ r: { paths: ["/x"] } }, /privacy\.r/);
  refused({ r: { paths: ["work"], deny: ["openai"] } }, /absolute path/);
  refused(
    { r: { remotes: ["https://github.com/a"], deny: ["openai"] } },
    /without a scheme/,
  );
  refused(
    { default: { paths: ["/x"], deny: ["openai"] } },
    /no other rule covers/,
  );
});

const deny = (rule: object) => ({ r: { ...rule, deny: ["openai"] } });
/** A new repository with one commit. */
function create(path: string, ...options: string[]): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", ...options);
  git(path, "commit", "-q", "--allow-empty", "-m", "a");
  return path;
}

test("a rule holds for a repository that is linked into its directory", () => {
  const real = create(join(dir, "data", "linked"));
  mkdirSync(join(real, "src"));
  const link = join(dir, "work", "linked");
  symlinkSync(real, link);
  for (const path of ["~/work", "~/work/*", "~/w*/linked/other"])
    for (const workspace of [link, join(link, "src")])
      assert.ok(
        refusal(deny({ paths: [path] }), "codex", workspace),
        `${path} in ${workspace}`,
      );
  assert.equal(refusal(deny({ paths: ["~/work"] }), "codex", real), undefined);
  const { PWD } = process.env;
  process.env.PWD = link;
  try {
    assert.ok(refusal(deny({ paths: ["~/work"] }), "codex", real), "PWD");
    assert.equal(
      refusal(deny({ paths: ["~/work"] }), "codex", join(dir, "plain")),
      undefined,
      "PWD of another directory",
    );
  } finally {
    if (PWD === undefined) delete process.env.PWD;
    else process.env.PWD = PWD;
  }
  // each link of a chain counts, not only its ends
  symlinkSync(link, join(dir, "current"));
  symlinkSync(join(dir, "work"), join(dir, "w"));
  for (const path of ["current", "current/src", "w/linked"])
    assert.ok(
      refusal(deny({ paths: ["~/work"] }), "codex", join(dir, path)),
      path,
    );
  // a home behind a link, as /home on Fedora Atomic
  symlinkSync(dir, join(dir, "data", "home"));
  assert.ok(
    refusal(
      deny({ paths: ["~/work"] }),
      "codex",
      join(dir, "data", "home", "work", "linked"),
    ),
  );
  // a link must not move code out of the reach of the default
  const rules = {
    open: { paths: ["~/work"], allow: ["openai"] },
    default: { deny: ["openai"] },
  };
  assert.equal(refusal(rules, "codex", link)?.rule, "default");
});

test("a rule for a part of the workspace does not replace the default", () => {
  const mono = create(join(dir, "mono"));
  for (const name of ["public", "private"]) mkdirSync(join(mono, name));
  const rules = {
    open: { paths: ["~/mono/public"], allow: ["openai", "anthropic"] },
    default: { deny: ["openai"] },
  };
  assert.equal(refusal(rules, "codex", mono)?.rule, "default");
  assert.equal(refusal(rules, "codex", join(mono, "private"))?.rule, "default");
  assert.equal(refusal(rules, "codex", join(mono, "public")), undefined);
});

test("a rule with a wildcard covers a workspace above its directory", () => {
  const proj = create(join(dir, "src", "proj"));
  mkdirSync(join(proj, "pkg", "secret"), { recursive: true });
  for (const path of [
    "~/src/proj/pkg/secret",
    "~/src/*/pkg/secret",
    "~/s?c/proj/pkg/*",
    "~/**/secret",
  ])
    assert.ok(refusal(deny({ paths: [path] }), "codex", proj), path);
  for (const path of ["~/src/*x/pkg", "~/src/pro/*", "~/other/**/secret"])
    assert.equal(
      refusal(deny({ paths: [path] }), "codex", proj),
      undefined,
      path,
    );
});

test("git's rewrites apply to every address of a remote", () => {
  const app = create(join(dir, "remotes"));
  const rule = deny({ remotes: ["github.com/acme/*"] });
  const rewrites = join(dir, "rewrites");
  process.env.GIT_CONFIG_GLOBAL = rewrites;
  const hits = (message: string) =>
    assert.ok(refusal(rule, "codex", app), message);
  try {
    writeFileSync(
      rewrites,
      '[url "git@github.com:"]\n\tinsteadOf = gh:\n\tpushInsteadOf = https://push.example/\n',
    );
    git(app, "remote", "add", "origin", "https://example.com/x");
    assert.equal(refusal(rule, "codex", app), undefined);
    git(app, "remote", "set-url", "--push", "origin", "gh:acme/app");
    hits("pushurl");
    git(app, "config", "--unset", "remote.origin.pushurl");
    git(app, "remote", "set-url", "--add", "origin", "gh:acme/app");
    hits("a second url");
    git(app, "remote", "remove", "origin");
    git(app, "remote", "add", "origin", "https://push.example/acme/app");
    hits("pushInsteadOf");
    git(app, "remote", "remove", "origin");
    assert.equal(refusal(rule, "codex", app), undefined);
    git(app, "config", "branch.main.remote", "gh:acme/app");
    hits("the address of a branch");
    git(app, "config", "--unset", "branch.main.remote");
    git(app, "config", "remote.empty.prune", "true");
    assert.equal(refusal(rule, "codex", app), undefined, "without an address");
  } finally {
    delete process.env.GIT_CONFIG_GLOBAL;
  }
});

test("one public address does not open a private repository", () => {
  const app = create(join(dir, "fork"));
  const rules = {
    oss: { remotes: ["github.com/oss/*"], allow: ["openai"] },
    default: { deny: ["openai"] },
  };
  git(app, "remote", "add", "up", "https://github.com/oss/app");
  assert.equal(refusal(rules, "codex", app), undefined);
  git(app, "remote", "add", "origin", "https://github.com/me/app");
  assert.equal(refusal(rules, "codex", app)?.rule, "default");
  const mine = { remotes: ["github.com/me/*"], allow: ["openai"] };
  assert.equal(refusal({ ...rules, mine }, "codex", app), undefined);
  git(app, "remote", "remove", "up");
  git(app, "config", "branch.pr.remote", "https://github.com/oss/app");
  git(app, "config", "branch.main.remote", "");
  assert.equal(refusal(rules, "codex", app)?.rule, "default");
});

test("a pattern that could never match is refused, .git is ignored", () => {
  for (const path of ["~/{a,b}", "~/[Ww]ork", "/a/../b", "/a/.."])
    assert.throws(() => config(deny({ paths: [path] })), InputError, path);
  for (const remote of ["github.com/{a,b}/*", "github.com/[a]", "acme/*"])
    assert.throws(
      () => config(deny({ remotes: [remote] })),
      InputError,
      remote,
    );
  const app = create(join(dir, "suffix"));
  git(app, "remote", "add", "origin", "git@github.com:acme/app.git");
  for (const remote of ["github.com/acme/app.git", "*/acme/*"])
    assert.ok(refusal(deny({ remotes: [remote] }), "codex", app), remote);
  assert.ok(refusal(deny({ paths: [`/${dir}//suffix/.`] }), "codex", app));
});

test("a linked worktree keeps the rules of an unusual main repository", () => {
  const lib = create(join(dir, "lib"));
  const sup = create(join(dir, "sup"));
  git(
    sup,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "-q",
    lib,
    "sub",
  );
  git(join(sup, "sub"), "worktree", "add", "-q", join(dir, "wt-sub"));
  assert.ok(
    refusal(deny({ paths: ["~/sup/sub"] }), "codex", join(dir, "wt-sub")),
    "submodule",
  );

  git(sup, "commit", "-qm", "sub");
  const second = join(dir, "wt-sup");
  git(sup, "worktree", "add", "-q", second);
  git(
    second,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "update",
    "-q",
    "--init",
  );
  assert.ok(
    refusal(deny({ paths: ["~/sup/sub"] }), "codex", join(second, "sub")),
    "submodule of a linked worktree",
  );

  const apart = create(
    join(dir, "apart"),
    `--separate-git-dir=${join(dir, "store")}`,
  );
  git(apart, "worktree", "add", "-q", join(dir, "wt-apart"));
  // git does not know ~/apart from here, so each path rule may be the one
  const rule = deny({ paths: ["~/apart"] });
  assert.ok(refusal(rule, "codex", join(dir, "wt-apart")), "separate");
  assert.equal(refusal(rule, "claude", join(dir, "wt-apart")), undefined);
  assert.ok(refusal(rule, "codex", apart));

  const bare = join(dir, "bare");
  git(dir, "clone", "-q", "--bare", lib, bare);
  git(bare, "worktree", "add", "-q", join(dir, "wt-bare"));
  assert.equal(refusal(rule, "codex", join(dir, "wt-bare")), undefined);
  assert.ok(
    refusal(deny({ paths: ["~/bare"] }), "codex", join(dir, "wt-bare")),
  );
});

test("the names of providers are compared without their case", () => {
  const rule = { r: { paths: ["~/work"], deny: ["OpenAI"] } };
  assert.ok(refusal(rule, "codex"));
  const session = {
    profile: "p",
    backend: { ...resolveProfile(config({}), "unnamed", "locate").backend },
  };
  session.backend.provider = "Unknown";
  assert.match(
    refuseSession(config(rule), findRepository(repo), session)?.message ?? "",
    /nobody can tell/,
  );
});

test("a .git that links to nowhere is an error", () => {
  const lost = join(dir, "lost");
  mkdirSync(lost);
  symlinkSync(join(dir, "missing"), join(lost, ".git"));
  assert.throws(() => findRepository(lost), /git cannot read/);
});

test("a remote with an @ in its password or a port in brackets is read", () => {
  for (const url of [
    "https://user:p@ss@github.com/acme/app",
    "[git@github.com:22]:acme/app",
  ])
    assert.equal(normalizeRemote(url), "github.com/acme/app", url);
});

test("git never starts the file system monitor that a workspace names", () => {
  // no command used today starts it with git 2.43, so look at each call instead
  const bin = join(dir, "bin");
  const log = join(dir, "calls");
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\necho "$*" >> "${log}"\nexec "${real}" "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    findRepository(repo);
  } finally {
    process.env.PATH = PATH;
  }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(calls.length > 1);
  for (const call of calls)
    assert.match(call, /^-c core\.fsmonitor=false /, call);
});

test("a rule for a linked worktree alone does not replace the default", () => {
  const secret = create(join(dir, "secret"));
  mkdirSync(join(dir, "scratch"));
  const linked = join(dir, "scratch", "wt");
  git(secret, "worktree", "add", "-q", linked);
  const rules = {
    scratch: { paths: ["~/scratch"], allow: ["google", "openai"] },
    default: { deny: ["openai"] },
  };
  assert.equal(refusal(rules, "codex", secret)?.rule, "default");
  assert.equal(refusal(rules, "codex", linked)?.rule, "default");
  // rules that cover the worktree and the main repository together are enough
  const main = { paths: ["~/secret"], allow: ["openai"] };
  assert.equal(refusal({ ...rules, main }, "codex", linked), undefined);
  // a rule for the main repository says nothing about where the worktree is
  assert.equal(
    refusal({ main, default: rules.default }, "codex", linked)?.rule,
    "default",
  );
});

test("a rule for a submodule replaces the default without its git directory", () => {
  const rules = (...paths: string[]) => ({
    open: { paths, allow: ["openai"] },
    default: { deny: ["openai"] },
  });
  const lib = create(join(dir, "part"));
  const sup = create(join(dir, "whole"));
  const local = ["-c", "protocol.file.allow=always", "submodule"];
  git(sup, ...local, "add", "-q", lib, "sub");
  git(sup, "commit", "-qm", "sub");
  const sub = join(sup, "sub");
  assert.equal(refusal(rules("~/whole/sub"), "codex", sub), undefined);
  // the files of a submodule in a linked worktree also belong to the main one
  const second = join(dir, "wt-whole");
  git(sup, "worktree", "add", "-q", second);
  git(second, ...local, "update", "-q", "--init");
  const copy = join(second, "sub");
  assert.equal(refusal(rules("~/wt-whole"), "codex", copy)?.rule, "default");
  assert.equal(
    refusal(rules("~/wt-whole", "~/whole"), "codex", copy),
    undefined,
  );
  // and so do those of a worktree made from that submodule
  const third = join(dir, "wt-part");
  git(copy, "worktree", "add", "-q", third);
  assert.ok(refusal(deny({ paths: ["~/whole/sub"] }), "codex", third));
  assert.equal(
    refusal(rules("~/wt-whole", "~/wt-part"), "codex", third)?.rule,
    "default",
  );
  // also after the submodule is gone, when git no longer names the superproject
  rmSync(copy, { recursive: true });
  assert.equal(refusal(rules("~/wt-part"), "codex", third)?.rule, "default");
  assert.equal(
    refusal(rules("~/wt-whole", "~/wt-part"), "codex", third),
    undefined,
  );
});

test("no path rule replaces the default when the main repository is unknown", () => {
  const apart = create(
    join(dir, "apart2"),
    `--separate-git-dir=${join(dir, "store2")}`,
  );
  const linked = join(dir, "wt-apart2");
  git(apart, "worktree", "add", "-q", linked);
  const rules = {
    open: { paths: ["~/wt-apart2", "~/store2"], allow: ["openai"] },
    default: { deny: ["openai"] },
  };
  assert.equal(refusal(rules, "codex", linked)?.rule, "default");
  // the working tree itself is known, wherever its git directory is
  const own = { ...rules, open: { paths: ["~/apart2"], allow: ["openai"] } };
  assert.equal(refusal(own, "codex", apart), undefined);
});

test("a link with .. after another link leads where the kernel says", () => {
  const app = create(join(dir, "dots", "app"));
  const target = create(join(dir, "dots", "hidden"));
  mkdirSync(join(app, "hidden"));
  symlinkSync(".", join(app, "b"));
  symlinkSync("b/../hidden", join(app, "p"));
  const found = findRepository(join(app, "p"));
  assert.ok(found.paths.includes(target), found.paths.join());
  assert.ok(
    refusal(deny({ paths: ["~/dots/hidden"] }), "codex", join(app, "p")),
  );
});
