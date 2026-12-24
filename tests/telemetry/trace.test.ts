import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { RunContext } from "../../src/generated/schemas.ts";
import { readTrace } from "../../src/telemetry/reader.ts";
import { type Options, Recorder } from "../../src/telemetry/recorder.ts";
import { summarize } from "../../src/telemetry/summary.ts";
import { check, InputError } from "../../src/validation.ts";

let directory: string;
let now = 0;
let runs = 0;
before(() => {
  directory = mkdtempSync(join(tmpdir(), "estafeta-"));
});
after(() => rmSync(directory, { recursive: true }));

const context: RunContext = {
  "estafeta.contract.id": "find-retries",
  "estafeta.contract.kind": "locate",
  "estafeta.profile": "daily",
  "gen_ai.agent.name": "codex",
  "estafeta.backend": "codex",
  "estafeta.billing": "flat",
  "gen_ai.request.model": "m",
  "estafeta.version.estafeta": "0.0.0",
};
/** Moves the clock of the recorders. */
const wait = (seconds: number) => {
  now += seconds;
};
const start = (options: Partial<Options> = {}) =>
  new Recorder({
    runId: `run-${++runs}`,
    context,
    directory,
    clock: () => BigInt(Math.round(now * 1e9)),
    ...options,
  });
/** A run with one session, in a turn. */
function inTurn(options: Partial<Options> = {}) {
  const recorder = start(options);
  const session = recorder.run.child("session_open");
  wait(1);
  session.end();
  const round = recorder.run.child("round");
  return { recorder, session, round, turn: round.turn(session) };
}
const known = (value: number) => ({ value, source: "reported" as const });
const refused = (action: () => unknown, message: RegExp) =>
  assert.throws(
    action,
    (error) => error instanceof InputError && message.test(error.message),
  );

test("a run produces a trace and a summary that match their schemas", () => {
  const recorder = start({ brief: "Find it." });
  const { run } = recorder;
  const jail = run.child("jail_start");
  wait(0.5);
  jail.end();
  const adapter = run.child("adapter_start");
  wait(0.25);
  adapter.end();
  const session = run.child("session_open");
  wait(1);
  session.end();
  const round = run.child("round");
  const turn = round.turn(session);
  wait(1);
  turn.promptAccepted();
  wait(2);
  turn.outputArrived();
  const call = turn.child("model_call");
  wait(4);
  call.end();
  turn.outputArrived();
  const read = turn.tool("tool_call", "read");
  wait(1);
  const asked = turn.tool("permission_request", "edit");
  wait(1);
  asked.set({ "estafeta.permission.outcome": "denied" });
  asked.end();
  read.end();
  const made = turn.tool("tool_call", "rm -rf /home/me");
  wait(1);
  made.end("error", "tool_failed");
  turn.count("estafeta.rate_limits");
  turn.usage({ input: known(100), output: known(40), cache_read: known(0) });
  turn.end();
  round.end();
  run.count("estafeta.retries");
  wait(10);
  recorder.jailExit(jail, 0);
  const summary = recorder.finish({
    status: "succeeded",
    reviewOutcome: "skipped",
    observations: 2,
    context: { "estafeta.version.adapter": "1.2.3" },
  });

  assert.deepEqual(check("run-summary", summary, { trusted: true }), []);
  const records = readTrace(recorder.file);
  assert.deepEqual(summarize(records), summary);
  assert.deepEqual(
    records.map((record) => ("name" in record ? record.name : record.type)),
    [
      "header",
      "jail_start",
      "adapter_start",
      "session_open",
      "model_call",
      "permission_request",
      "tool_call",
      "tool_call",
      "turn",
      "round",
      "jail_exit",
      "run",
    ],
  );
  assert.deepEqual(summary.seconds, {
    wall: 21.75,
    session: 11,
    jail_start: 0.5,
    adapter_start: 0.25,
    session_open: 1,
    to_first_token: 2,
    model: 4,
    tool: 3,
    permission_wait: 1,
  });
  assert.equal(summary.output_tokens_per_second, 10);
  assert.deepEqual(summary.usage?.input, { value: 100, sources: ["reported"] });
  assert.deepEqual(summary.usage?.cache_read, {
    value: 0,
    sources: ["reported"],
  });
  assert.deepEqual(summary.usage?.reasoning, { sources: ["unknown"] });
  assert.deepEqual(summary.tools, {
    read: { calls: 1, failures: 0, denials: 0, seconds: 2 },
    edit: { calls: 0, failures: 0, denials: 1, seconds: 0 },
    other: { calls: 1, failures: 1, denials: 0, seconds: 1 },
  });
  assert.equal(summary.permission_denials, 1);
  assert.deepEqual(summary.reliability, {
    retries: 1,
    rate_limits: 1,
    fallbacks: 0,
    fallbacks_refused: 0,
    timeouts: 0,
    exit_codes: [0],
  });
  assert.equal(summary.observations, 2);
  assert.equal(summary.context["estafeta.version.adapter"], "1.2.3");
  assert.equal(summary.trace, `${summary.run_id}.jsonl`);
  assert.doesNotMatch(readFileSync(recorder.file, "utf8"), /rm -rf/);
});

test("an adapter that shows only its session leaves the model time unknown", () => {
  const { recorder, turn } = inTurn();
  wait(5);
  turn.usage({ output: known(50) });
  turn.end();
  const { seconds, ...summary } = recorder.finish({ status: "succeeded" });
  assert.equal(seconds.session, 6);
  assert.equal(seconds.model, null);
  assert.equal(seconds.to_first_token, null);
  assert.equal(summary.output_tokens_per_second, null);
  const text = readFileSync(recorder.file, "utf8");
  assert.match(text, /"estafeta\.time\.session":6/);
  assert.doesNotMatch(text, /time\.model|per_second/);
});

test("one turn without a number makes the total unknown", () => {
  const { recorder, session, round, turn } = inTurn();
  turn.usage({ input: known(10), output: known(5) });
  turn.end();
  const next = round.turn(session);
  next.usage({ input: known(-1), output: known(7) });
  next.end();
  const { usage } = recorder.finish({ status: "failed", errorCode: "x" });
  assert.deepEqual(usage?.input, { sources: ["reported", "unknown"] });
  assert.deepEqual(usage?.output, { value: 12, sources: ["reported"] });
});

test("a number without a source is refused", () => {
  const { recorder, turn } = inTurn();
  refused(() => turn.usage({ input: { value: 5 } as never }), /input: needs a/);
  refused(
    () => turn.usage({ input: { value: 5, source: "estimated" } }),
    /name and version of its estimator/,
  );
  refused(
    () => turn.set({ "gen_ai.usage.input_tokens": 5 }),
    /input_tokens\.source: is required/,
  );
  refused(
    () =>
      turn.set({
        "gen_ai.usage.input_tokens": 5,
        "estafeta.usage.input_tokens.source": "estimated",
      }),
    /estimator: is required/,
  );
  // what was refused changed nothing
  turn.end();
  assert.deepEqual(recorder.finish({ status: "succeeded" }).usage?.input, {
    sources: ["unknown"],
  });
});

test("the strongest source stays, and an estimate is a lower bound", () => {
  const { recorder, turn } = inTurn();
  const estimate = (value: number) => ({ value, source: "estimated" as const });
  turn.usage({ input: estimate(80), output: known(9) }, "o200k 1.0");
  turn.usage(
    { output: estimate(3), reasoning: { value: 1.5, source: "reported" } },
    "o200k 1.0",
  );
  const call = turn.child("model_call");
  wait(3);
  call.end();
  turn.end();
  const { usage } = recorder.finish({ status: "succeeded" });
  assert.deepEqual(usage?.input, {
    value: 80,
    sources: ["estimated"],
    lower_bound: true,
  });
  assert.deepEqual(usage?.output, { value: 9, sources: ["reported"] });
  assert.deepEqual(usage?.reasoning, { sources: ["unknown"] });
  assert.match(readFileSync(recorder.file, "utf8"), /"o200k 1\.0"/);

  const other = inTurn();
  other.turn.usage({ input: estimate(80) }, "o200k 1.0");
  other.turn.usage({ input: known(200) });
  other.turn.end();
  const total = other.recorder.finish({ status: "succeeded" }).usage?.input;
  assert.deepEqual(total, { value: 200, sources: ["reported"] });
  assert.doesNotMatch(readFileSync(other.recorder.file, "utf8"), /o200k/);
});

test("a rate from a lower bound carries the mark", () => {
  const { recorder, turn } = inTurn();
  const call = turn.child("model_call");
  wait(2);
  call.end();
  turn.usage({ output: { value: 10, source: "backend", lowerBound: true } });
  turn.end();
  const summary = recorder.finish({ status: "succeeded" });
  assert.equal(summary.output_tokens_per_second, 5);
  assert.equal(summary.output_rate_is_lower_bound, true);
  assert.match(
    readFileSync(recorder.file, "utf8"),
    /per_second":5,"estafeta\.output_tokens_per_second\.lower_bound":true/,
  );
});

test("a secret never reaches the file", () => {
  const { recorder, turn } = inTurn({
    // "flat" and "daily" are also words that estafeta writes itself
    secrets: ["", "hunter2", "hunter2-long", "flat", "daily"],
    context: { ...context, "gen_ai.request.model": "m hunter2" },
    brief: "use hunter2-long",
  });
  turn.answeredBy("hunter2-long/x");
  recorder.run.set({ "estafeta.usage.estimator": "x hunter2" });
  turn.usage({ output: { value: 5, source: "estimated" } }, "hunter2 1.0");
  turn.end("error", "hunter2_failed");
  const summary = recorder.finish({ status: "succeeded" });
  const text = readFileSync(recorder.file, "utf8");
  assert.doesNotMatch(text + JSON.stringify(summary), /hunter2|-long/);
  assert.match(text, /"use redacted"/);
  assert.equal(readTrace(recorder.file).length, 5);
  assert.match(text, /"redacted\/x"/);
});

test("a run that crashed leaves a trace that can be read", () => {
  const { recorder, turn } = inTurn();
  turn.usage({ input: known(10), output: known(5) });
  turn.tool("tool_call", "read").end();
  turn.end();
  // the crash cut the next line
  appendFileSync(recorder.file, '{"type":"span","trace');
  const summary = summarize(readTrace(recorder.file));
  assert.deepEqual(check("run-summary", summary, { trusted: true }), []);
  assert.equal(summary.status, "interrupted");
  assert.equal(summary.seconds.wall, null);
  assert.equal(summary.seconds.tool, null);
  assert.deepEqual(summary.usage?.input, { sources: ["reported", "unknown"] });
  assert.equal(summary.tools.read?.calls, 1);
  // these are written with the run span, which is missing
  assert.equal(summary.observations, null);
  assert.equal(summary.review_outcome, undefined);
  assert.deepEqual(summary.reliability, {
    retries: null,
    rate_limits: 0,
    fallbacks: null,
    fallbacks_refused: null,
    timeouts: null,
    exit_codes: [],
  });

  const early = start();
  const { usage } = summarize(readTrace(early.file));
  assert.deepEqual(usage?.input, { sources: ["unknown"] });
});

test("finishing closes what is still open", () => {
  const { recorder, turn } = inTurn();
  turn.tool("tool_call", "execute");
  wait(3);
  const summary = recorder.finish({
    status: "timed_out",
    errorCode: "timeout",
  });
  assert.equal(summary.error_code, "timeout");
  assert.equal(summary.seconds.tool, 3);
  assert.equal(summary.seconds.session, 4);
  const status = Object.fromEntries(
    readTrace(recorder.file).flatMap((record) =>
      record.type === "span" ? [[record.name, record.status]] : [],
    ),
  );
  assert.equal(status.tool_call, "cancelled");
  assert.equal(status.turn, "cancelled");
  assert.equal(status.run, "error");
  turn.end();
  assert.throws(() => turn.set({}), /has ended/);
});

test("a run that was refused has no turn and no tokens", () => {
  const summary = start().finish({ status: "refused", errorCode: "metered" });
  assert.deepEqual(check("run-summary", summary, { trusted: true }), []);
  assert.equal(summary.usage, undefined);
  assert.equal(summary.seconds.session, 0);
  assert.equal(summary.seconds.model, null);
  assert.equal(summary.seconds.to_first_token, null);
});

test("a span in the wrong place is refused", () => {
  const { recorder, round, turn } = inTurn();
  assert.throws(() => recorder.run.child("turn"), /cannot be in a run/);
  assert.throws(() => round.turn(turn), /needs the session_open/);
  assert.throws(() => round.child("turn"), /needs its session/);
  assert.throws(() => recorder.jailExit(turn, 0), /needs the jail_start/);
  assert.throws(() => turn.child("tool_call"), /needs its kind/);
  assert.throws(() => turn.child("permission_request"), /needs its kind/);
  assert.throws(() => recorder.run.end(), /finish\(\)/);
  assert.throws(() => round.usage({}), /has no usage/);
  assert.throws(() => round.count("estafeta.retries"), /on the run span/);
});

test("the file is private, and no run writes over another or elsewhere", () => {
  const recorder = start({ runId: "once" });
  assert.equal(statSync(recorder.file).mode & 0o777, 0o600);
  assert.throws(() => start({ runId: "once" }), /EEXIST/);
  refused(() => start({ runId: "../x" }), /^run id: must be lower-case/);
  const bad = { ...context, "gen_ai.request.model": "a\nb" };
  refused(() => start({ runId: "again", context: bad }), /request\.model/);
  start({ runId: "again" });
});

test("a broken trace is refused with its line", () => {
  const file = join(directory, "broken.jsonl");
  const [header = ""] = readFileSync(start().file, "utf8").split("\n");
  const read = (...lines: string[]) => {
    writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
    return () => readTrace(file);
  };
  refused(read(), /line 1: a trace starts/);
  refused(read(header, "{"), /line 2: is not valid JSON/);
  refused(read(header, "null"), /line 2: is not a header/);
  refused(read(header, header), /line 2: is a second header/);
  refused(
    read(header.replace('"schema_version":1', '"schema_version":2')),
    /line 1: schema_version/,
  );
  const span = {
    type: "span",
    trace_id: JSON.parse(header).trace_id,
    id: "1",
    name: "run",
    start_ns: 5,
    end_ns: 4,
    status: "ok",
    attributes: {},
  };
  refused(read(header, JSON.stringify(span)), /line 2: end_ns/);
  refused(
    read(header, JSON.stringify({ ...span, end_ns: 6, title: "x" })),
    /line 2: title: unknown field/,
  );
  const run = { ...span, end_ns: 6 };
  refused(
    read(header, JSON.stringify({ ...run, trace_id: "x" })),
    /line 2: trace_id/,
  );
  refused(
    read(header, JSON.stringify(run), JSON.stringify(run)),
    /line 3: comes after the run/,
  );
  refused(
    read(header, JSON.stringify({ ...run, name: "round" })),
    /line 2: parent_id: is required/,
  );
});

test("spans that overlap count once, and each session counts", () => {
  const { recorder, round, turn } = inTurn();
  const first = turn.tool("tool_call", "read");
  wait(1);
  const second = turn.tool("tool_call", "read");
  const inner = turn.tool("tool_call", "search");
  wait(1);
  inner.end();
  first.end();
  wait(2);
  second.end();
  wait(5);
  const third = turn.tool("tool_call", "read");
  wait(1);
  third.end();
  turn.end();
  round.end();
  wait(100);
  const review = recorder.run.child("round");
  const session = review.child("session_open");
  wait(1);
  session.end();
  const last = review.turn(session);
  wait(2);
  last.end();
  const summary = recorder.finish({ status: "succeeded" });
  assert.equal(summary.seconds.tool, 5);
  assert.equal(summary.tools.read?.seconds, 6);
  assert.equal(summary.seconds.session, 11 + 3);
  assert.equal(summary.seconds.session_open, 2);
  assert.equal(summary.rounds, 2);
});

test("the last count of a source replaces the one before it", () => {
  const { recorder, turn } = inTurn();
  turn.usage({ input: known(1), output: known(3), reasoning: known(2) });
  turn.usage({ input: known(9), output: known(-1) });
  turn.usage({ reasoning: { value: "x", source: "backend" } });
  turn.end();
  const { usage } = recorder.finish({ status: "succeeded" });
  assert.equal(usage?.input.value, 9);
  assert.deepEqual(usage?.output, { sources: ["unknown"] });
  assert.equal(usage?.reasoning?.value, 2);

  const other = inTurn();
  other.turn.usage({ output: { value: 6, source: "estimated" } }, "a 1");
  other.turn.usage({ output: known(-1) });
  other.turn.end();
  const total = other.recorder.finish({ status: "succeeded" }).usage?.output;
  assert.deepEqual(total, { value: 6, sources: ["estimated"] });
});

test("each estimator that was used is named", () => {
  const { recorder, turn } = inTurn();
  const estimate = { value: 5, source: "estimated" as const };
  turn.usage({ output: known(7) });
  turn.usage({ input: estimate }, "a 1");
  turn.usage({ output: estimate }, "b 2");
  turn.usage({ reasoning: estimate }, "c 3");
  turn.end();
  recorder.finish({ status: "succeeded" });
  assert.match(readFileSync(recorder.file, "utf8"), /estimator":"a 1, c 3"/);

  const other = inTurn();
  other.turn.usage({ input: estimate, output: estimate }, "a 1");
  other.turn.usage({ output: estimate }, "b 2");
  other.turn.usage({ input: known(-1) });
  other.turn.usage({ input: known(8) });
  other.turn.end();
  other.recorder.finish({ status: "succeeded" });
  assert.match(readFileSync(other.recorder.file, "utf8"), /estimator":"b 2"/);
});

test("model calls stand in for a turn that knows less", () => {
  const { recorder, session, round, turn } = inTurn();
  for (const value of [10, 30]) {
    const call = turn.child("model_call");
    wait(2);
    call.usage({ output: known(value) });
    call.end();
  }
  turn.usage({ input: known(4) });
  turn.end();
  // an estimate is weaker than what the call reports
  const next = round.turn(session);
  const call = next.child("model_call");
  wait(4);
  call.usage({ input: known(1), output: known(60) });
  call.end();
  next.usage({ input: known(5) });
  next.usage({ output: { value: 1, source: "estimated" } }, "a 1");
  next.end();
  const summary = recorder.finish({ status: "succeeded" });
  assert.deepEqual(summary.usage?.output, {
    value: 100,
    sources: ["reported"],
  });
  assert.equal(summary.usage?.input.value, 9);
  assert.equal(summary.output_tokens_per_second, 12.5);
});

test("a value from the jail cannot break the run", () => {
  const { recorder, turn } = inTurn();
  turn.answeredBy("m-1");
  turn.answeredBy("a sentence\nof the model");
  refused(
    () => turn.describe({ "gen_ai.response.model": "a sentence" }),
    /response\.model/,
  );
  turn.promptAccepted();
  turn.tool("permission_request", "edit").end();
  turn.end();
  turn.outputArrived();
  recorder.finish({ status: "succeeded" });
  const text = readFileSync(recorder.file, "utf8");
  assert.match(text, /"gen_ai\.response\.model":"m-1"/);
  assert.match(text, /"estafeta\.permission\.outcome":"cancelled"/);
  assert.doesNotMatch(text, /sentence/);
});

test("a short secret cannot make a value too long at the end", () => {
  const { recorder, turn } = inTurn({ secrets: ["1", "e", "a+(b"] });
  turn.answeredBy("m-1[1m]");
  turn.describe({ "gen_ai.request.model": "x a+(b" });
  turn.answeredBy(`m${"1".repeat(100)}`);
  turn.end("error", "e".repeat(60));
  recorder.finish({ status: "succeeded" });
  const text = readFileSync(recorder.file, "utf8");
  assert.match(text, /"error_code":"redacted"/);
  assert.match(text, /request\.model":"x redacted"/);
  assert.match(text, /response\.model":"m-redacted\[redactedm\]"/);
});

test("nothing is written after the run has finished", () => {
  const recorder = start();
  const jail = recorder.run.child("jail_start");
  jail.end();
  recorder.finish({ status: "succeeded" });
  const other = start();
  assert.throws(() => recorder.jailExit(jail, 1), /has finished/);
  assert.equal(readTrace(other.file).length, 1);
});

test("secrets that overlap leave no part of either", () => {
  for (const secrets of [
    ["abcd-1234", "1234-wxyz"],
    ["1234-wxyz", "abcd-1234", "34-"],
  ]) {
    const { recorder } = inTurn({
      secrets,
      brief: "key abcd-1234-wxyz, abcd-1234abcd-1234 and 1234-wxyz",
    });
    recorder.finish({ status: "succeeded" });
    const text = readFileSync(recorder.file, "utf8");
    assert.match(text, /"key redacted, redactedredacted and redacted"/);
  }
  // one that overlaps itself
  const { recorder } = inTurn({ secrets: ["xyx"], brief: "a xyxyx b" });
  recorder.finish({ status: "succeeded" });
  assert.match(readFileSync(recorder.file, "utf8"), /"a redacted b"/);
});

test("a nested value as the model that answered is ignored", () => {
  let deep: unknown = "m";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  const { recorder, turn } = inTurn();
  turn.answeredBy(deep);
  turn.answeredBy(undefined);
  turn.end();
  recorder.finish({ status: "succeeded" });
  assert.doesNotMatch(readFileSync(recorder.file, "utf8"), /response\.model/);
});

test("a short secret in a valid name does not refuse the run", () => {
  const id = `${"a1".repeat(31)}zz`;
  const skill = {
    name: id,
    sha256: "0".repeat(64),
    mode: "active" as const,
    delivery: "native" as const,
  };
  const recorder = start({
    secrets: ["a1"],
    context: {
      ...context,
      "estafeta.contract.id": id,
      "estafeta.skills": [skill],
    },
  });
  recorder.run.describe({ "estafeta.profile": id });
  const { context: found } = recorder.finish({ status: "succeeded" });
  assert.equal(found["estafeta.contract.id"], "redacted");
  assert.equal(found["estafeta.profile"], "redacted");
  assert.deepEqual(found["estafeta.skills"], [{ ...skill, name: "redacted" }]);
  // a name that is not valid by itself is still refused
  refused(
    () =>
      start({
        secrets: ["a1"],
        context: { ...context, "estafeta.contract.id": `${id}a1` },
      }),
    /contract\.id/,
  );
});

test("a permission request without an answer is cleaned once", () => {
  const { recorder, turn } = inTurn({ secrets: ["e"] });
  const asked = turn.tool("permission_request", "edit");
  asked.set({ "estafeta.usage.estimator": "x e" });
  asked.end();
  recorder.finish({ status: "succeeded" });
  assert.match(readFileSync(recorder.file, "utf8"), /estimator":"x redacted"/);
});

test("the error for an invalid error code names it", () => {
  const { turn } = inTurn();
  refused(() => turn.end("error", "Not a code"), /^error code: must be a/);
});

/** The spans of a trace by name, with their start and end in seconds. */
const times = (recorder: Recorder) =>
  Object.fromEntries(
    readTrace(recorder.file).flatMap((record) =>
      record.type === "span"
        ? [[record.name, [record.start_ns / 1e9, record.end_ns / 1e9]]]
        : [],
    ),
  );

test("a span can have the time that the driver or a log gave it", () => {
  const origin = Date.parse("2026-12-21T12:00Z");
  const zero = now;
  const recorder = start({ wallClock: () => origin + (now - zero) * 1000 });
  const session = recorder.run.child("session_open");
  session.end();
  const round = recorder.run.child("round");
  wait(10);
  const monotonic = (seconds: number) => ({
    monotonic: BigInt(Math.round((zero + seconds) * 1e9)),
  });
  const turn = round.turn(session, undefined, monotonic(1));
  // the log of a harness has only the wall clock
  const call = turn.child("model_call", {}, { wall: origin + 2000 });
  call.stop({ wall: origin + 5000 });
  call.end();
  const tool = turn.tool("tool_call", "read", monotonic(5));
  tool.stop(monotonic(6));
  tool.end();
  turn.stop(monotonic(8));
  turn.end();
  const { seconds } = recorder.finish({ status: "succeeded" });
  const found = times(recorder);
  assert.deepEqual(found.turn, [1, 8]);
  assert.deepEqual(found.model_call, [2, 5]);
  assert.deepEqual(found.tool_call, [5, 6]);
  assert.equal(seconds.session, 8);
  assert.equal(seconds.model, 3);
  const text = readFileSync(recorder.file, "utf8");
  assert.match(text, /started_at":"2026-12-21T12:00:02.000Z"/);
  assert.match(text, /ended_at":"2026-12-21T12:00:05.000Z"/);
  assert.match(text, /started_at":"2026-12-21T12:00:01.000Z"/);
});

test("a time from the jail cannot leave the parent span", () => {
  const { recorder, turn } = inTurn();
  const begin = now;
  wait(4);
  const early = turn.child("model_call", {}, { monotonic: -(10n ** 30n) });
  early.stop({ monotonic: 10n ** 30n });
  early.end();
  const { model_call } = times(recorder);
  assert.equal(
    ((model_call?.[1] ?? 0) - (model_call?.[0] ?? 0)).toFixed(6),
    "4.000000",
  );
  for (const wall of [Number.NaN, 1e300, -1e300, Number.POSITIVE_INFINITY]) {
    const call = turn.child("model_call", {}, { wall });
    call.stop({ wall });
    call.end();
  }
  // a turn does not end before a call that has ended
  turn.stop({ monotonic: BigInt(Math.round(begin * 1e9)) });
  wait(3);
  const late = turn.tool("tool_call", "read");
  wait(1);
  late.end();
  turn.end();
  recorder.finish({ status: "succeeded" });
  const found = times(recorder);
  assert.equal(
    ((found.turn?.[1] ?? 0) - (found.turn?.[0] ?? 0)).toFixed(6),
    "4.000000",
  );
  // what comes after the turn stopped has no time
  assert.equal(found.tool_call?.[0], found.tool_call?.[1]);
  assert.equal(found.tool_call?.[1], found.turn?.[1]);
});

test("what follows the stop of a turn is not in the session", () => {
  const { recorder, turn } = inTurn();
  turn.tool("tool_call", "read");
  wait(2);
  turn.stop();
  turn.stop();
  wait(30);
  turn.end();
  const { seconds } = recorder.finish({ status: "succeeded" });
  assert.equal(seconds.session, 3);
  assert.equal(seconds.tool, 2);
  assert.equal(seconds.wall, 33);
});

test("the pause after each turn is not in the session", () => {
  const { recorder, turn, round, session } = inTurn();
  wait(4);
  turn.stop();
  wait(4);
  turn.end();
  const second = round.turn(session);
  wait(5);
  second.stop();
  wait(4);
  second.end();
  // it also covers a turn that started before the pause was over
  const third = round.turn(session, undefined, {
    monotonic: BigInt(Math.round((now - 1) * 1e9)),
  });
  wait(5);
  third.end();
  const summary = recorder.finish({ status: "succeeded" });
  const opened = times(recorder).session_open?.[0] ?? 0;
  const first = readTrace(recorder.file).find(
    (record) => record.type === "span" && record.name === "turn",
  );
  assert.ok(first?.type === "span");
  const before = first.start_ns / 1e9 - opened;
  assert.equal(summary.seconds.session?.toFixed(6), (before + 15).toFixed(6));
  assert.deepEqual(summarize(readTrace(recorder.file)), summary);
});

test("a span does not stop before a part that is still open", () => {
  const { recorder, turn, round } = inTurn();
  const zero = now;
  const at = (seconds: number) => ({
    monotonic: BigInt(Math.round((zero + seconds) * 1e9)),
  });
  wait(10);
  const call = turn.child("model_call", {}, at(3));
  call.stop(at(8.5));
  const tool = turn.tool("tool_call", "read", at(9));
  turn.stop(at(8));
  tool.end();
  call.end();
  // the round has stopped, and nothing in it can be later
  round.stop(at(9.5));
  const next = turn.tool("permission_request", "read");
  wait(5);
  next.end();
  turn.end();
  recorder.finish({ status: "succeeded" });
  const spans = readTrace(recorder.file).filter(({ type }) => type === "span");
  const found = times(recorder);
  assert.deepEqual(found.turn?.[1], found.tool_call?.[1]);
  for (const span of spans)
    for (const parent of spans)
      if (
        span.type === "span" &&
        parent.type === "span" &&
        span.parent_id === parent.id
      )
        assert.ok(
          parent.start_ns <= span.start_ns && span.end_ns <= parent.end_ns,
          `${span.name} in ${parent.name}`,
        );
});

test("a part cannot outlast a stopped span above its parent", () => {
  const { recorder, turn, round } = inTurn();
  wait(4);
  round.stop();
  const tool = turn.tool("tool_call", "read");
  wait(5);
  tool.end();
  turn.end();
  recorder.finish({ status: "succeeded" });
  const found = times(recorder);
  assert.equal(found.turn?.[1], found.round?.[1]);
  assert.equal(found.tool_call?.[1], found.round?.[1]);
});

test("the name of a tokenizer is cleaned once", () => {
  const { recorder, turn } = inTurn({ secrets: ["e"] });
  turn.usage({ input: { value: 1, source: "estimated" } }, "characters");
  turn.end();
  const { context } = recorder.finish({ status: "succeeded" });
  assert.equal(context["estafeta.version.tokenizer"], "charactredactedrs");
});

test("a pause that seems to be before the session does not count", () => {
  const session = (turns: number) => {
    const recorder = start({ wallClock: () => Date.parse("2026-12-21") });
    const round = recorder.run.child("round");
    wait(2);
    const open = round.child("session_open");
    wait(1);
    open.end();
    // a log in seconds instead of milliseconds
    const early = round.turn(open, undefined, { wall: 1.7e9 });
    early.stop({ wall: 1.7e9 });
    wait(1);
    early.end();
    if (turns > 1) {
      const next = round.turn(open);
      wait(20);
      next.end();
    }
    return recorder.finish({ status: "succeeded" }).seconds.session;
  };
  assert.equal(session(1), 1);
  // the pause that nobody can place counts
  assert.equal(session(2), 21);
});
