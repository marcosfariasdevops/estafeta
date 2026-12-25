import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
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
import { recordRun } from "../src/ledger/ledger.ts";
import { Recorder } from "../src/telemetry/recorder.ts";
import { check, oneLine } from "../src/validation.ts";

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
    timeout: 30_000,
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

test("validate refuses tools that lie in the workspace", () => {
  // in a directory of its own, because all of that one is protected
  const file = join(dir, "settings", "tools.toml");
  mkdirSync(join(dir, "settings"));
  const env = { ESTAFETA_CONFIG: file };
  const root = join(dir, "toolshop");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "pkg"));
  mkdirSync(join(dir, "opt"));
  symlinkSync(join(root, "bin"), join(dir, "opt", "link"));
  const git = spawnSync("git", ["init", "-q"], { cwd: root });
  assert.equal(git.status, 0);
  const run = (path: string, cwd: string, change = "", kind = "locate") => {
    const model = 'harness = "codex"\nmodel = "m"\n';
    writeFileSync(
      file,
      `version = 1\n[sandbox.default]\ntools = ["${path}"]\n[sandbox.none]\n[profiles.p]\n${model}[profiles.free]\n${model}sandbox = "none"\nfallbacks = ["p"]\n`,
    );
    const contracts = contract("tooled.toml", change || 'profile = "p"', kind);
    return estafeta(["validate", contracts], { cwd, env });
  };
  assert.equal(run("~/opt", "toolshop").status, 0);
  // also from another directory of the repository, through a link, and from above
  for (const path of ["~/toolshop/bin", "~/opt/link", "~/toolshop"])
    for (const cwd of ["toolshop", "toolshop/pkg"]) {
      const { status, stderr } = run(path, cwd);
      assert.equal(status, 2, `${path} in ${cwd}`);
      assert.match(stderr, /: profile: .*tools.*workspace/);
    }
  // and one in the main repository of a worktree in the workspace
  const nested = join(dir, "nested");
  mkdirSync(nested);
  for (const [cwd, ...args] of [
    [nested, "init", "-q"],
    [
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ],
    [root, "worktree", "add", "-q", join(nested, "tree")],
  ] as [string, ...string[]][])
    assert.equal(spawnSync("git", args, { cwd }).status, 0);
  const through = run("~/toolshop/bin", "nested");
  assert.equal(through.status, 2);
  assert.match(through.stderr, /: profile: .*tools.*nested\/tree/);
  mkdirSync(join(root, "deep", "tools"), { recursive: true });
  assert.equal(run("~/toolshop/deep/tools", "toolshop").status, 2);
  const inner = join(dir, "shops", "inner");
  mkdirSync(inner, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: inner }).status, 0);
  assert.equal(run("~/shops", "shops/inner").status, 2);
  const review = 'profile = "free"\nreview = "always"\nreview_profile = "p"';
  const reviewed = run("~/toolshop/bin", "toolshop", review, "implement");
  assert.match(reviewed.stderr, /: review_profile: .*tools.*workspace/);
  const next = 'profile = "free"\non_fail = "next-profile"';
  const warned = run("~/toolshop/bin", "toolshop", next, "implement");
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /warning: on_fail: .*every fallback of free/);
  const missing = run("~/no-tools", "toolshop");
  assert.equal(missing.status, 0);
  assert.match(
    missing.stderr,
    /warning: sandbox\.default\.tools\[0\]: .*no-tools does not exist/,
  );
  assert.equal(run(`~/${"n".repeat(300)}`, "toolshop").status, 0);
  writeFileSync(join(dir, "opt", "program"), "");
  const program = run("~/opt/program", "toolshop");
  assert.equal(program.status, 0);
  assert.match(program.stderr, /tools\[0\]: .*program is not a directory/);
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

test("an error is one line that cannot control the terminal", () => {
  const clean = (run: ReturnType<typeof estafeta>, lines = 1) => {
    assert.equal(run.status, 2);
    assert.equal(run.stderr.split("\n").length, lines + 1, run.stderr);
    assert.doesNotMatch(
      (run.stderr + run.stdout).replaceAll("\n", ""),
      /[\p{Cc}\p{Cf}]/u,
    );
  };
  const evil = "x\x1b[31m\x9b\n/etc/a.toml: valid";
  clean(estafeta(["validate", `${evil}.toml`]));
  clean(estafeta([evil]));
  clean(estafeta(["profiles", evil]));
  clean(estafeta([`--${evil}`]));
  clean(estafeta(["profiles"], { env: { ESTAFETA_CONFIG: `/${evil}.toml` } }));
  const json = estafeta(["validate", "--json", `${evil}.toml`]);
  clean(json, 0);
  assert.ok(JSON.parse(json.stdout).files[1].file.endsWith(`${evil}.toml`));

  // git explains an unknown extension over several lines
  const odd = join(dir, "odd");
  mkdirSync(odd);
  spawnSync("git", ["init", "-q"], { cwd: odd });
  writeFileSync(
    join(odd, ".git", "config"),
    "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tfoo = 1\n\tbar = 1\n",
  );
  const file = contract("odd.toml", `profile = "daily"\ncwd = "${odd}"`);
  clean(estafeta(["validate", file]));
  clean(estafeta(["profiles"], { cwd: "odd" }));
});

test("validate --json prints a report whatever is wrong with an input", () => {
  const files = (run: ReturnType<typeof estafeta>) => {
    assert.equal(run.status, 2);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(check("cli-validate", report, { trusted: true }), []);
    return report.files;
  };
  const relative = { env: { ESTAFETA_CONFIG: "a.toml" } };
  const good = contract("good.toml", 'profile = "nobody"');
  const [own, other] = files(estafeta(["validate", "--json", good], relative));
  assert.equal(own.file, "ESTAFETA_CONFIG");
  assert.match(own.problems[0].message, /absolute path/);
  assert.match(other.problems[0].message, /ESTAFETA_CONFIG: must be an abs/);

  mkdirSync(join(dir, "deep"));
  const deep = join(dir, "deep", "deep.json");
  writeFileSync(deep, `${'{"a":'.repeat(20000)}1${"}".repeat(20000)}`);
  const env = { ESTAFETA_CONFIG: deep };
  const [first, second] = files(
    estafeta(["validate", "--json", good], { env }),
  );
  assert.equal(first.file, deep);
  assert.match(first.problems[0].message, /nested too deeply/);
  assert.equal(second.valid, true);
  assert.match(
    second.warnings[0].message,
    /without its profiles and the privacy/,
  );
  assert.equal(estafeta(["validate", good], { env }).stdout, "");
});

test("validate sees what a contract would run into", () => {
  const work = `cwd = "${join(dir, "work")}"`;
  const run = estafeta([
    "validate",
    contract("once.toml", `profile = "daily"\n${work}`),
  ]);
  assert.equal(run.stderr.split("\n").length, 2, run.stderr);

  const mono = join(dir, "mono");
  mkdirSync(join(mono, "public"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: mono });
  mkdirSync(join(dir, "own"));
  const own = join(dir, "own", "mono.toml");
  writeFileSync(
    own,
    `version = 1
[profiles.a]
harness = "codex"
model = "m"
fallbacks = ["b"]
[profiles.b]
harness = "claude"
model = "m"
[privacy.open]
paths = ["~/mono/public"]
allow = ["openai"]
[privacy.default]
deny = ["openai"]
`,
  );
  const env = { ESTAFETA_CONFIG: own };
  const at = `profile = "a"\ncwd = "${join(mono, "public")}"\n`;
  const next = contract("next.toml", `${at}on_fail = "next-profile"`);
  const warned = estafeta(["validate", next], { env });
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /warning: on_fail: privacy rules forbid every/);
  const past = contract("past.toml", `${at}history = true`);
  const refused = estafeta(["validate", past], { env });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /privacy\.default/);

  const plain = contract("plain.toml", `profile = "a"\ncwd = "${past}"`);
  assert.match(
    estafeta(["validate", plain], { env }).stderr,
    /cwd: is not a directory/,
  );
});

test("a long run of spaces is cleaned quickly", () => {
  const start = performance.now();
  assert.equal(oneLine(`a${" ".repeat(200_000)}b\n \n c`).at(-1), "c");
  assert.ok(performance.now() - start < 1000);
});

test("a pipe that closes early is not an error", () => {
  // not the option of spawnSync, which would end only bash
  const run = spawnSync(
    "timeout",
    [
      "30",
      "bash",
      "-c",
      'set -o pipefail; "$0" "$1" profiles | true; echo "$?"',
      process.execPath,
      bin,
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir },
    },
  );
  assert.equal(run.stdout, "0\n");
  assert.equal(run.stderr, "");
  const failed = spawnSync(
    "timeout",
    [
      "30",
      "bash",
      "-c",
      'set -o pipefail; "$0" "$1" nope 2>&1 | true; echo "$?"',
      process.execPath,
      bin,
    ],
    { encoding: "utf8" },
  );
  assert.equal(failed.stdout, "2\n");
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

test("history reads the ledger and warns about what it skips", () => {
  const env = { XDG_STATE_HOME: join(dir, "state") };
  const none = estafeta(["history"], { env });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^No runs in .*\/estafeta\/ledger\/runs\.jsonl\n$/);

  const ledger = join(dir, "state/estafeta/ledger/runs.jsonl");
  const recorder = new Recorder({
    runId: "find-1",
    directory: join(dir, "state/estafeta/traces"),
    context: {
      "estafeta.contract.id": "find",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "daily",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "codex",
      "estafeta.billing": "flat",
      "gen_ai.request.model": "m",
      "estafeta.version.estafeta": "0.0.0",
    },
  });
  recordRun(recorder.finish({ status: "succeeded" }), ledger);
  appendFileSync(ledger, '{"schema_version":2}\n');

  const table = estafeta(["history"], { env });
  assert.equal(table.status, 0);
  assert.match(table.stdout, /\ndaily +1 +1 /);
  assert.match(
    table.stderr,
    /runs\.jsonl: warning: line 2: .*newer estafeta\n$/,
  );

  const json = estafeta(["history", "--json", "--profile", "daily"], { env });
  const report = JSON.parse(json.stdout);
  assert.deepEqual(check("cli-history", report, { trusted: true }), []);
  assert.equal(report.profiles[0].runs, 1);
  assert.equal(report.skipped.length, 1);
  assert.match(
    estafeta(["history", "--profile", "x"], { env }).stdout,
    /^No runs/,
  );
});

test("a wrong command line is a usage error", () => {
  for (const args of [
    ["profiles", "x"],
    ["nope"],
    ["validate", "--nope"],
    ["history", "x"],
    ["history", "--since", "soon"],
    ["profiles", "--since", "2026-12-24"],
    ["validate", "--profile", "daily"],
  ]) {
    const run = estafeta(args);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^estafeta: /);
  }
});
