import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    put("bad.toml", "kind = "),
    put("contract.yaml", "kind: locate"),
    join(dir, "missing.toml"),
  ])
    assert.throws(
      () => loadContract(file, "/repo"),
      (error) =>
        error instanceof InputError &&
        error.message.startsWith(`${file}: `) &&
        !error.message.includes("\n"),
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
  for (const key of ["allow_metered", "billing", "allow", "providers"])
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
    "",
  ]) {
    refused({ ...implement, write: [path] }, "write[0]", /relative/);
    refused({ ...locate, read: [path] }, "read[0]", /relative/);
    refused({ ...locate, deny: ["docs", path] }, "deny[1]", /relative/);
  }
  for (const path of ["../x", "/etc/*", ".git/**", "**/.git/config"])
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

test("estafeta's own state cannot be part of the scope", () => {
  const state = /estafeta's own state/;
  refused({ ...locate, deny: ["config"] }, "read", state, "/");
  refused({ ...locate, deny: ["config"], cwd: "/" }, "read", state);
  refused(
    { ...locate, read: ["state/estafeta/ledger"] },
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
