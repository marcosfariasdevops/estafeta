import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "estafeta-workflow-"));
after(() => rmSync(root, { recursive: true }));
const head = "a".repeat(40);
let count = 0;

/** Runs git without the settings of the user and of a hook that started the test. */
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...args], {
    cwd,
    env: clean,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();

/** A checkout with our scripts, on `dev`, with an origin. */
function checkout(name = "work"): string {
  const place = join(root, String(++count));
  const cwd = join(place, name);
  mkdirSync(cwd, { recursive: true });
  cpSync("scripts", join(cwd, "scripts"), {
    recursive: true,
    filter: (path) => !path.endsWith("__pycache__"),
  });
  cpSync(".standard.toml", join(cwd, ".standard.toml"));
  git(place, "init", "-q", "--bare", "origin.git");
  git(cwd, "init", "-q", "-b", "dev");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "chore: start (#1)");
  git(cwd, "remote", "add", "origin", "../origin.git");
  git(cwd, "push", "-q", "origin", "dev");
  git(cwd, "fetch", "-q", "origin");
  return cwd;
}

class InOrder {
  answers: unknown[];
  constructor(...answers: unknown[]) {
    this.answers = answers;
  }
}
/** `gh api` prints the body of an error too. */
const httpError = { httpError: "Bad gateway" };

/**
 * Runs a script with a fake `gh`. `answers` maps the start of a command to what
 * it prints, or to several answers in order, the last one for good. Anything else
 * fails, and so does an `httpError`. The calls come back too.
 */
function run(
  cwd: string,
  args: string[],
  answers: Record<string, unknown> = {},
  env: Record<string, string> = {},
  input = "",
) {
  const bin = join(root, String(++count));
  mkdirSync(bin);
  const log = join(bin, "log");
  const cases = Object.entries(answers).map(([start, answer], i) => {
    const all = answer instanceof InOrder ? answer.answers : [answer];
    all.forEach((one, at) => {
      writeFileSync(join(bin, `${i}.${at}.json`), JSON.stringify(one));
    });
    return `  "${start}"*) id=${i} last=${all.length - 1} ;;`;
  });
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
${cases.join("\n")}
  *) exit 1 ;;
esac
n=$(cat "${bin}/$id.n" 2>/dev/null || echo 0)
echo $((n + 1)) > "${bin}/$id.n"
[ "$n" -le "$last" ] || n=$last
file="${bin}/$id.$n.json"
if grep -q '^{"httpError"' "$file"; then cat "$file"; echo "gh: Bad gateway" >&2; exit 1; fi
while [ $# -gt 0 ] && [ "$1" != --jq ]; do shift; done
jq -r "\${2:-.}" "$file"
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const { status, stdout, stderr } = spawnSync(
    args[0] as string,
    args.slice(1),
    {
      cwd,
      encoding: "utf8",
      input,
      timeout: 20_000,
      env: { ...clean, PATH: `${bin}:${process.env.PATH}`, ...env },
    },
  );
  return {
    status,
    stdout,
    output: `${stdout}${stderr}`,
    calls: existsSync(log) ? readFileSync(log, "utf8") : "",
  };
}

const merged = (branch: string) => ({
  number: 7,
  state: "MERGED",
  isDraft: false,
  baseRefName: "dev",
  headRefName: branch,
  headRefOid: head,
  mergeStateStatus: "UNKNOWN",
  closingIssuesReferences: [],
});
const milestone = "api repos/{owner}/{repo}/milestones/6";
const close = /-X PATCH .*milestones\/6 .*state=closed/;

test("finish closes the milestone of a merged milestone branch", () => {
  const answers = (state: string, open: number) => ({
    "pr view 7": merged("milestone/6-telemetry"),
    [milestone]: { state, open_issues: open },
    "api -X PATCH repos/{owner}/{repo}/milestones/6": {},
  });
  const finish = (all: Record<string, unknown>) =>
    run(checkout(), ["sh", "scripts/dev/finish.sh", "7"], all);
  const done = finish(answers("open", 0));
  assert.equal(done.status, 0, done.output);
  assert.match(done.calls, close);
  assert.match(done.output, /closed milestone 6/);
  // running it again, or a new issue in the meantime
  const again = finish(answers("closed", 0));
  assert.equal(again.status, 0, again.output);
  assert.doesNotMatch(again.calls, close);
  const open = finish(answers("open", 2));
  assert.equal(open.status, 1);
  assert.match(open.output, /kept milestone 6: 2 open issues/);
  assert.doesNotMatch(open.calls, close);
  const unread = finish({ ...answers("open", 0), [milestone]: httpError });
  assert.equal(unread.status, 1);
  assert.match(unread.output, /kept milestone 6: could not read it/);
  assert.doesNotMatch(unread.calls, close);
  const other = finish({ "pr view 7": merged("fix/6-thing") });
  assert.equal(other.status, 0, other.output);
  assert.doesNotMatch(other.calls, /milestones/);
});

const checks = (runs: object[]) => ({ check_runs: runs });
const completed = {
  id: 1,
  name: "check",
  status: "completed",
  conclusion: "success",
};
const readRuns = `api repos/{owner}/{repo}/commits/${head}/check-runs`;
const readStatus = `api repos/{owner}/{repo}/commits/${head}/status`;
/** Runs ci.sh against these checks, with short limits. */
const ci = (
  runs: object[],
  statuses: object[],
  merge: unknown = { mergeStateStatus: "CLEAN" },
  more: Record<string, unknown> = {},
) =>
  run(
    root,
    ["sh", resolve("scripts/dev/ci.sh"), "7"],
    {
      "pr view 7 --json headRefOid": { headRefOid: head },
      "pr view 7 --json mergeStateStatus": merge,
      [readRuns]: checks(runs),
      [readStatus]: { state: "pending", statuses },
      ...more,
    },
    { CI_INTERVAL: "1", CI_START_TIMEOUT: "1", CI_TIMEOUT: "2" },
  );

test("ci says why nothing runs instead of waiting for ever", () => {
  const dirty = { mergeStateStatus: "DIRTY" };
  // GitHub works it out only when somebody asks
  const later = new InOrder({ mergeStateStatus: "UNKNOWN" }, dirty);
  for (const merge of [dirty, later]) {
    const conflict = ci([], [], merge);
    assert.equal(conflict.status, 1);
    assert.match(conflict.output, /no check has started.*conflict/s);
  }
  const nothing = ci([], []);
  assert.equal(nothing.status, 1);
  assert.match(nothing.output, /no check has started/);
  assert.doesNotMatch(nothing.output, /conflict/);
});

test("ci stops waiting for a check that does not end", () => {
  const slow = ci([{ ...completed, status: "in_progress" }], []);
  assert.equal(slow.status, 1);
  assert.match(slow.output, /not done within 2 s: check/);
});

test("ci passes with checks that ended, with and without a status", () => {
  const review = { context: "review", state: "success" };
  assert.equal(ci([completed], [review]).status, 0);
  assert.equal(ci([completed], []).status, 0);
  assert.equal(ci([{ ...completed, conclusion: "failure" }], []).status, 1);
});

test("ci does not take an answer that failed for one without checks", () => {
  const broken = { context: "x", state: "failure" };
  const flaky = ci([completed], [], undefined, {
    [readStatus]: new InOrder(httpError, { statuses: [broken] }),
  });
  assert.equal(flaky.status, 1);
  assert.match(flaky.output, /FAIL x/);
  const down = ci([], [], undefined, { [readRuns]: httpError });
  assert.equal(down.status, 1);
  assert.match(down.output, /could not read the checks.*gh: Bad gateway/s);
  assert.doesNotMatch(down.output, /no check has started/);
});

test("the link check works below a directory with a skipped name", () => {
  const cwd = checkout("build");
  const check = () => run(cwd, ["python3", "-B", "scripts/check/docs.py"]);
  assert.equal(check().status, 0);
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, "dist/x.md"), "[a](nowhere.md)\n");
  assert.equal(check().status, 0);
  writeFileSync(join(cwd, "x.md"), "[a](nowhere.md)\n");
  const { status, output } = check();
  assert.equal(status, 1);
  assert.match(output, /x\.md:1: missing link target: nowhere\.md/);
});

/** A push of these refs. The stack gate only leaves a mark. */
function push(cwd: string, ...refs: string[]) {
  writeFileSync(
    join(cwd, "scripts/check/stack.sh"),
    "#!/bin/sh\necho stack gate ran\n",
  );
  const none = "0".repeat(40);
  const input = refs
    .map(
      (ref) =>
        `refs/heads/${ref} ${git(cwd, "rev-parse", ref)} refs/heads/${ref} ${none}\n`,
    )
    .join("");
  return run(cwd, ["sh", "scripts/hooks/pre-push"], {}, {}, input);
}

test("pre-push checks the commits that are pushed", () => {
  const cwd = checkout();
  // the lock is not about this checkout
  writeFileSync(join(cwd, "scripts/check/standard.py"), "");
  git(cwd, "checkout", "-qb", "good");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "fix: good (#1)");
  git(cwd, "checkout", "-qb", "bad", "dev");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "no header");

  // HEAD is bad, and the other branch is pushed
  const good = push(cwd, "good");
  assert.equal(good.status, 0, good.output);
  assert.match(good.output, /good is not checked out/);
  assert.doesNotMatch(good.output, /stack gate ran/);

  git(cwd, "checkout", "-q", "good");
  const bad = push(cwd, "bad");
  assert.equal(bad.status, 1);
  assert.match(bad.output, /no header/);
  assert.equal(push(cwd, "good", "bad").status, 1);

  const own = push(cwd, "good");
  assert.equal(own.status, 0, own.output);
  assert.match(own.output, /stack gate ran/);
});

test("pre-push has nothing to check when a branch is deleted", () => {
  const none = "0".repeat(40);
  const input = `(delete) ${none} refs/heads/x ${head}\n`;
  const cwd = checkout();
  const { status, output } = run(
    cwd,
    ["sh", "scripts/hooks/pre-push"],
    {},
    {},
    input,
  );
  assert.deepEqual([status, output], [0, ""]);
});

test("a new milestone branch is pushed without the gate in its name", () => {
  const cwd = checkout();
  writeFileSync(join(cwd, "scripts/check/standard.py"), "");
  writeFileSync(
    join(cwd, "scripts/check/stack.sh"),
    "#!/bin/sh\necho stack gate ran\n",
  );
  git(cwd, "config", "core.hooksPath", "scripts/hooks");
  const start = () =>
    run(cwd, ["sh", "-c", "sh scripts/dev/milestone.sh start 6 2>/dev/null"], {
      [milestone]: { state: "open", title: "Telemetry" },
    });
  const { status, output } = start();
  assert.deepEqual([status, output], [0, "milestone/6-telemetry\n"]);
  assert.ok(git(cwd, "ls-remote", "--heads", "origin", output.trim()));
});

test("pre-push writes nothing to stdout, and skips commits that are on the base", () => {
  const cwd = checkout();
  writeFileSync(join(cwd, "scripts/check/standard.py"), "");
  const same = push(cwd, "dev");
  assert.deepEqual([same.status, same.output], [0, ""]);
  git(cwd, "checkout", "-qb", "new");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "fix: new (#1)");
  const own = push(cwd, "new");
  assert.equal(own.status, 0, own.output);
  assert.match(own.output, /stack gate ran/);
  assert.equal(own.stdout, "");
});
