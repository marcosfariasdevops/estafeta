import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type {
  ModelPrice,
  SpanStatus,
  TokenCount,
} from "../../src/generated/schemas.ts";
import { costOf } from "../../src/pricing/cost.ts";
import type { Pricing } from "../../src/pricing/table.ts";
import { readTrace } from "../../src/telemetry/reader.ts";
import { Recorder } from "../../src/telemetry/recorder.ts";
import { summarize } from "../../src/telemetry/summary.ts";
import { check } from "../../src/validation.ts";

/** DeepSeek V4.1 Flash on OpenCode Go, 2026-12-21. */
const flash: ModelPrice = {
  input: 0.15,
  output: 0.6,
  cache_read: 0.003,
  peak: {
    days: ["mon", "tue", "wed", "thu", "fri"],
    hours: [
      { from: "01:00", to: "04:00" },
      { from: "06:00", to: "10:00" },
    ],
    factor: 2,
  },
};
/** GPT-5.6 Luna on the API of OpenAI, 2026-12-21. */
const luna: ModelPrice = {
  input: 0.2,
  output: 1.2,
  cache_read: 0.02,
  cache_write: 0.25,
  above: [
    {
      context: 272_000,
      input: 0.4,
      output: 1.8,
      cache_read: 0.04,
      cache_write: 0.5,
    },
  ],
};

const known = (value: number): TokenCount => ({ value, sources: ["reported"] });
const unknown: TokenCount = { sources: ["unknown"] };
const counts = (
  input: number,
  output: number,
  read: TokenCount = known(0),
  write: TokenCount = known(0),
) => ({
  input: known(input),
  output: known(output),
  cache_read: read,
  cache_write: write,
  reasoning: unknown,
});
/** From this time on 2026-12-21, a Monday. */
const at = (from: string, to = from, day = "2026-12-21") => ({
  start: Date.parse(`${day}T${from}Z`),
  end: Date.parse(`${day}T${to}Z`),
  oneRequest: false,
});
const noon = at("12:00");

test("the cost matches what OpenCode Go returned for the same request", () => {
  // docs/spikes/backends.md: list_cost of 38 input and 9 output tokens
  assert.deepEqual(costOf(counts(38, 9), flash, noon), { value: 0.0000111 });
});

test("the cost matches a calculation by hand", () => {
  // 10,000 × 0.20 + 80,000 × 0.02 + 10,000 × 0.25 + 5,000 × 1.20 = 12,100
  // and a write that lasts longer costs more
  assert.deepEqual(
    costOf(counts(100_000, 5000, known(80_000), known(10_000)), luna, noon),
    { value: 0.0121, lower_bound: true },
  );
});

test("a cache write is a lower bound of what Claude Code reported", () => {
  // spikes/acpx-cli/samples/claude-s1.jsonl: 0.00174733 with a cache of one hour
  const haiku = {
    input: 0.1,
    output: 0.5,
    cache_read: 0.01,
    cache_write: 0.125,
  };
  assert.deepEqual(
    costOf(counts(20_605, 18, known(11_903), known(7491)), haiku, noon),
    { value: 0.001185505, lower_bound: true },
  );
});

test("a lower bound of any count is one of the cost", () => {
  const least = (value: number): TokenCount => ({
    ...known(value),
    lower_bound: true,
  });
  const base = counts(1000, 100, known(500));
  assert.deepEqual(costOf(base, flash, noon), { value: 0.0001365 });
  for (const changed of [{ input: least(1000) }, { output: least(100) }])
    assert.deepEqual(costOf({ ...base, ...changed }, flash, noon), {
      value: 0.0001365,
      lower_bound: true,
    });
  // more of the input can have come from the cache
  assert.deepEqual(costOf({ ...base, cache_read: least(500) }, flash, noon), {
    value: 0.000063,
    lower_bound: true,
  });
});

test("peak hours multiply the price", () => {
  const value = (period: ReturnType<typeof at>) =>
    costOf(counts(1_000_000, 0), flash, period);
  assert.deepEqual(value(at("00:59")), { value: 0.15 });
  assert.deepEqual(value(at("01:00")), { value: 0.3 });
  assert.deepEqual(value(at("03:59:59")), { value: 0.3 });
  assert.deepEqual(value(at("04:00")), { value: 0.15 });
  assert.deepEqual(value(at("07:00", "07:00", "2026-12-20")), { value: 0.15 });
  // no telling on which side the tokens were used
  const lower = { value: 0.15, lower_bound: true };
  assert.deepEqual(value(at("00:30", "01:30")), lower);
  assert.deepEqual(value(at("00:30", "05:00")), lower);
});

test("a large request has its own price, and a large turn a lower bound", () => {
  const large = counts(300_000, 1000);
  assert.deepEqual(costOf(large, luna, { ...noon, oneRequest: true }), {
    value: 0.1218,
  });
  assert.deepEqual(costOf(large, luna, noon), {
    value: 0.0612,
    lower_bound: true,
  });
});

test("the largest size that the request is above gives the price", () => {
  const [first] = luna.above ?? [];
  assert.ok(first);
  const above = [first, { ...first, context: 500_000, input: 1 }];
  const cost = (input: number) =>
    costOf(counts(input, 0), { ...luna, above }, { ...noon, oneRequest: true });
  assert.deepEqual(cost(272_000), { value: 0.0544 });
  assert.deepEqual(cost(500_000), { value: 0.2 });
  assert.deepEqual(cost(600_000), { value: 0.6 });
});

test("what is not known about the cache gives a lower bound", () => {
  const cost = (read: TokenCount, write: TokenCount, price = luna) =>
    costOf(counts(100_000, 0, read, write), price, noon);
  assert.deepEqual(cost(unknown, known(0)), {
    value: 0.002,
    lower_bound: true,
  });
  assert.deepEqual(cost(known(0), unknown), { value: 0.02, lower_bound: true });
  // at the price of the input, a write that lasts longer can still cost more
  assert.deepEqual(cost(known(0), unknown, { ...luna, cache_write: 0.2 }), {
    value: 0.02,
    lower_bound: true,
  });
  // without a price for writes there is nothing to miss
  assert.deepEqual(cost(known(0), unknown, flash), { value: 0.015 });
  assert.equal(cost(known(0), known(5), flash), undefined);
  assert.equal(cost(known(5), known(0), { input: 1, output: 1 }), undefined);
  assert.equal(cost(known(100_001), known(0)), undefined);
  const estimated = {
    ...counts(10, 0, known(1000)),
    input: {
      value: 10,
      sources: ["estimated" as const],
      lower_bound: true as const,
    },
  };
  assert.deepEqual(costOf(estimated, luna, noon), {
    value: 0.00002,
    lower_bound: true,
  });
  assert.equal(
    costOf({ ...counts(1, 1), output: unknown }, luna, noon),
    undefined,
  );
});

let directory: string;
let runs = 0;
before(() => {
  directory = mkdtempSync(join(tmpdir(), "estafeta-"));
});
after(() => rmSync(directory, { recursive: true }));

const price = { currency: "USD", model: luna };
const go: Pricing = {
  billing: "flat",
  version: "0123456789ab",
  account: "go",
  mayOverflow: false,
  price,
  limits: { five_hours: 3, week: 7.5, month: 15 },
};
const metered: Pricing = {
  billing: "metered",
  version: "0123456789ab",
  account: "api",
  mayOverflow: false,
  price,
};
const context = {
  "estafeta.contract.id": "x",
  "estafeta.contract.kind": "locate" as const,
  "estafeta.profile": "p",
  "gen_ai.agent.name": "codex",
  "estafeta.backend": "b",
  "estafeta.billing": "flat" as const,
  "gen_ai.request.model": "m",
  "estafeta.version.estafeta": "0.0.0",
};
let wall = Date.parse("2026-12-21T12:00Z");
const start = () =>
  new Recorder({
    runId: `cost-${++runs}`,
    context,
    directory,
    wallClock: () => wall,
  });
const reported = (value: number) => ({ value, source: "reported" as const });
const use = {
  input: reported(100_000),
  output: reported(5000),
  cache_read: reported(80_000),
  cache_write: reported(0),
};
/** Runs one turn per pricing, and returns the costs and the file. */
function run(
  pricings: (Pricing | undefined)[],
  { below, status = "ok" }: { below?: boolean; status?: SpanStatus } = {},
) {
  const recorder = start();
  const session = recorder.run.child("session_open");
  session.end();
  const round = recorder.run.child("round");
  for (const pricing of pricings) {
    const turn = round.turn(session, pricing);
    turn.usage(use);
    turn.reportedCost(0.5, "USD");
    turn.end(status);
  }
  const summary = recorder.finish({
    status: "succeeded",
    ...(below !== undefined && { planStayedBelowLimit: below }),
  });
  assert.deepEqual(check("run-summary", summary, { trusted: true }), []);
  assert.deepEqual(summarize(readTrace(recorder.file)), summary);
  return { cost: summary.cost, summary, file: recorder.file };
}

test("each kind of billing has its own cost", () => {
  const base = {
    currency: "USD",
    metered_equivalent: { value: 0.0116 },
    reported: { value: 0.5, currency: "USD" },
  };
  assert.deepEqual(run([metered]).cost, {
    ...base,
    metered: { value: 0.0116 },
    quota_fraction: null,
  });
  assert.deepEqual(run([{ ...metered, billing: "free" }]).cost, {
    ...base,
    metered: { value: 0 },
    quota_fraction: null,
  });
  const flat = run([go]).cost;
  assert.deepEqual(flat?.metered, { value: 0 });
  assert.deepEqual(flat?.metered_equivalent, { value: 0.0116 });
  assert.deepEqual(flat?.quota_fraction, {
    five_hours: 0.003866666667,
    week: 0.001546666667,
    month: 0.000773333333,
  });
});

test("model calls with their own counts are priced one by one", () => {
  const recorder = start();
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, metered);
  for (const input of [300_000, 200_000]) {
    const call = turn.child("model_call");
    call.usage({
      input: reported(input),
      output: reported(0),
      cache_read: reported(0),
      cache_write: reported(0),
    });
    call.end();
  }
  turn.end();
  const { cost } = recorder.finish({ status: "succeeded" });
  // 300,000 × 0.40 + 200,000 × 0.20: only the first one is large
  assert.deepEqual(cost?.metered, { value: 0.16 });
});

test("a plan that may overflow costs nothing only when it had room", () => {
  const may = { ...go, mayOverflow: true };
  assert.equal(run([may]).cost?.metered, null);
  assert.equal(run([may], { below: false }).cost?.metered, null);
  assert.deepEqual(run([may], { below: true }).cost?.metered, { value: 0 });
  assert.deepEqual(run([may, metered], { below: true }).cost?.metered, {
    value: 0.0116,
  });
});

test("a turn without a price makes the total unknown", () => {
  const { price: _, limits: __, ...noPrice } = go;
  const { cost } = run([go, noPrice]);
  assert.deepEqual(cost?.metered, { value: 0 });
  assert.equal(cost?.metered_equivalent, null);
  assert.equal(cost?.quota_fraction, null);
  assert.equal(run([undefined]).cost?.metered, null);
  const euro = { ...go, price: { currency: "EUR", model: luna } };
  assert.equal(run([go, euro]).cost?.metered_equivalent, null);
});

test("an interrupted run has no known cost", () => {
  const records = readTrace(run([go]).file).slice(0, -1);
  assert.deepEqual(summarize(records).cost, {
    metered: null,
    metered_equivalent: null,
    reported: null,
    quota_fraction: null,
  });
});

test("a turn that did not end well has a lower bound as its cost", () => {
  // all of the input can have come from the cache: 100,000 × 0.02 + 5,000 × 1.20
  const least = { value: 0.008, lower_bound: true };
  for (const status of ["cancelled", "error"] as const) {
    const { cost, summary } = run([metered], { status });
    assert.deepEqual(cost?.metered, least);
    assert.deepEqual(cost?.metered_equivalent, least);
    assert.equal(summary.usage?.output.lower_bound, true);
  }
  const { cost } = run([go, { ...go }], { status: "cancelled" });
  assert.deepEqual(cost?.metered, { value: 0 });
  assert.equal(cost?.quota_fraction_is_lower_bound, true);
  // one lower bound is enough for the sum
  const recorder = start();
  const session = recorder.run.child("session_open");
  const round = recorder.run.child("round");
  for (const status of ["cancelled", "ok"] as const) {
    const turn = round.turn(session, metered);
    turn.usage(use);
    turn.end(status);
  }
  assert.deepEqual(recorder.finish({ status: "failed" }).cost?.metered, {
    value: 0.0196,
    lower_bound: true,
  });
});

for (const status of ["cancelled", "error"] as const)
  test(`a turn that ended as ${status} has a lower bound even when its calls are complete`, () => {
    const recorder = start();
    const session = recorder.run.child("session_open");
    const turn = recorder.run.child("round").turn(session, metered);
    const call = turn.child("model_call");
    call.usage(use);
    call.end();
    turn.end(status);
    const { cost, usage, ...summary } = recorder.finish({ status: "failed" });
    assert.deepEqual(cost?.metered, { value: 0.0116, lower_bound: true });
    for (const metric of ["input", "output", "cache_read"] as const)
      assert.deepEqual(usage?.[metric], {
        value: use[metric].value,
        sources: ["reported"],
        lower_bound: true,
      });
    assert.equal(summary.output_rate_is_lower_bound, true);
    const written = readTrace(recorder.file).find(
      (record) => record.type === "span" && record.name === "turn",
    );
    assert.ok(written?.type === "span");
    assert.equal(
      written.attributes["estafeta.output_tokens_per_second.lower_bound"],
      true,
    );
  });

test("a call that failed makes the cost of a good turn a lower bound", () => {
  const recorder = start();
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, metered);
  for (const status of ["error", "ok"] as const) {
    const call = turn.child("model_call");
    call.usage(use);
    call.end(status);
  }
  turn.end();
  // 0.008 of the call that failed, and 0.0116
  assert.deepEqual(recorder.finish({ status: "succeeded" }).cost?.metered, {
    value: 0.0196,
    lower_bound: true,
  });
});

test("a turn and its calls have the time that decided the price", () => {
  const before = Date.now();
  const recorder = new Recorder({ runId: "clock", context, directory });
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session);
  turn.child("model_call").end();
  turn.end();
  recorder.finish({ status: "succeeded" });
  const timed = readTrace(recorder.file).flatMap((record) =>
    record.type === "span" && record.attributes["estafeta.time.started_at"]
      ? [record]
      : [],
  );
  assert.deepEqual(
    timed.map(({ name }) => name),
    ["model_call", "turn"],
  );
  for (const { attributes } of timed) {
    const start = Date.parse(attributes["estafeta.time.started_at"] ?? "");
    const end = Date.parse(attributes["estafeta.time.ended_at"] ?? "");
    assert.ok(before <= start && start <= end && end <= Date.now());
  }
});

test("the wall clock at the turn or the call decides the peak price", () => {
  const pricing = { ...metered, price: { currency: "USD", model: flash } };
  const cost = (from: string, to: string, calls: boolean) => {
    wall = Date.parse("2026-12-21T00:00Z");
    const recorder = start();
    const session = recorder.run.child("session_open");
    wall = Date.parse(`2026-12-21T${from}Z`);
    const turn = recorder.run.child("round").turn(session, pricing);
    const span = calls ? turn.child("model_call") : turn;
    span.usage({
      ...use,
      input: reported(1_000_000),
      cache_read: reported(0),
      output: reported(0),
    });
    wall = Date.parse(`2026-12-21T${to}Z`);
    span.end();
    // the end of the turn says nothing about a call with its own time
    if (calls) wall = Date.parse("2026-12-21T12:00Z");
    turn.end();
    const { cost } = recorder.finish({ status: "succeeded" });
    const written = readTrace(recorder.file).find(
      (record) =>
        record.type === "span" &&
        record.name === (calls ? "model_call" : "turn"),
    );
    assert.ok(written?.type === "span");
    const { attributes } = written;
    const time = (clock: string) => `2026-12-21T${clock}:00.000Z`;
    assert.equal(attributes["estafeta.time.started_at"], time(from));
    assert.equal(attributes["estafeta.time.ended_at"], time(to));
    return cost?.metered;
  };
  for (const calls of [false, true]) {
    assert.deepEqual(cost("02:00", "03:00", calls), { value: 0.3 });
    assert.deepEqual(cost("11:00", "11:30", calls), { value: 0.15 });
    assert.deepEqual(cost("03:30", "04:30", calls), {
      value: 0.15,
      lower_bound: true,
    });
  }
});

test("calls are used only when they have both the input and the output", () => {
  const recorder = start();
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, metered);
  const call = turn.child("model_call");
  call.usage({ input: reported(1000), cache_read: reported(0) });
  call.end();
  turn.usage({ output: reported(100), cache_write: reported(0) });
  turn.end();
  // 1,000 × 0.20 + 100 × 1.20
  assert.deepEqual(recorder.finish({ status: "succeeded" }).cost?.metered, {
    value: 0.00032,
  });
});

test("the use of two plans is not added", () => {
  assert.ok(run([go, go]).cost?.quota_fraction);
  assert.equal(
    run([go, { ...go, account: "other" }]).cost?.quota_fraction,
    null,
  );
});

test("a run with prices has the version of its table", () => {
  const version = (pricing?: Pricing) =>
    run([pricing]).summary.context["estafeta.version.prices"];
  assert.equal(version(go), "0123456789ab");
  assert.equal(version(), undefined);
});

test("a secret does not break a currency", () => {
  const recorder = new Recorder({
    runId: "secret",
    context,
    directory,
    secrets: ["USD"],
  });
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, metered);
  turn.usage(use);
  turn.reportedCost(1, "USD");
  turn.end();
  const { cost } = recorder.finish({ status: "succeeded" });
  assert.equal(cost?.currency, "USD");
  assert.equal(cost?.reported?.currency, "USD");
});

test("a reported cost that is malformed is unknown", () => {
  for (const [value, currency] of [
    [-1, "USD"],
    ["1", "USD"],
    [1, "dollars"],
  ]) {
    const recorder = start();
    const session = recorder.run.child("session_open");
    const turn = recorder.run.child("round").turn(session);
    turn.reportedCost(3, "USD");
    turn.reportedCost(value, currency);
    turn.end();
    const { cost } = recorder.finish({ status: "succeeded" });
    assert.equal(cost?.reported, null);
  }
});

/** A turn of Claude Code: its own model, and one that it used on the side. */
const small: Pricing = {
  ...metered,
  price: { currency: "USD", model: { input: 0.1, output: 0.5 } },
};
const exact = (input: number, output: number) => ({
  input: reported(input),
  output: reported(output),
  cache_read: reported(0),
  cache_write: reported(0),
});
function twoModels(
  prices: (Pricing | undefined)[],
  {
    own = metered,
    turnUsage,
    turnModel,
    estimator,
    unnamed,
  }: {
    own?: Pricing;
    turnUsage?: object;
    turnModel?: string;
    estimator?: string;
    unnamed?: boolean;
  } = {},
) {
  const recorder = start();
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, own);
  if (turnModel) turn.answeredBy(turnModel);
  // cancelled before anything of it was known
  if (unnamed) turn.child("model_call").end("cancelled");
  for (const [i, pricing] of prices.entries()) {
    const call = turn.child("model_call");
    call.answeredBy(["sonnet", "haiku"][i]);
    if (pricing) call.price(pricing);
    call.usage(exact(1000, 100));
    call.end();
  }
  if (turnUsage) turn.usage(turnUsage, estimator);
  turn.end();
  return recorder.finish({ status: "succeeded" }).cost;
}

test("a turn that names two models has a price for each, or no cost", () => {
  // 1,000 × 0.20 + 100 × 1.20, and 1,000 × 0.10 + 100 × 0.50
  assert.deepEqual(twoModels([metered, small])?.metered, { value: 0.00047 });
  assert.equal(twoModels([undefined, undefined])?.metered, null);
  assert.equal(twoModels([undefined, small])?.metered, null);
  const { price: _, ...none } = small;
  assert.equal(twoModels([metered, none])?.metered, null);
  const euro = { ...small, price: { currency: "EUR", model: luna } };
  assert.equal(twoModels([metered, euro])?.metered, null);
  // one model has the price of the turn
  assert.deepEqual(twoModels([undefined])?.metered, { value: 0.00032 });
});

test("the total of a turn does not hide the prices of its calls", () => {
  // the total of Claude Code leaves out the call on the side
  const less = twoModels([metered, small], { turnUsage: exact(1000, 100) });
  assert.deepEqual(less?.metered, { value: 0.00047 });
  const more = twoModels([metered, small], { turnUsage: exact(9000, 100) });
  assert.deepEqual(more?.metered, { value: 0.00047, lower_bound: true });
  assert.equal(
    twoModels([undefined, undefined], { turnUsage: exact(2000, 200) })?.metered,
    null,
  );
});

test("the model that the turn names counts as well", () => {
  const side = (options: object) =>
    twoModels([undefined], { turnModel: "opus", ...options })?.metered;
  assert.equal(side({}), null);
  assert.equal(side({ turnUsage: exact(1_000_000, 0) }), null);
  assert.deepEqual(side({ turnModel: "sonnet" }), { value: 0.00032 });
  assert.deepEqual(twoModels([small], { turnModel: "opus" })?.metered, {
    value: 0.00015,
  });
});

test("a weaker count of the turn does not mark an exact cost", () => {
  const estimate = {
    input: { value: 9000, source: "estimated" },
    output: { value: 900, source: "estimated" },
  };
  for (const price of [undefined, metered])
    assert.deepEqual(
      twoModels([price], { turnUsage: estimate, estimator: "characters" })
        ?.metered,
      { value: 0.00032 },
    );
});

test("a call that ended without a name or a token is no other model", () => {
  assert.deepEqual(
    twoModels([undefined], { unnamed: true, turnUsage: exact(1000, 100) })
      ?.metered,
    { value: 0.00032 },
  );
});

test("each model uses its own part of a plan", () => {
  const side = { ...go, limits: { five_hours: 1, week: 1, month: 1 } };
  const cost = twoModels([go, side], { own: go });
  assert.deepEqual(cost?.metered, { value: 0 });
  // 0.00032 / 15 + 0.00032 / 1
  assert.equal(cost?.quota_fraction?.month, 0.000341333333);
});

test("counts of several requests have the lower price and a mark", () => {
  const cost = (several: boolean) => {
    const recorder = start();
    const session = recorder.run.child("session_open");
    const turn = recorder.run.child("round").turn(session, metered);
    const call = turn.child(
      "model_call",
      several ? { "estafeta.usage.several_requests": true } : {},
    );
    call.usage(exact(300_000, 0));
    call.end();
    turn.end();
    return recorder.finish({ status: "succeeded" });
  };
  assert.deepEqual(cost(false).cost?.metered, { value: 0.12 });
  const total = cost(true);
  assert.deepEqual(total.cost?.metered, { value: 0.06, lower_bound: true });
  // nobody knows when the requests ran
  assert.equal(total.seconds.model, null);
  assert.equal(total.output_tokens_per_second, null);
});

test("several requests can have run at any time of the turn", () => {
  wall = Date.parse("2026-12-21T03:30Z");
  const recorder = start();
  const session = recorder.run.child("session_open");
  const turn = recorder.run
    .child("round")
    .turn(session, { ...metered, price: { currency: "USD", model: flash } });
  wall = Date.parse("2026-12-21T04:30Z");
  const call = turn.child("model_call", {
    "estafeta.usage.several_requests": true,
  });
  call.usage(exact(1_000_000, 0));
  call.end();
  turn.end();
  assert.deepEqual(recorder.finish({ status: "succeeded" }).cost?.metered, {
    value: 0.15,
    lower_bound: true,
  });
});

test("only a model call has a price of its own", () => {
  const recorder = start();
  assert.throws(() => recorder.run.price(metered), /only a model call/);
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session);
  // without a price for the turn, this one would be ignored
  assert.throws(
    () => turn.child("model_call").price(metered),
    /pricing of its turn/,
  );
  assert.throws(
    () => turn.set({ "estafeta.usage.several_requests": true }),
    /only a model call/,
  );
  assert.throws(
    () =>
      recorder.run.child("round", { "estafeta.usage.several_requests": true }),
    /only a model call/,
  );
});

test("a run that crashed after a priced turn names its price table", () => {
  const records = readTrace(run([go]).file);
  const { context } = summarize(records.slice(0, -1));
  assert.equal(context["estafeta.version.prices"], "0123456789ab");
});

test("a turn on a flat plan without prices makes the quota unknown", () => {
  assert.equal(run([go, undefined]).cost?.quota_fraction, null);
  // a turn that no plan pays for says nothing about the quota
  const recorder = start();
  const session = recorder.run.child("session_open");
  const first = recorder.run.child("round").turn(session, go);
  first.usage(use);
  first.end();
  const review = recorder.run.child("round");
  review.describe({ "estafeta.billing": "metered" });
  review.turn(session).end();
  assert.ok(recorder.finish({ status: "succeeded" }).cost?.quota_fraction);
});
