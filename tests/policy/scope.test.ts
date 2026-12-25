import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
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
    const own = join(create(join(cwd, "sub")), ".git");
    chmodSync(own, 0);
    assert.throws(
      () => found({ deny: ["data"] }, cwd),
      /git cannot read .*closed\/sub.*deny/,
    );
    chmodSync(own, 0o700);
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

test("a repository cannot make git call a server", async () => {
  // another process, because git blocks this one
  const calls = join(dir, "requests");
  writeFileSync(calls, "");
  const code = `require("node:http").createServer((request, response) => {
    require("node:fs").appendFileSync(${JSON.stringify(calls)}, request.url);
    response.writeHead(404).end();
  }).listen(0, "127.0.0.1", function () { console.log(this.address().port); })`;
  const server = spawn(process.execPath, ["-e", code]);
  try {
    const [port] = await once(server.stdout, "data");
    const cwd = create(join(dir, "calls"));
    const sub = create(join(cwd, "sub"));
    mkdirSync(join(sub, "far"));
    writeFileSync(join(sub, "far", "g"), "g");
    git(sub, "add", ".");
    git(sub, "commit", "-qm", "far");
    git(sub, "sparse-checkout", "init", "--cone", "--sparse-index");
    // to tell whether this one is tracked, git needs an object that is missing
    mkdirSync(join(sub, "far"), { recursive: true });
    writeFileSync(join(sub, "far", "new"), "");
    const tree = execFileSync("git", ["rev-parse", "HEAD:far"], { cwd: sub })
      .toString()
      .trim();
    rmSync(join(sub, ".git/objects", tree.slice(0, 2), tree.slice(2)));
    for (const [key, value] of [
      ["core.repositoryFormatVersion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `http://127.0.0.1:${String(port).trim()}/x`],
      ["http.proxy", ""],
    ] as const)
      git(sub, "config", key, value);
    assert.equal(found({}, cwd).length, 2);
    assert.equal(readFileSync(calls, "utf8"), "");
  } finally {
    server.kill();
  }
});

test("a nested repository that git does not accept is not taken for its parent", () => {
  const cwd = create(join(dir, "half"));
  const at = (name: string) => join(cwd, "sub", ".git", name);
  const breaks: [string, () => void][] = [
    ["empty HEAD", () => writeFileSync(at("HEAD"), "")],
    ["no HEAD", () => rmSync(at("HEAD"))],
    ["no refs", () => rmSync(at("refs"), { recursive: true })],
    [
      "a link to nowhere",
      () => {
        rmSync(join(cwd, "sub", ".git"), { recursive: true });
        symlinkSync("/nowhere", join(cwd, "sub", ".git"));
      },
    ],
  ];
  for (const [name, spoil] of breaks) {
    create(join(cwd, "sub"));
    spoil();
    for (const read of [["."], ["sub/f"]])
      assert.throws(() => found({ read }, cwd), /half\/sub.*deny/, name);
    assert.equal(found({ deny: ["sub"] }, cwd).length, 1);
    rmSync(join(cwd, "sub"), { recursive: true });
  }
  // an empty one is nothing for git, and the files are of the parent
  mkdirSync(join(cwd, "sub", ".git"), { recursive: true });
  assert.equal(found({}, cwd).length, 1);
  // also in a bare repository
  rmSync(join(cwd, "sub"), { recursive: true });
  create(join(cwd, "sub"), "--bare");
  mkdirSync(join(cwd, "sub", ".git"));
  assert.equal(found({}, cwd).length, 2);
  assert.equal(found({ read: ["sub/refs"] }, cwd).length, 2);
  // and one that git does not accept
  rmSync(join(cwd, "sub", "HEAD"));
  assert.throws(() => found({}, cwd), /half\/sub.*deny/);
});

test("source directories with the names of a repository are no repository", () => {
  const cwd = create(join(dir, "names"));
  for (const name of ["objects", "refs", "api"])
    mkdirSync(join(cwd, "src", name), { recursive: true });
  mkdirSync(join(cwd, "files"));
  for (const name of ["objects", "refs"])
    writeFileSync(join(cwd, "files", name), "");
  for (const read of [["."], ["src/api"], ["files/refs"]])
    assert.equal(found({ read }, cwd).length, 1, read[0]);
  assert.equal(found({ history: true }, cwd).length, 1);
  // a path below a file is not there
  assert.equal(found({ read: ["files/refs/x"] }, cwd).length, 1);
});

test("a path inside a bare repository belongs to it", () => {
  assert.deepEqual(found({ read: ["bare.git/objects"] }), [".", "bare.git"]);
  assert.deepEqual(found({ read: ["src"], write: ["bare.git/refs/x"] }), [
    ".",
    "bare.git",
  ]);
});

test("the search leaves out what the jail never has", () => {
  const cwd = create(join(dir, "own"));
  create(join(cwd, ".claude", "worktrees", "a"));
  create(join(cwd, "deep", ".agents", "skill"));
  assert.equal(found({}, cwd).length, 1);
});

test("with the history, every repository in .git counts", () => {
  const cwd = create(join(dir, "stored"));
  const lib = create(join(dir, "stored-lib"));
  git(lib, "submodule", "add", "-q", join(dir, "lib"), "inner");
  git(lib, "commit", "-qm", "inner");
  git(cwd, "submodule", "add", "-q", lib, "sub");
  git(cwd, "submodule", "--quiet", "update", "--init", "--recursive");
  git(cwd, "commit", "-qm", "sub");
  create(join(cwd, ".git", "tool", "clone"));
  git(cwd, "worktree", "add", "-q", join(dir, "other-tree"));
  const tree = join(dir, "other-tree");
  git(tree, "submodule", "--quiet", "update", "--init");
  const all = () => {
    const parts = findRepositories({ cwd, history: true });
    for (const { repository } of parts.slice(1))
      assert.ok(repository.remotes.length || repository.places.length);
    return parts.map(({ path }) => relative(cwd, path)).sort();
  };
  const inGit = [
    ".git/modules/sub",
    ".git/modules/sub/modules/inner",
    ".git/tool/clone",
    ".git/worktrees/other-tree/modules/sub",
  ];
  assert.deepEqual(all(), ["", ...inGit, "sub", "sub/inner"]);
  // git still knows where the files were, and they are gone
  git(cwd, "rm", "-qf", "sub");
  rmSync(tree, { recursive: true });
  assert.deepEqual(all(), ["", ...inGit]);
  const [module] = findRepositories({ cwd, history: true }).filter(({ path }) =>
    path.endsWith("modules/sub"),
  );
  assert.deepEqual(module?.repository.remotes, [lib.toLowerCase()]);
  assert.ok(module?.repository.paths.includes(join(cwd, "sub")));
  // what it had before counts too: a clone keeps where its history came from
  rmSync(join(cwd, ".git", "modules", "sub", "HEAD"));
  assert.throws(
    () => findRepositories({ cwd, history: true }),
    /modules\/sub.*repair or remove it$/,
  );
});

test("a rule for the link to a directory applies to what is behind it", () => {
  const [, part] = findRepositories({
    cwd: app,
    history: false,
    read: ["src/link"],
  });
  assert.ok(part?.repository.aliases.includes(join(app, "src", "link")));
});

test("a link to a file counts with the repository of the file", () => {
  const cwd = create(join(dir, "to-file"));
  symlinkSync(join(dir, "lib", "f"), join(cwd, "g"));
  assert.deepEqual(
    findRepositories({ cwd, history: false, read: ["g"] }).map(
      ({ path }) => path,
    ),
    [cwd, join(dir, "lib")],
  );
});

test("a path below a denied one is not looked at", () => {
  assert.deepEqual(found({ read: ["libs/sub/f"], deny: ["libs"] }), ["."]);
});

test("a directory whose name is not UTF-8 is an error", () => {
  const cwd = create(join(dir, "bytes"));
  const name = Buffer.concat([Buffer.from(`${cwd}/z`), Buffer.from([0xff])]);
  mkdirSync(name);
  assert.throws(() => found({}, cwd), /bytes: .*not UTF-8/);
  rmSync(name, { recursive: true });
  mkdirSync(join(cwd, "z\ufffd"));
  assert.equal(found({}, cwd).length, 1);
});

test("the way out of an error is one that the contract allows", () => {
  const cwd = join(dir, "broken");
  assert.throws(() => found({}, cwd), /deny/);
  assert.throws(
    () => found({ history: true }, cwd),
    (error: Error) => !/deny/.test(error.message),
  );
});
