import assert from "node:assert/strict";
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
import { fileURLToPath } from "node:url";
import {
  loadContract,
  validateContract,
} from "../../src/contracts/contract.ts";
import { InputError } from "../../src/validation.ts";

const example = (name: string) =>
  fileURLToPath(new URL(`../../examples/${name}`, import.meta.url));
const locate = {
  version: 1,
  kind: "locate",
  id: "find",
  profile: "fast",
  brief: "Find it.",
  targets: ["src"],
  topic: "retries",
};
const implement = {
  version: 1,
  kind: "implement",
  id: "fix",
  profile: "daily",
  brief: "Fix it.",
  write: ["src"],
  check: "pnpm test",
  commit: "fix: stop",
};

let dir: string;
const saved = { ...process.env };
before(() => {
  dir = mkdtempSync(join(tmpdir(), "estafeta-"));
  process.env.XDG_STATE_HOME = "/state";
  process.env.XDG_CONFIG_HOME = "/config";
  process.env.ESTAFETA_CONFIG = "/config/profiles.toml";
});
after(() => {
  rmSync(dir, { recursive: true });
  process.env = saved;
});

/** The problems of a contract, as `key: message`. */
function problems(value: unknown, cwd = "/repo"): string[] {
  try {
    validateContract(value, "c.toml", cwd);
  } catch (error) {
    assert.ok(error instanceof InputError);
    return error.problems.map(({ key, message }) => `${key}: ${message}`);
  }
  return [];
}
/** Expects exactly one problem, at this key. */
function refused(value: unknown, key: string, message: RegExp, cwd?: string) {
  const found = problems(value, cwd);
  assert.equal(found.length, 1, found.join("\n") || "accepted");
  assert.ok(found[0]?.startsWith(`${key}: `), found[0]);
  assert.match(found[0] ?? "", message);
}

test("the examples are valid and get their defaults", () => {
  const found = loadContract(example("locate.toml"), "/repo");
  assert.equal(found.kind, "locate");
  assert.equal(found.timeout, 1800);
  assert.equal(found.history, false);
  const change = loadContract(example("implement.toml"), "/repo");
  assert.equal(change.kind === "implement" && change.review, "always");
  assert.deepEqual(problems(locate), []);
  assert.deepEqual(problems(implement), []);
});

test("validation does not change its input", () => {
  const input = structuredClone(implement);
  assert.equal(validateContract(input, "c", "/repo").timeout, 1800);
  assert.deepEqual(input, implement);
});

test("JSON is accepted too, and a broken or unknown file is refused by name", () => {
  const put = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const good = put("good.json", JSON.stringify(locate));
  assert.equal(loadContract(good, "/repo").id, "find");
  for (const file of [
    put("bad.json", "{"),
    put("lines.json", "{\n  \x1b[2J: 1\n}"),
    put("bad.toml", "kind = "),
    put("contract.yaml", "kind: locate"),
    join(dir, "missing.toml"),
  ])
    assert.throws(
      () => loadContract(file, "/repo"),
      (error) =>
        error instanceof InputError &&
        error.message.startsWith(`${file}: `) &&
        !/\p{Cc}/u.test(error.message),
    );
});

test("a missing, unknown or misplaced field is refused", () => {
  const { brief: _, ...noBrief } = locate;
  refused(noBrief, "brief", /is required/);
  refused({ ...locate, brief: " \n" }, "brief", /visible character/);
  refused({ ...locate, write: ["src"] }, "write", /unknown field/);
  refused({ ...locate, kind: "review" }, "kind", /locate, implement/);
  refused({ ...locate, version: 2 }, "version", /must be 1/);
  refused([], "", /object/);
  refused(null, "", /object/);
  refused({ ...implement, depends_on: ["a"] }, "depends_on", /not supported/);
  refused({ ...implement, check: "a\nb" }, "check", /one line/);
  refused({ ...implement, commit: "fix: a\n\nbody" }, "commit", /one line/);
});

test("a contract cannot grant itself billing or privacy", () => {
  for (const key of [
    "allow_metered",
    "billing",
    "allow",
    "privacy",
    "providers",
  ])
    refused({ ...implement, [key]: true }, key, /unknown field/);
});

test("a path outside the workspace, in .git or with a wildcard is refused", () => {
  for (const path of [
    "..",
    "../x",
    "src/../../x",
    "src/..",
    "/etc",
    "~/x",
    ".git",
    ".git/hooks",
    "sub/.git/config",
    "./src",
    "src/./a",
    "src/.",
    "src//a",
    "src/*.ts",
    "a\nb",
    "a\u{2028}/../../.git/hooks",
    "a\u{2029}/../x",
    "\u{2028}/../x",
    "",
  ]) {
    refused({ ...implement, write: [path] }, "write[0]", /relative/);
    refused({ ...locate, read: [path] }, "read[0]", /relative/);
    refused({ ...locate, deny: ["docs", path] }, "deny[1]", /relative/);
  }
  for (const path of [
    "../x",
    "/etc/*",
    ".git/**",
    "**/.git/config",
    "a\u{2028}/../x",
    "{..,x}/y",
    "{.git,x}/config",
    "@(.git)/config",
    "{a,@(..)}/x",
  ])
    refused({ ...locate, targets: [path] }, "targets[0]", /relative/);
});

test("an ordinary path with unusual characters is accepted", () => {
  for (const path of [
    "target/",
    ".github",
    ".gitignore",
    "app/[id]/page.tsx",
    "a..b",
    "...",
    "docs/ação.md",
  ])
    assert.deepEqual(problems({ ...implement, write: [path] }), [], path);
  assert.deepEqual(problems({ ...locate, read: ["."] }), []);
  assert.deepEqual(problems({ ...locate, targets: ["**/*.ts", "."] }), []);
});

test("fields that contradict each other are refused", () => {
  for (const key of ["write", "scratch"]) {
    refused({ ...implement, [key]: ["."] }, `${key}[0]`, /whole repository/);
    refused(
      { ...implement, [key]: ["lib/a"], deny: ["lib/"] },
      `${key}[0]`,
      /also in deny/,
    );
  }
  assert.deepEqual(problems({ ...implement, deny: ["src/secrets"] }), []);
  assert.deepEqual(problems({ ...locate, history: true }), []);
  assert.deepEqual(problems({ ...locate, history: true, read: ["."] }), []);
  refused({ ...locate, history: true, read: ["src"] }, "history", /whole/);
  refused({ ...locate, history: true, deny: ["x"] }, "history", /deny empty/);
});

test("a target must be readable", () => {
  const target = (path: string, more: object) => ({
    ...locate,
    targets: [path],
    ...more,
  });
  refused(target("docs/*.md", { read: ["src"] }), "targets[0]", /outside read/);
  refused(target("src/a/**", { deny: ["src/a"] }), "targets[0]", /in deny/);
  refused(
    target("state/estafeta/ledger/**", { read: ["docs"], cwd: "/" }),
    "targets[0]",
    /outside read/,
  );
  for (const path of ["**/*.ts", "src/a", "src/lib/*.ts", "src/[id]/x"])
    assert.deepEqual(
      problems(target(path, { read: ["src/lib", "src/a", "src/[id]"] })),
      [],
      path,
    );
});

test("a target without a wildcard cannot hold more than read", () => {
  for (const [read, target] of [
    ["src/lib", "src"],
    ["src/lib", "."],
    ["src/lib", "src/"],
    ["app/(marketing)/blog", "app/(marketing)"],
  ])
    refused(
      { ...locate, read: [read], targets: [target] },
      "targets[0]",
      /outside read/,
    );
  for (const target of ["app/(..)photo/**", "notes (copy).git"])
    assert.deepEqual(problems({ ...locate, targets: [target] }), [], target);
});

test("the default and the real directory of the configuration are protected", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  const saved = { ...process.env };
  try {
    mkdirSync(join(dir, "dotfiles"));
    mkdirSync(join(dir, "config", "estafeta"), { recursive: true });
    writeFileSync(join(dir, "dotfiles", "profiles.toml"), "version = 1");
    symlinkSync(
      join(dir, "dotfiles", "profiles.toml"),
      join(dir, "config", "estafeta", "profiles.toml"),
    );
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    delete process.env.ESTAFETA_CONFIG;
    const own = /estafeta's own configuration/;
    refused(
      { ...locate, read: ["dotfiles"], targets: ["dotfiles"] },
      "read[0]",
      own,
      dir,
    );
    // hiding the file is enough: the rest of the repository stays usable
    assert.deepEqual(
      problems(
        {
          ...locate,
          read: ["dotfiles"],
          targets: ["dotfiles"],
          deny: ["dotfiles/profiles.toml"],
        },
        dir,
      ),
      [],
    );
    // a link on the way could be replaced to lead to other rules
    mkdirSync(join(dir, "links"));
    symlinkSync(
      join(dir, "dotfiles", "profiles.toml"),
      join(dir, "links", "middle.toml"),
    );
    symlinkSync(join("..", "links", "middle.toml"), join(dir, "config", "l"));
    process.env.ESTAFETA_CONFIG = join(dir, "config", "l");
    refused(
      { ...locate, read: ["links"], targets: ["links"] },
      "read[0]",
      own,
      dir,
    );
    // the same for a link to a directory above the file
    mkdirSync(join(dir, "store"));
    symlinkSync(join(dir, "store"), join(dir, "links", "store"));
    symlinkSync(join(dir, "links", "store"), join(dir, "above"));
    process.env.ESTAFETA_CONFIG = join(dir, "above", "profiles.toml");
    refused(
      { ...locate, read: ["links"], targets: ["links"] },
      "read[0]",
      own,
      dir,
    );
    process.env.ESTAFETA_CONFIG = "/other/profiles.toml";
    refused(
      { ...locate, read: ["config"], targets: ["config"] },
      "read[0]",
      own,
      dir,
    );
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true });
  }
});

test("scratch cannot hold a write path, because it is never committed", () => {
  for (const scratch of ["src", "src/"])
    refused(
      { ...implement, write: ["src/a"], scratch: [scratch] },
      "scratch[0]",
      /never committed/,
    );
  assert.deepEqual(problems({ ...implement, scratch: ["src/dist"] }), []);
});

test("the workspace is filled in, and cannot be inside .git", () => {
  assert.equal(validateContract(locate, "c", "/repo/").cwd, "/repo");
  refused({ ...locate, cwd: "/repo/.git" }, "cwd", /\.git/);
  refused({ ...locate, cwd: "repo" }, "cwd", /absolute/);
});

test("a hostile value is refused with a short, clean message", () => {
  let deep: unknown = "x";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  refused({ ...locate, brief: deep }, "", /nested too deeply/);
  const [found = ""] = problems({ ...locate, ["\x1b[2J\n".repeat(1000)]: 1 });
  assert.ok(found.length < 400, String(found.length));
  assert.doesNotMatch(found, /\p{Cc}/u);
  const many = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [`x${i}`, 1]),
  );
  assert.throws(
    () => validateContract({ ...locate, ...many }),
    (error) =>
      error instanceof InputError &&
      error.message.split("\n").length === 21 &&
      error.message.endsWith("and 480 more"),
  );
});

test("estafeta's own state cannot be part of the scope", () => {
  const state = /estafeta's own state/;
  refused({ ...locate, deny: ["config"] }, "read", state, "/");
  refused({ ...locate, deny: ["config"], cwd: "/" }, "read", state);
  refused(
    { ...locate, read: ["state/estafeta/ledger"], targets: ["state/**"] },
    "read[0]",
    state,
    "/",
  );
  refused(
    { ...implement, read: ["src"], write: ["state"] },
    "write[0]",
    state,
    "/",
  );
  const own = ["state/estafeta", "config"];
  assert.deepEqual(problems({ ...locate, deny: own }, "/"), []);
  refused(
    { ...implement, read: ["src"], write: ["config/x"] },
    "write[0]",
    /estafeta's own configuration/,
    "/",
  );
  assert.deepEqual(problems({ ...locate, read: ["src"] }, "/"), []);
});
