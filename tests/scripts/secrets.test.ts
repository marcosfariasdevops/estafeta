import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "estafeta-secrets-"));
after(() => rmSync(root, { recursive: true }));
let count = 0;

/** Made at run time, so that no scanner finds a key in this file. */
const random = (length: number) =>
  randomBytes(length * 2)
    .toString("base64")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, length);
const keys = {
  anthropic: `${"sk"}-ant-api03-${random(40)}-${random(52)}AA`,
  openai: `${"sk"}-proj-${random(40)}_${random(20)}`,
  "old openai": `${"sk"}-${random(48)}`,
  github: `${"github"}_pat_${random(22)}_${random(59)}`,
  "github token": `${"gh"}p_${random(36)}`,
  google: `${"AI"}za${random(35)}`,
  opencode: `${"oc"}_sk_${random(40)}`,
};

/** A repository with the script and one commit, tagged `base`. */
function repository() {
  const cwd = join(root, String(++count));
  mkdirSync(join(cwd, "scripts/check"), { recursive: true });
  copyFileSync(
    "scripts/check/secrets.sh",
    join(cwd, "scripts/check/secrets.sh"),
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@e", ...args],
      { cwd, stdio: "pipe" },
    );
  const commit = (text: string | Buffer, message = "x") => {
    writeFileSync(join(cwd, "file"), text);
    git("add", "file");
    git("commit", "-qm", message);
  };
  git("init", "-q", "-b", "main");
  commit("one\n");
  git("tag", "base");
  return { cwd, git, commit };
}

/** A gitleaks that finds nothing, and says how it was called. */
const quiet = join(root, "quiet");
mkdirSync(quiet);
writeFileSync(join(quiet, "gitleaks"), '#!/bin/sh\necho "gitleaks $*"\n');
chmodSync(join(quiet, "gitleaks"), 0o755);
/** The programs that the script needs, and no gitleaks. */
const plain = "/usr/bin:/bin";

function scan(cwd: string, target = "base..HEAD", path = plain, env = {}) {
  return spawnSync("sh", ["scripts/check/secrets.sh", target], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: path, HOME: root, ...env },
  });
}

test("a key of each format is found, with and without gitleaks", () => {
  for (const [name, key] of Object.entries(keys)) {
    const { cwd, commit } = repository();
    commit(`one\nkey: "${key}"\n`);
    for (const path of [plain, `${quiet}:${plain}`]) {
      const { status, stdout, stderr } = scan(cwd, "base..HEAD", path);
      assert.equal(status, 1, name);
      assert.match(stderr, /possible secret in [0-9a-f]{7,}: file/);
      // the log of the CI is public
      assert.ok(!`${stdout}${stderr}`.includes(key), name);
    }
  }
});

test("a key that a later commit removes is found", () => {
  const { cwd, commit } = repository();
  commit(`${keys.anthropic}\n`);
  commit("clean\n");
  assert.equal(scan(cwd).status, 1);
  // what was there before the range is not of this change
  assert.equal(scan(cwd, "HEAD~1..HEAD").status, 0);
});

test("a key that only a merge has is found, also in a binary file", () => {
  for (const content of [
    `side\n${keys.google}\n`,
    Buffer.concat([Buffer.from([0, 255, 10]), Buffer.from(keys.google)]),
  ]) {
    const { cwd, git, commit } = repository();
    git("checkout", "-qb", "side");
    commit("side\n");
    git("checkout", "-q", "main");
    writeFileSync(join(cwd, "other"), "other\n");
    git("add", "other");
    git("commit", "-qm", "other");
    git("merge", "-q", "--no-commit", "side");
    commit(content, "merge");
    assert.equal(scan(cwd).status, 1);
  }
});

test("a key in a commit message is found", () => {
  const { cwd, commit } = repository();
  commit("clean\n", `fix: x\n\nused ${keys.github} for it`);
  const { status, stderr } = scan(cwd);
  assert.equal(status, 1);
  assert.match(stderr, /possible secret in the message of [0-9a-f]{7,}/);
  assert.ok(!stderr.includes(keys.github));
});

test("the colors of the user do not hide a key", () => {
  const { cwd, git, commit } = repository();
  git("config", "color.ui", "always");
  commit(`${keys.openai}\n`);
  assert.equal(scan(cwd).status, 1);
  writeFileSync(join(cwd, "file"), `${keys.anthropic}\n`);
  git("add", "file");
  assert.equal(scan(cwd, "--staged").status, 1);
});

test("a key is found in a binary file, after plus signs and in a staged change", () => {
  const { cwd, git, commit } = repository();
  commit(Buffer.concat([Buffer.from([0, 255, 10]), Buffer.from(keys.github)]));
  assert.equal(scan(cwd).status, 1);
  const other = repository();
  other.commit(`++ ${keys.openai}\n`);
  assert.equal(scan(other.cwd).status, 1);
  commit("clean\n");
  assert.equal(scan(cwd, "--staged").status, 0);
  writeFileSync(join(cwd, "file"), `clean\n${keys.opencode}\n`);
  git("add", "file");
  const staged = scan(cwd, "--staged");
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /possible secret in the staged change/);
});

test("ordinary text is no key", () => {
  const { cwd, commit } = repository();
  commit(
    "risk-of-something-that-has-a-long-name-here\ntask-1234567890-abcdefghij-klm\nsk-ant-\nAIza\n",
  );
  const { status, stderr } = scan(cwd);
  assert.equal(status, 0, stderr);
});

test("a range that git does not know is an error", () => {
  assert.notEqual(scan(repository().cwd, "nowhere..HEAD").status, 0);
});

test("gitleaks reads the range too, and its answer counts", () => {
  const { cwd, commit } = repository();
  commit("clean\n");
  const { status, stdout } = scan(cwd, "base..HEAD", `${quiet}:${plain}`);
  assert.equal(status, 0);
  assert.match(stdout, /gitleaks git .*--log-opts=.*base\.\.HEAD/);
  const loud = join(root, "loud");
  mkdirSync(loud, { recursive: true });
  writeFileSync(join(loud, "gitleaks"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(loud, "gitleaks"), 0o755);
  for (const target of ["base..HEAD", "--staged"])
    assert.equal(scan(cwd, target, `${loud}:${plain}`).status, 1, target);
});

test("gitleaks gets the output of git without colors, and the caller's settings", () => {
  const { cwd, git, commit } = repository();
  commit("clean\n");
  git("config", "color.diff", "always");
  const asks = join(root, "asks");
  mkdirSync(asks);
  writeFileSync(
    join(asks, "gitleaks"),
    "#!/bin/sh\ngit config color.diff\ngit config caller.setting\n",
  );
  chmodSync(join(asks, "gitleaks"), 0o755);
  const { status, stdout } = scan(cwd, "base..HEAD", `${asks}:${plain}`, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "caller.setting",
    GIT_CONFIG_VALUE_0: "kept",
  });
  assert.equal(stdout, "false\nkept\n");
  assert.equal(status, 0);
});
