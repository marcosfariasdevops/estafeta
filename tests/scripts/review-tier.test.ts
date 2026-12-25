import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "estafeta-tier-"));
after(() => rmSync(root, { recursive: true }));
const script = resolve("scripts/check/review_tier.py");
const head = "b".repeat(40);
const before = "a".repeat(40);
let count = 0;

/** What the script says about a pull request; `gh` answers with these files, through the real jq. */
function tierOf(files: object[], since?: object[]) {
  const bin = join(root, String(++count));
  mkdirSync(bin);
  const body = `Verdict: approve, reviewed by m, round 1, risk low, tier deep, commit ${before}`;
  const answers = {
    view: {
      baseRefName: "dev",
      headRefOid: head,
      author: { login: "a" },
      labels: [],
      reviews: since
        ? [{ author: { login: "a" }, authorAssociation: "OWNER", body }]
        : [],
    },
    files,
    compare: { files: since ?? [] },
  };
  for (const [name, answer] of Object.entries(answers))
    writeFileSync(join(bin, `${name}.json`), JSON.stringify(answer));
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  "pr view"*) cat "${bin}/view.json"; exit ;;
  */files*) file=files ;;
  */compare/*) file=compare ;;
  *) exit 1 ;;
esac
while [ "$1" != --jq ]; do shift; done
jq -r "$2" "${bin}/$file.json"
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("python3", ["-B", script, "--pr", "1", "--no-label"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(
    run.stdout
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
}

const moved = { filename: "src/x.ts", previous_filename: "src/policy/x.ts" };

test("a renamed file keeps the tier of its old path", () => {
  assert.equal(tierOf([{ filename: "src/x.ts" }]).tier, "standard");
  assert.equal(tierOf([moved]).tier, "deep");
});

test("a rename since the last review counts with its old path", () => {
  const policy = { filename: "src/policy/y.ts" };
  const small = tierOf([policy], [{ filename: "src/x.ts" }]);
  assert.deepEqual([small.tier, small.review], ["deep", "standard"]);
  assert.equal(tierOf([policy], [moved]).review, "deep");
});

test("a rename in a git range counts with its old path", () => {
  const cwd = join(root, "repository");
  mkdirSync(join(cwd, "src/policy"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@e", ...args],
      { cwd, stdio: "pipe" },
    );
  git("init", "-q");
  writeFileSync(join(cwd, "src/policy/x.ts"), "text\n".repeat(20));
  git("add", ".");
  git("commit", "-qm", "x");
  git("mv", "src/policy/x.ts", "src/x.ts");
  git("commit", "-qm", "move");
  const run = spawnSync("python3", ["-B", script, "HEAD^..HEAD"], {
    cwd,
    encoding: "utf8",
  });
  assert.match(run.stdout, /^tier=deep$/m);
});
