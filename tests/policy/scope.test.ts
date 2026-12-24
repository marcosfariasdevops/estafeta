import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, test } from "node:test";
import { findRepositories, type Scope } from "../../src/policy/scope.ts";

let dir: string;
let app: string;
const saved = { ...process.env };

function git(cwd: string, ...args: string[]) {
  const settings = [
    "user.name=t",
    "user.email=t@e",
    "protocol.file.allow=always",
  ];
  execFileSync("git", [...settings.flatMap((s) => ["-c", s]), ...args], {
    cwd,
    stdio: "pipe",
  });
}
function create(path: string, ...args: string[]) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", ...args);
  if (!args.length) {
    writeFileSync(join(path, "f"), "f");
    git(path, "add", "f");
    git(path, "commit", "-qm", "f");
  }
  return path;
}

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  for (const name of Object.keys(process.env))
    if (name.startsWith("GIT_")) delete process.env[name];
  process.env.HOME = dir;
  const lib = create(join(dir, "lib"));
  app = create(join(dir, "app"));
  git(app, "submodule", "add", "-q", lib, "libs/sub");
  writeFileSync(join(app, ".gitignore"), "/cache/\n/dist/\n");
  git(app, "add", ".");
  git(app, "commit", "-qm", "sub");
  create(join(app, "deep", "er", "clone"));
  create(join(app, "deep", "er", "clone", "inner"));
  create(join(app, "cache", "ignored"));
  create(join(app, "bare.git"), "--bare");
  mkdirSync(join(app, "src"));
  symlinkSync(lib, join(app, "src", "link"));
});
after(() => {
  for (const name of Object.keys(process.env))
    if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  rmSync(dir, { recursive: true, force: true });
});

const found = (change: Partial<Scope> = {}, cwd = app) =>
  findRepositories({ cwd, history: false, ...change })
    .map(({ path }) => relative(app, path) || ".")
    .sort();

test("every repository in the scope is found, and no ignored one", () => {
  assert.deepEqual(found(), [
    ".",
    "bare.git",
    "deep/er/clone",
    "deep/er/clone/inner",
    "libs/sub",
  ]);
});

test("the workspace is the first one", () => {
  const [first] = findRepositories({ cwd: app, history: false });
  assert.equal(first?.path, app);
});

test("only what the contract shows is searched", () => {
  assert.deepEqual(found({ read: ["src"] }), ["."]);
  assert.deepEqual(found({ read: ["src"], write: ["libs"] }), [
    ".",
    "libs/sub",
  ]);
  assert.deepEqual(found({ read: ["src"], scratch: ["libs"] }), [
    ".",
    "libs/sub",
  ]);
  assert.deepEqual(found({ deny: ["deep/er", "bare.git", "libs"] }), ["."]);
  assert.deepEqual(found({ read: ["missing/x"] }), ["."]);
});

test("a path inside a nested repository belongs to it", () => {
  assert.deepEqual(found({ read: ["libs/sub/f"] }), [".", "libs/sub"]);
  assert.deepEqual(found({ read: ["src"], write: ["libs/sub/new/file"] }), [
    ".",
    "libs/sub",
  ]);
  // also when git ignores the way to it
  assert.deepEqual(found({ read: ["cache/ignored/f"] }), [
    ".",
    "cache/ignored",
  ]);
  assert.deepEqual(found({ read: [".", "cache"] }).at(2), "cache/ignored");
});

test("a named link counts with the repository that it leads to", () => {
  const lib = relative(app, join(dir, "lib"));
  assert.deepEqual(found({ read: ["src/link"] }), [".", lib]);
  assert.deepEqual(found({ read: ["src/link/f"] }), [".", lib]);
});

test("clones in a workspace that is no repository are found", () => {
  const plain = join(dir, "plain");
  create(join(plain, "one"));
  assert.deepEqual(
    findRepositories({ cwd: plain, history: false }).map(({ path }) => path),
    [plain, join(plain, "one")],
  );
});

test("a nested repository keeps the path of a link to the workspace", () => {
  const link = join(dir, "way");
  symlinkSync(app, link);
  const sub = findRepositories({ cwd: link, history: false }).find(
    ({ path }) => path === join(app, "libs", "sub"),
  );
  assert.ok(sub?.repository.aliases.includes(join(link, "libs", "sub")));
});

test("the history of a submodule counts when it is not checked out", () => {
  const copy = join(dir, "copy");
  git(dir, "clone", "-q", "--recurse-submodules", app, copy);
  git(copy, "submodule", "--quiet", "deinit", "-f", "libs/sub");
  const all = (history: boolean) =>
    findRepositories({ cwd: copy, history }).map(({ path }) => path);
  assert.deepEqual(all(false), [copy]);
  assert.deepEqual(all(true), [copy, join(copy, ".git/modules/libs/sub")]);
});

test("what cannot be read is an error that names it", () => {
  const cwd = create(join(dir, "broken"));
  mkdirSync(join(cwd, "sub"));
  writeFileSync(join(cwd, "sub", ".git"), "gitdir: /nowhere\n");
  assert.throws(() => found({}, cwd), /broken\/sub/);
  assert.deepEqual(found({ deny: ["sub"] }, cwd).length, 1);
});

test("a directory that cannot be read is an error, unless it is denied", {
  skip: process.getuid?.() === 0 && "root can read every directory",
}, () => {
  const cwd = create(join(dir, "closed"));
  mkdirSync(join(cwd, "data"));
  chmodSync(join(cwd, "data"), 0);
  try {
    assert.throws(() => found({}, cwd), /closed\/data \(EACCES\)/);
    assert.equal(found({ deny: ["data"] }, cwd).length, 1);
  } finally {
    chmodSync(join(cwd, "data"), 0o700);
  }
});

test("a list of ignored files may be long", () => {
  const cwd = create(join(dir, "long"));
  writeFileSync(join(cwd, ".gitignore"), "*.log\n");
  writeFileSync(join(cwd, "keep"), "");
  git(cwd, "add", ".");
  for (let i = 0; i < 6000; i++)
    writeFileSync(join(cwd, `${"n".repeat(200)}${i}.log`), "");
  assert.equal(found({}, cwd).length, 1);
});
