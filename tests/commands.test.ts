import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import { check } from "../src/validation.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "bin/estafeta.js");
let dir: string;
let config: string;

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  config = join(dir, ".config/estafeta/profiles.toml");
  mkdirSync(join(dir, ".config/estafeta"), { recursive: true });
  mkdirSync(join(dir, "work"));
  mkdirSync(join(dir, "other"));
  copyFileSync(join(root, "examples/profiles.toml"), config);
});
after(() => rmSync(dir, { recursive: true }));

/** Runs the built CLI with a home of its own. */
function estafeta(args: string[], { cwd = "other", env = {} } = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: join(dir, cwd),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, ...env },
  });
}
function contract(name: string, change = "", kind = "implement"): string {
  const file = join(dir, name);
  const fields =
    kind === "implement"
      ? 'write = ["src"]\ncheck = "true"\ncommit = "fix: x"'
      : 'targets = ["src"]\ntopic = "x"';
  writeFileSync(
    file,
    `version = 1\nkind = "${kind}"\nid = "x"\nbrief = "x"\n${fields}\n${change}\n`,
  );
  return file;
}

test("validate accepts the examples and names each file", () => {
  const good = contract("good.toml", 'profile = "daily"');
  const run = estafeta(["validate", good]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${config}: valid\n${good}: valid\n`);
  assert.equal(estafeta(["validate"]).status, 0);
});

test("validate prints one line per problem and exits 2", () => {
  const cases: [string, RegExp][] = [
    ['profile = "nobody"', /: profile: nobody does not exist; known .*daily/],
    ['profile = "daily"\ndepends_on = ["a"]', /: depends_on: is not supported/],
    ['profile = "daily"\nreview_profile = "x"', /: review_profile: x does not/],
    [
      'profile = "daily-api"\non_fail = "next-profile"',
      /: on_fail: "next-profile" needs a fallback, and daily-api has none/,
    ],
    ['profile = "daily"\ncwd = "/no/such/place"', /: cwd: ENOENT/],
    ['profile = "daily"\nread = ["../x"]', /: read\[0\]: must be a path/],
  ];
  for (const [change, message] of cases) {
    const file = contract("bad.toml", change);
    const run = estafeta(["validate", file]);
    assert.equal(run.status, 2, change);
    assert.equal(run.stderr.split("\n").length, 2, run.stderr);
    assert.ok(run.stderr.startsWith(`${file}: `), run.stderr);
    assert.match(run.stderr, message);
  }
});

test("validate applies the privacy rules of the workspace", () => {
  const file = contract("private.toml", 'profile = "daily"', "locate");
  assert.equal(estafeta(["validate", file]).status, 0);
  const run = estafeta(["validate", file], { cwd: "work" });
  assert.equal(run.status, 2);
  assert.match(
    run.stderr,
    /: profile: .*sends code to opencode.*privacy\.work/,
  );
});

test("validate judges a workspace by the link that leads to it", () => {
  mkdirSync(join(dir, "disk"));
  symlinkSync(join(dir, "disk"), join(dir, "work", "linked"));
  const cwd = `cwd = "${join(dir, "work", "linked")}"`;
  const file = contract("link.toml", `profile = "daily"\n${cwd}`, "locate");
  const run = estafeta(["validate", file]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /privacy\.work/);
});

test("validate warns about a rule for a path that does not exist", () => {
  const file = join(dir, "typo.toml");
  writeFileSync(
    file,
    'version = 1\n[privacy.a]\npaths = ["~/work/*", "~/wrok/*"]\ndeny = ["openai"]\n',
  );
  const env = { ESTAFETA_CONFIG: file };
  const run = estafeta(["validate"], { env });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, `${file}: valid\n`);
  assert.match(
    run.stderr,
    /: warning: privacy\.a\.paths\[1\]: .*\/wrok does not/,
  );
  const json = JSON.parse(estafeta(["validate", "--json"], { env }).stdout);
  assert.deepEqual(check("cli-validate", json, { trusted: true }), []);
  assert.equal(json.files[0].warnings.length, 1);
});

test("validate reports a missing or broken configuration", () => {
  const file = join(dir, "none.toml");
  const good = contract("good.toml", 'profile = "daily"');
  const missing = estafeta(["validate", good], {
    env: { ESTAFETA_CONFIG: file },
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, new RegExp(`^${file}: ENOENT`));
  writeFileSync(file, "version = 1\nprofile = 1");
  const broken = estafeta(["validate"], { env: { ESTAFETA_CONFIG: file } });
  assert.match(broken.stderr, /none\.toml: profile: unknown field/);
  rmSync(file);
});

test("validate --json matches its schema and keeps the exit code", () => {
  const bad = contract("bad.toml", 'profile = "nobody"');
  const run = estafeta(["validate", "--json", bad]);
  assert.equal(run.status, 2);
  assert.equal(run.stderr, "");
  const report = JSON.parse(run.stdout);
  assert.deepEqual(check("cli-validate", report, { trusted: true }), []);
  assert.deepEqual(
    report.files.map(({ valid }: { valid: boolean }) => valid),
    [true, false],
  );
  assert.equal(report.files[1].problems[0].key, "profile");
});

test("profiles lists each profile and marks the ones that cost money", () => {
  const run = estafeta(["profiles"]);
  assert.equal(run.status, 0, run.stderr);
  const row = (name: string) =>
    run.stdout.split("\n").find((text) => text.startsWith(`${name} `)) ?? "";
  assert.match(row("daily"), /deepseek-harness .* go +flat +ponytail/);
  assert.doesNotMatch(row("daily"), /allow-metered/);
  assert.match(row("daily-api"), /metered .*needs --allow-metered/);
  assert.match(
    estafeta(["profiles"], { cwd: "work" }).stdout,
    /daily .*forbidden here by privacy\.work/,
  );
});

test("profiles --json matches its schema", () => {
  const run = estafeta(["profiles", "--json"], { cwd: "work" });
  const list = JSON.parse(run.stdout);
  assert.deepEqual(check("cli-profiles", list, { trusted: true }), []);
  const [daily] = list.profiles;
  assert.equal(daily.forbidden_here, "work");
  assert.deepEqual(daily.tiers, ["fast-reader"]);
  assert.deepEqual(daily.fallbacks, ["daily-api"]);
  assert.deepEqual(daily.skills.implement.active, ["ponytail"]);
  assert.deepEqual(daily.skills.locate.active, []);
});

test("a wrong command line is a usage error", () => {
  for (const args of [["profiles", "x"], ["nope"], ["validate", "--nope"]]) {
    const run = estafeta(args);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^estafeta: /);
  }
});
