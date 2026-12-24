import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function estafeta(...args: string[]) {
  return spawnSync("pnpm", ["exec", "estafeta", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("--version prints the package version", () => {
  const { version } = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  for (const flag of ["--version", "-V"]) {
    const run = estafeta(flag);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${version}\n`);
  }
});

test("help is printed on request, by default and over --version", () => {
  for (const args of [["--help"], ["-h"], [], ["--version", "--help"]]) {
    const run = estafeta(...args);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^Usage: estafeta/);
  }
});

test("an unknown option or argument is a usage error", () => {
  for (const arg of ["--nope", "nope"]) {
    const run = estafeta(arg);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, new RegExp(`estafeta: .*${arg}`));
  }
});
