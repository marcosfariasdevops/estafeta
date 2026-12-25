import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { RunSummary } from "../../src/generated/schemas.ts";
import { readLedger, recordRun } from "../../src/ledger/ledger.ts";
import { Recorder } from "../../src/telemetry/recorder.ts";
import { check } from "../../src/validation.ts";

const root = mkdtempSync(join(tmpdir(), "estafeta-ledger-"));
after(() => rmSync(root, { recursive: true }));
let count = 0;
const fresh = () => join(root, String(++count), "ledger", "runs.jsonl");

/** The summary of a run with one turn, as the executor gets it. */
function run(runId = `run-${++count}`): RunSummary {
  const recorder = new Recorder({
    runId,
    directory: join(root, "traces"),
    brief: "the secret plan",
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
  const session = recorder.run.child("session_open");
  session.end();
  const turn = recorder.run.child("round").turn(session);
  turn.usage({ input: { value: 5, source: "reported" } });
  turn.end();
  recorder.run.count("estafeta.fallbacks_refused");
  return recorder.finish({ status: "succeeded", reviewOutcome: "approve" });
}

test("a run writes one record that matches the schema", () => {
  const file = fresh();
  const summary = run();
  recordRun(summary, file);
  const text = readFileSync(file, "utf8");
  assert.equal(text.split("\n").length, 2);
  const record = JSON.parse(text);
  assert.deepEqual(check("run-summary", record, { trusted: true }), []);
  assert.deepEqual(record, JSON.parse(JSON.stringify(summary)));
  assert.equal(record.review_outcome, "approve");
  assert.equal(record.reliability.fallbacks_refused, 1);
  // the brief is only in the trace, and only when the run opts in
  assert.doesNotMatch(text, /secret plan/);
});

test("the ledger grows and is private", () => {
  const file = fresh();
  const [first, second] = [run(), run()];
  recordRun(first, file);
  const before = readFileSync(file, "utf8");
  recordRun(second, file);
  assert.ok(readFileSync(file, "utf8").startsWith(before));
  assert.deepEqual(
    readLedger(file).records.map(({ run_id }) => run_id),
    [first.run_id, second.run_id],
  );
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700);
});

test("a wrong record is refused and nothing is written", () => {
  const file = fresh();
  assert.throws(
    () => recordRun({ ...run(), rounds: -1 }, file),
    /ledger: rounds: /,
  );
  // with everything that is wrong
  assert.throws(
    () => recordRun({ ...run(), rounds: -1, run_id: "?" }, file),
    /run_id[\s\S]*rounds|rounds[\s\S]*run_id/,
  );
  for (const started_at of ["yesterday", "1", "Dec 24 2026"])
    assert.throws(
      () => recordRun({ ...run(), started_at }, file),
      /ledger: started_at: /,
    );
  assert.equal(existsSync(file), false);
});

test("a line that a crash cut does not take the next record with it", () => {
  const file = fresh();
  recordRun(run(), file);
  const whole = readFileSync(file, "utf8");
  writeFileSync(file, whole + whole.slice(0, 40));
  const next = run();
  recordRun(next, file);
  const { records, skipped } = readLedger(file);
  assert.deepEqual(records.at(-1)?.run_id, next.run_id);
  assert.equal(records.length, 2);
  assert.deepEqual(
    skipped.map(({ line }) => line),
    [2],
  );
});

test("a newer or broken record is skipped and never rewritten", () => {
  const file = fresh();
  const good = run();
  recordRun(good, file);
  const lines = [
    JSON.stringify({ schema_version: 2, something: "else" }),
    "not json",
    "null",
    JSON.stringify({ ...good, rounds: "3" }),
    JSON.stringify({ ...good, schema_version: "1" }),
    JSON.stringify({ ...good, started_at: "yesterday" }),
  ];
  appendFileSync(file, `${lines.join("\n")}\n`);
  const before = readFileSync(file, "utf8");
  const { records, skipped } = readLedger(file);
  assert.equal(records.length, 1);
  assert.deepEqual(
    skipped.map(({ line }) => line),
    [2, 3, 4, 5, 6, 7],
  );
  assert.match(skipped[0]?.message ?? "", /newer estafeta/);
  assert.match(skipped[1]?.message ?? "", /not valid JSON/);
  assert.match(skipped[3]?.message ?? "", /rounds/);
  assert.match(skipped[5]?.message ?? "", /started_at: must be a UTC time/);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("without a ledger there are no records", () => {
  assert.deepEqual(readLedger(fresh()), { records: [], skipped: [] });
  // another error is not an empty ledger
  assert.throws(() => readLedger(root), /EISDIR/);
});
