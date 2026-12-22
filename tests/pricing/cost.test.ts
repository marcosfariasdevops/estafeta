import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ModelPrice, TokenCount } from "../../src/generated/schemas.ts";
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
  assert.deepEqual(
    costOf(counts(100_000, 5000, known(80_000), known(10_000)), luna, noon),
    { value: 0.0121 },
  );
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
  mayOverflow: false,
  price,
  limits: { five_hours: 3, week: 7.5, month: 15 },
};
const reported = (value: number) => ({ value, source: "reported" as const });
const use = {
  input: reported(100_000),
  output: reported(5000),
  cache_read: reported(80_000),
  cache_write: reported(10_000),
};
/** Runs one turn per pricing, and returns the costs and the file. */
function run(pricings: (Pricing | undefined)[], planHadRoom?: boolean) {
  const recorder = new Recorder({
    runId: `cost-${++runs}`,
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "p",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "b",
      "estafeta.billing": "flat",
      "gen_ai.request.model": "m",
      "estafeta.version.estafeta": "0.0.0",
    },
    directory,
  });
  const session = recorder.run.child("session_open");
  session.end();
  const round = recorder.run.child("round");
  for (const pricing of pricings) {
    const turn = round.turn(session, pricing);
    turn.usage(use);
    turn.reportedCost(0.5, "USD");
    turn.end();
  }
  const summary = recorder.finish({
    status: "succeeded",
    ...(planHadRoom !== undefined && { planHadRoom }),
  });
  assert.deepEqual(check("run-summary", summary, { trusted: true }), []);
  assert.deepEqual(summarize(readTrace(recorder.file)), summary);
  return { cost: summary.cost, file: recorder.file };
}

test("each kind of billing has its own cost", () => {
  const metered: Pricing = { billing: "metered", mayOverflow: false, price };
  const base = {
    currency: "USD",
    metered_equivalent: { value: 0.0121 },
    reported: { value: 0.5, currency: "USD" },
  };
  assert.deepEqual(run([metered]).cost, {
    ...base,
    metered: { value: 0.0121 },
    quota_fraction: null,
  });
  assert.deepEqual(run([{ ...metered, billing: "free" }]).cost, {
    ...base,
    metered: { value: 0 },
    quota_fraction: null,
  });
  const flat = run([go]).cost;
  assert.deepEqual(flat?.metered, { value: 0 });
  assert.deepEqual(flat?.metered_equivalent, { value: 0.0121 });
  assert.deepEqual(flat?.quota_fraction, {
    five_hours: 0.004033333333,
    week: 0.001613333333,
    month: 0.000806666667,
  });
});

test("model calls with their own counts are priced one by one", () => {
  const recorder = new Recorder({
    runId: "calls",
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "p",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "b",
      "estafeta.billing": "metered",
      "gen_ai.request.model": "m",
      "estafeta.version.estafeta": "0.0.0",
    },
    directory,
  });
  const session = recorder.run.child("session_open");
  const metered: Pricing = { billing: "metered", mayOverflow: false, price };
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
  const { cost } = recorder.finish({ status: "succeeded" });
  // 300,000 × 0.40 + 200,000 × 0.20: only the first one is large
  assert.deepEqual(cost?.metered, { value: 0.16 });
});

test("a plan that may overflow costs nothing only when it had room", () => {
  const may = { ...go, mayOverflow: true };
  assert.equal(run([may]).cost?.metered, null);
  assert.equal(run([may], false).cost?.metered, null);
  assert.deepEqual(run([may], true).cost?.metered, { value: 0 });
  const metered: Pricing = { billing: "metered", mayOverflow: false, price };
  assert.deepEqual(run([may, metered], true).cost?.metered, { value: 0.0121 });
});

test("a turn without a price makes the total unknown", () => {
  const { cost } = run([go, { billing: "flat", mayOverflow: false }]);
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
