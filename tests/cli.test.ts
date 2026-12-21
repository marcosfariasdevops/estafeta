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
  });
}

test("--version prints the package version", () => {
  const { version } = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  const run = estafeta("--version");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${version}\n`);
});

test("--help prints the usage", () => {
  const run = estafeta("--help");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Usage: estafeta/);
});

test("an unknown option is a usage error", () => {
  const run = estafeta("--nope");
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /estafeta: .*--nope/);
});
