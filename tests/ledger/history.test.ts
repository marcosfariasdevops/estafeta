import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunSummary } from "../../src/generated/schemas.ts";
import {
  formatHistory,
  history,
  parseSince,
} from "../../src/ledger/history.ts";
import { check } from "../../src/validation.ts";

const count = (value: number, source = "reported", more = {}) => ({
  value,
  sources: [source],
  ...more,
});
const unknown = { sources: ["unknown"] };
let runs = 0;

/** A record of the ledger; checked, so that a wrong one fails here. */
function run(change: Record<string, unknown> = {}, profile = "daily") {
  const none = { jail_start: 1, adapter_start: 1, session_open: 1 };
  const record = {
    schema_version: 1,
    run_id: `r-${++runs}`,
    trace: "r.jsonl",
    started_at: "2026-12-24T10:00:00.000Z",
    status: "succeeded",
    observations: 0,
    rounds: 1,
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": profile,
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "codex",
      "estafeta.billing": "flat",
      "gen_ai.request.model": "m",
      "estafeta.version.estafeta": "0.0.0",
    },
    usage: {
      input: count(100),
      output: count(10),
      cache_read: count(3),
      cache_write: count(4),
      reasoning: unknown,
    },
    cost: {
      currency: "USD",
      metered: { value: 0 },
      metered_equivalent: { value: 0.1 },
      reported: null,
      quota_fraction: null,
    },
    seconds: {
      ...none,
      wall: 20,
      session: 15,
      to_first_token: 1,
      model: 10,
      tool: 2,
      permission_wait: 0,
    },
    output_tokens_per_second: 1,
    tools: {},
    permission_denials: 0,
    reliability: {
      retries: 0,
      rate_limits: 0,
      fallbacks: 0,
      fallbacks_refused: 0,
      timeouts: 0,
      exit_codes: [0],
    },
    ...change,
  };
  assert.deepEqual(check("run-summary", record, { trusted: true }), []);
  return record as unknown as RunSummary;
}
const usage = (input: object) => ({
  usage: { input, output: count(1) },
});
const cost = (
  metered: object | null,
  ...[currency]: (string | undefined)[]
) => ({
  cost: {
    ...(currency && { currency }),
    metered,
    metered_equivalent: null,
    reported: null,
    quota_fraction: null,
  },
});
const totals = (...records: RunSummary[]) => {
  const found = history({ records, skipped: [] }, "/ledger");
  assert.deepEqual(check("cli-history", found, { trusted: true }), []);
  const [profile] = found.profiles;
  assert.ok(profile);
  return profile;
};

test("the runs are added up per profile", () => {
  const found = history(
    {
      records: [
        run({}, "z"),
        run(),
        run({ status: "failed", started_at: "2026-12-25T00:00:00.000Z" }),
        run({ status: "failed", started_at: "2026-12-23T00:00:00.000Z" }),
      ],
      skipped: [{ line: 4, message: "is not valid JSON" }],
    },
    "/ledger",
  );
  assert.deepEqual(check("cli-history", found, { trusted: true }), []);
  assert.deepEqual(
    found.profiles.map(({ profile, runs }) => [profile, runs]),
    [
      ["daily", 3],
      ["z", 1],
    ],
  );
  const [daily] = found.profiles;
  assert.deepEqual(daily?.statuses, { succeeded: 1, failed: 2 });
  assert.equal(daily?.last_started_at, "2026-12-25T00:00:00.000Z");
  assert.deepEqual(daily?.tokens.input, {
    reported: { value: 300 },
    unknown_runs: 0,
  });
  assert.deepEqual(daily?.tokens.cache_read.reported, { value: 9 });
  assert.deepEqual(daily?.tokens.cache_write.reported, { value: 12 });
  assert.deepEqual(daily?.tokens.reasoning, { unknown_runs: 3 });
  assert.deepEqual(daily?.seconds, {
    wall: { value: 60, unknown_runs: 0 },
    session: { value: 45, unknown_runs: 0 },
    model: { value: 30, unknown_runs: 0 },
    tool: { value: 6, unknown_runs: 0 },
  });
  assert.deepEqual(daily?.cost, {
    metered: { amounts: {}, unknown_runs: 0 },
    metered_equivalent: { amounts: { USD: { value: 0.3 } }, unknown_runs: 0 },
  });
  assert.equal(found.skipped.length, 1);
});

test("tokens of different sources are not mixed", () => {
  const { input } = totals(
    run(usage(count(1))),
    run(usage(count(2, "backend"))),
    run(usage(count(4, "estimated", { lower_bound: true }))),
    run(usage({ value: 8, sources: ["reported", "estimated"] })),
    run(usage(unknown)),
  ).tokens;
  assert.deepEqual(input, {
    reported: { value: 1 },
    backend: { value: 2 },
    estimated: { value: 4, lower_bound: true },
    mixed: { value: 8 },
    unknown_runs: 1,
  });
});

test("money of different currencies is not added", () => {
  const { metered } = totals(
    run(cost({ value: 0.2, lower_bound: true }, "USD")),
    run(cost({ value: 0.1 }, "USD")),
    run(cost({ value: 3 }, "BRL")),
    run(cost(null)),
    // money without a currency is not known, and nothing at all is
    run(cost({ value: 1 }, undefined)),
    run(cost({ value: 0 }, undefined)),
  ).cost;
  assert.deepEqual(metered, {
    amounts: { USD: { value: 0.3, lower_bound: true }, BRL: { value: 3 } },
    unknown_runs: 2,
  });
});

test("a cost of at least nothing is not nothing", () => {
  const { metered } = totals(
    run(cost({ value: 0, lower_bound: true }, "USD")),
  ).cost;
  assert.deepEqual(metered.amounts, { USD: { value: 0, lower_bound: true } });
});

test("a run without a turn used nothing; an interrupted one is unknown", () => {
  const { usage: _, cost: __, ...rest } = run({ status: "refused" });
  const refused = { ...rest, seconds: { ...rest.seconds, model: null } };
  const none = totals(refused as RunSummary);
  assert.deepEqual(none.tokens.input, { unknown_runs: 0 });
  assert.deepEqual(none.seconds.model, { value: 0, unknown_runs: 0 });
  assert.deepEqual(none.cost.metered, { amounts: {}, unknown_runs: 0 });

  const crashed = totals(
    run({
      status: "interrupted",
      usage: { input: unknown, output: unknown },
      ...cost(null),
      seconds: { ...rest.seconds, wall: null, session: null, model: null },
    }),
  );
  assert.equal(crashed.tokens.input.unknown_runs, 1);
  assert.equal(crashed.seconds.wall.unknown_runs, 1);
  assert.equal(crashed.cost.metered.unknown_runs, 1);
});

test("a run that was recorded twice counts once, with what is known", () => {
  const ended = run();
  const crashed = {
    ...run({
      status: "interrupted",
      usage: { input: unknown, output: unknown },
    }),
    run_id: ended.run_id,
  };
  // the cleaning up after a crash can find a run that had ended
  for (const records of [
    [ended, crashed],
    [crashed, ended],
  ]) {
    const { runs: found, statuses, tokens } = totals(...records);
    assert.deepEqual([found, statuses], [1, { succeeded: 1 }]);
    assert.deepEqual(tokens.input, {
      reported: { value: 100 },
      unknown_runs: 0,
    });
  }
  const failed = { ...run({ status: "failed" }), run_id: ended.run_id };
  assert.deepEqual(totals(ended, failed).statuses, { failed: 1 });
});

test("a long ledger is added up quickly", () => {
  const record = run();
  const records = Array.from({ length: 50_000 }, (_, i) => ({
    ...record,
    run_id: `r${i}`,
  }));
  const start = performance.now();
  assert.equal(totals(...records).runs, 50_000);
  assert.ok(performance.now() - start < 3000);
});

test("the runs can be filtered by profile and time", () => {
  const records = [
    run({ started_at: "2026-12-23T23:59:59.999Z" }),
    run({ started_at: "2026-12-24T00:00:00.000Z" }),
    run({}, "other"),
  ];
  const found = history({ records, skipped: [] }, "/ledger", {
    profile: "daily",
    since: parseSince("2026-12-24"),
  });
  assert.deepEqual(
    found.profiles.map(({ profile, runs }) => [profile, runs]),
    [["daily", 1]],
  );
  assert.equal(found.since, "2026-12-24T00:00:00.000Z");
});

test("--since takes a date, or a time with its zone", () => {
  const good = [
    ["2026-12-24", "2026-12-24T00:00:00.000Z"],
    ["2026-12-24T10:00Z", "2026-12-24T10:00:00.000Z"],
    ["2026-12-24T10:00:30-03:00", "2026-12-24T13:00:30.000Z"],
  ];
  for (const [text, time] of good)
    assert.equal(parseSince(text ?? "").toISOString(), time);
  for (const text of ["", "1", "7d", "2026-12-24T10:00", "2026-02-30"])
    assert.throws(() => parseSince(text), /--since/, text);
});

test("the table shows sources, bounds and unknown runs", () => {
  const text = formatHistory(
    history(
      {
        records: [
          run(usage(count(1200))),
          run(usage(count(30, "estimated", { lower_bound: true }))),
          run(usage(unknown)),
          run(cost({ value: 0.25 }, "USD")),
        ],
        skipped: [],
      },
      "/ledger",
    ),
  );
  const [head, row] = text.split("\n");
  assert.match(
    head ?? "",
    /^PROFILE +RUNS +SUCCEEDED +INPUT .*COST +EQUIVALENT/,
  );
  assert.match(
    row ?? "",
    /^daily +4 +4 +1300 reported, >=30 estimated, 1 run unknown +3 reported, 3 runs unknown /,
  );
  assert.match(row ?? "", / USD 0\.25 +USD 0\.3, 1 run unknown$/);
  assert.equal(
    formatHistory(history({ records: [], skipped: [] }, "/l")),
    "No runs in /l\n",
  );
});

test("a small cost is not shown as nothing", () => {
  const records = [run(cost({ value: 0.0000123 }, "USD"))];
  assert.match(
    formatHistory(history({ records, skipped: [] }, "/ledger")),
    / USD 0\.000012 /,
  );
});
