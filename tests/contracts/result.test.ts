import assert from "node:assert/strict";
import { test } from "node:test";
import { validateResult } from "../../src/contracts/result.ts";

const base = { version: 1, id: "find", run_id: "run-1", status: "succeeded" };
const location = {
  path: "src/a.ts",
  line_start: 3,
  line_end: 4,
  quote: "retry",
  why: "It retries.",
};
const locate = { ...base, kind: "locate", locations: [location] };
const implement = {
  ...base,
  kind: "implement",
  changed_files: [{ path: "src/a*b [ação] 👩‍💻.ts", change: "modified" }],
  checks: [
    { round: 1, exit_code: null, duration_ms: 5 },
    { round: 2, exit_code: 0, duration_ms: 5 },
  ],
  review: { outcome: "approve", profile: "careful" },
  commit: "a".repeat(40),
};
const observe = (...observations: object[]) =>
  validateResult("locate", { ...locate, observations });

test("valid results pass", () => {
  assert.equal(validateResult("locate", locate).locations.length, 1);
  assert.equal(validateResult("implement", implement).checks.length, 2);
  validateResult("locate", { ...locate, locations: [] });
});

test("an invented field, a wrong path and a reversed range are refused", () => {
  const at = (change: object) => () =>
    validateResult("locate", {
      ...locate,
      locations: [{ ...location, ...change }],
    });
  assert.throws(at({ score: 1 }), /locations\[0\]\.score: unknown field/);
  assert.throws(at({ path: "../a" }), /locations\[0\]\.path/);
  assert.throws(at({ path: "/etc/passwd" }), /locations\[0\]\.path/);
  for (const path of ["a\x1b[2J", "a\nb", "a\x7f", "a\u{9b}2J", "a\u{2028}b"]) {
    assert.throws(at({ path }), /locations\[0\]\.path: must be a path/);
    const changed_files = [{ path, change: "added" }];
    assert.throws(
      () => validateResult("implement", { ...implement, changed_files }),
      /changed_files\[0\]\.path: must be a path/,
    );
  }
  assert.throws(at({ line_start: 0 }), /locations\[0\]\.line_start/);
  assert.throws(at({ line_end: 2 }), /line_end: must not be before/);
  assert.throws(() => validateResult("implement", locate));
});

test("the terminal states are the ones of the contract", () => {
  const status = (value: string) =>
    validateResult("locate", { ...locate, status: value });
  for (const value of [
    "check_failed",
    "changes_requested",
    "review_unclear",
    "scope_violation",
    "refused",
    "failed",
    "timed_out",
    "cancelled",
    "interrupted",
  ])
    status(value);
  assert.throws(() => status("done"), /status: must be one of/);
});

test("a commit needs success and an approved or skipped review", () => {
  const change = (value: object) => () =>
    validateResult("implement", { ...implement, ...value });
  change({ review: { outcome: "skipped" } })();
  const { commit: _, ...none } = implement;
  for (const outcome of ["changes", "unclear", "not_run"])
    assert.throws(
      () => validateResult("implement", { ...none, review: { outcome } }),
      /review\.outcome/,
    );
  assert.throws(change({ status: "check_failed" }), /status/);
  for (const outcome of ["changes", "unclear", "not_run"])
    assert.throws(change({ review: { outcome } }), /review\.outcome/);
});

test("a success has no error, and says so", () => {
  const error = { code: "timeout", message: "" };
  assert.throws(
    () => validateResult("locate", { ...locate, error }),
    /a run that succeeded has no error/,
  );
  validateResult("locate", { ...locate, status: "timed_out", error });
});

test("a value that is not an object is named as such", () => {
  for (const value of [[location], "text", null, 1])
    assert.throws(
      () => validateResult("locate", value),
      /^InputError: result: must be object$/,
    );
  assert.throws(
    () =>
      validateResult("locate", {
        ...locate,
        usage: { input: 1200, output: { sources: ["unknown"] } },
      }),
    /usage\.input: must be object/,
  );
});

test("a huge result is refused quickly", () => {
  const start = performance.now();
  assert.throws(
    () =>
      validateResult("locate", {
        ...locate,
        locations: Array(100_000).fill({}),
      }),
    (error) => error instanceof Error && error.message.length < 500,
  );
  assert.ok(performance.now() - start < 1000);
});

test("an observation needs evidence when it is measured, and has bounds", () => {
  const claim = { type: "risk", claim: "It is slow.", basis: "inferred" };
  observe(claim, { ...claim, basis: "measured", evidence: "12 s" });
  assert.throws(
    () => observe({ ...claim, basis: "measured" }),
    /observations\[0\]\.evidence: is required/,
  );
  assert.throws(() => observe({ ...claim, claim: "x".repeat(1001) }), /claim/);
  assert.throws(() => observe({ ...claim, type: "praise" }), /type/);
  assert.throws(() => observe(...Array(21).fill(claim)), /observations/);
});

test("a token count has a source, and an unknown one has no value", () => {
  const input = (count: object) =>
    validateResult("locate", {
      ...locate,
      usage: { input: count, output: { sources: ["unknown"] } },
    });
  input({ value: 0, sources: ["reported"] });
  input({ value: 9, sources: ["reported", "estimated"], lower_bound: true });
  assert.throws(() => input({ value: 9 }), /sources: is required/);
  assert.throws(
    () => input({ value: 9, sources: "reported" }),
    /sources: must be array/,
  );
  assert.throws(() => input({ sources: ["reported"] }), /value: is required/);
  assert.throws(
    () => input({ value: 0, sources: ["unknown"] }),
    /usage\.input/,
  );
});
