import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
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
  const rule = { r: { paths: [`/${"*a".repeat(60)}b`], deny: ["openai"] } };
  const repository = { paths: [`/${"a".repeat(300)}`], remotes: [] };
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
  ])
    assert.equal(normalizeRemote(url), "github.com/acme/app", url);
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
  refused({ default: { paths: ["/x"], deny: ["openai"] } }, /every repository/);
});
