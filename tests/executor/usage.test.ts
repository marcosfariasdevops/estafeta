import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { ResolvedSession } from "../../src/config/resolve.ts";
import { SessionLog } from "../../src/executor/session-log.ts";
import { SessionUsage } from "../../src/executor/usage.ts";
import type {
  Harness,
  RunContext,
  RunSummary,
} from "../../src/generated/schemas.ts";
import { loadPrices } from "../../src/pricing/table.ts";
import { Recorder } from "../../src/telemetry/recorder.ts";

type Usage = NonNullable<RunSummary["usage"]>;
const prices = loadPrices();
const spikes = new URL("../../spikes/", import.meta.url);
const directory = mkdtempSync(join(tmpdir(), "estafeta-usage-"));
after(() => rmSync(directory, { recursive: true }));
let runs = 0;

const linesOf = (file: string) =>
  readFileSync(new URL(file, spikes), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
/** What the agent sent in a recorded run. */
const messagesOf = (name: string): unknown[] =>
  linesOf(`acpx-cli/samples/${name}.jsonl`)
    .map(({ event }) => event)
    .filter(Boolean);

function sessionOf(
  harness: Harness,
  model: string,
  billing: "flat" | "metered" = "metered",
): Pick<ResolvedSession, "harness" | "model" | "backend"> {
  return {
    harness,
    model,
    backend: {
      name: harness,
      provider: "p",
      billing,
      needsAuthorization: false,
    },
  };
}
const text = { prompt: "Say ready.", answer: "ready" };

/** Records turns of one session, and returns the summary and the spans. */
async function record(
  session: ReturnType<typeof sessionOf>,
  turns: { messages: unknown[]; status?: "error"; errorCode?: string }[],
  log?: SessionLog,
) {
  const context: RunContext = {
    "estafeta.contract.id": "a",
    "estafeta.contract.kind": "locate",
    "estafeta.profile": "daily",
    "gen_ai.agent.name": session.harness,
    "estafeta.backend": session.backend.name,
    "estafeta.billing": session.backend.billing,
    "gen_ai.request.model": session.model,
    "estafeta.version.estafeta": "0.0.0",
  };
  const recorder = new Recorder({ runId: `u-${++runs}`, context, directory });
  const opened = recorder.run.child("session_open");
  opened.end();
  const round = recorder.run.child("round");
  const usage = new SessionUsage(session, prices, log);
  for (const turn of turns)
    await usage.end(round.turn(opened, usage.pricing), { text, ...turn });
  round.end();
  const summary = recorder.finish({ status: "succeeded" });
  const spans = readFileSync(recorder.file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return {
    tokens: summary.usage as Required<Usage>,
    turns: spans.filter(({ name }) => name === "turn"),
    calls: spans.filter(({ name }) => name === "model_call"),
  };
}
const reported = (value: number) => ({ value, sources: ["reported"] });

for (const [sample, harness, model, input, output, read, write, reasoning] of [
  [
    "opencode-s1",
    "opencode",
    "opencode-go/deepseek-v4.1-flash",
    4905,
    2,
    384,
    0,
    0,
  ],
  ["codex-s3", "codex", "gpt-5.6-luna", 44054, 355, 41206, 0, 44],
  [
    "claude-s1",
    "claude",
    "claude-haiku-5-5",
    20605,
    18,
    11903,
    7491,
    undefined,
  ],
  [
    "antigravity-s3",
    "antigravity",
    "gemini-4-hydrogen",
    37315,
    248,
    20482,
    0,
    128,
  ],
] as const)
  test(`${sample} gives the counts of ADR 0004`, async () => {
    const { tokens } = await record(sessionOf(harness, model), [
      { messages: messagesOf(sample) },
    ]);
    assert.deepEqual(tokens, {
      input: reported(input),
      output: reported(output),
      cache_read: reported(read),
      cache_write: reported(write),
      reasoning:
        reasoning === undefined
          ? { sources: ["unknown"] }
          : reported(reasoning),
    });
  });

test("the counts of every recorded run add up to its total", async () => {
  const names = readdirSync(new URL("acpx-cli/samples/", spikes));
  for (const file of names) {
    const name = file.replace(".jsonl", "");
    const harness = /^(opencode|codex|claude|antigravity)/.exec(name)?.[0];
    if (!harness) continue;
    const messages = messagesOf(name);
    const { tokens } = await record(sessionOf(harness as Harness, "m"), [
      { messages },
    ]);
    const { usage, stopReason, _meta } = messages
      .map((message) => (message as { result?: Answer }).result)
      .findLast((result) => result?.usage) as Answer;
    const models = _meta?.quota?.model_usage ?? [{ token_count: usage }];
    assert.equal(
      Number(tokens.input.value) + Number(tokens.output.value),
      models.reduce((sum, part) => sum + part.token_count.totalTokens, 0),
      name,
    );
    // Codex ends a refused edit as a cancelled turn
    const partial = stopReason === "cancelled" || undefined;
    assert.equal(tokens.input.lower_bound, partial, name);
  }
});

test("OpenCode has its reasoning added to its output", async () => {
  const { tokens } = await record(sessionOf("opencode", "m"), [
    {
      messages: [
        response({
          inputTokens: 7029,
          outputTokens: 98,
          thoughtTokens: 34,
          cachedReadTokens: 13824,
          totalTokens: 20985,
        }),
      ],
    },
  ]);
  assert.equal(tokens.input.value, 20853);
  assert.equal(tokens.output.value, 132);
  assert.equal(tokens.reasoning.value, 34);
});

test("Claude Code includes its hidden call, at the price of its own model", async () => {
  const messages = [
    response(
      {
        inputTokens: 100,
        outputTokens: 10,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        totalTokens: 110,
      },
      [
        ["claude-opus-5-6", 100, 10],
        ["claude-haiku-5-5", 1000, 20],
      ],
    ),
  ];
  const { tokens, turns, calls } = await record(
    sessionOf("claude", "claude-opus-5-6"),
    [{ messages }],
  );
  assert.equal(tokens.input.value, 1100);
  assert.equal(tokens.output.value, 30);
  assert.deepEqual(
    calls.map(({ context }) => context["gen_ai.response.model"]),
    ["claude-opus-5-6", "claude-haiku-5-5"],
  );
  for (const { attributes } of calls)
    assert.equal(attributes["estafeta.usage.several_requests"], true);
  const rate = (model: string) =>
    prices.backends.anthropic?.models[model] as {
      input: number;
      output: number;
    };
  const [opus, haiku] = [rate("claude-opus-5-6"), rate("claude-haiku-5-5")];
  const cost =
    (100 * opus.input +
      10 * opus.output +
      1000 * haiku.input +
      20 * haiku.output) /
    1e6;
  assert.ok(
    Math.abs(turns[0].attributes["estafeta.cost.metered"] - cost) < 1e-9,
  );
  assert.equal(turns[0].attributes["estafeta.time.model"], undefined);
});

test("a cancelled turn has lower bounds and no reported zeros", async () => {
  const { event } = linesOf("acpx-runtime/records/claude-1.jsonl").find(
    ({ event }) => event?.step === "cancel" && event.what === "turn end",
  );
  const zeros = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 0,
  };
  const { tokens, turns } = await record(
    sessionOf("claude", "claude-haiku-5-5"),
    [
      {
        messages: [
          {
            result: {
              stopReason: "cancelled",
              usage: zeros,
              _meta: event.result._meta,
            },
          },
        ],
      },
    ],
  );
  assert.equal(turns[0].status, "cancelled");
  assert.deepEqual(tokens.input, { ...reported(21267), lower_bound: true });
  assert.deepEqual(tokens.output, { ...reported(1761), lower_bound: true });
  assert.equal(turns[0].attributes["estafeta.cost.metered.lower_bound"], true);
  assert.equal(turns[0].attributes["gen_ai.usage.input_tokens"], undefined);
});

test("a cancelled turn without any usage is estimated", async () => {
  const zeros = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const [harness, result] of [
    ["codex", { _meta: { quota: { token_count: null, model_usage: [] } } }],
    ["claude", { usage: zeros, _meta: { quota: { model_usage: [] } } }],
    ["opencode", {}],
  ] as const) {
    const { tokens } = await record(sessionOf(harness, "m"), [
      { messages: [{ result: { stopReason: "cancelled", ...result } }] },
    ]);
    assert.deepEqual(tokens.input.sources, ["estimated"]);
    assert.ok((tokens.input.value ?? 0) > 0);
  }
});

test("a turn that timed out keeps what Antigravity said on the way", async () => {
  const messages = messagesOf("antigravity-s3").filter(
    (message) =>
      !(message as { result?: { stopReason?: string } }).result?.stopReason,
  );
  const { tokens, turns } = await record(
    sessionOf("antigravity", "gemini-4-hydrogen"),
    [{ messages, status: "error", errorCode: "timeout" }],
  );
  assert.equal(turns[0].status, "error");
  assert.equal(turns[0].error_code, "timeout");
  assert.deepEqual(tokens.input, { ...reported(37315), lower_bound: true });
});

test("a turn without an answer is an error", async () => {
  const { turns } = await record(sessionOf("codex", "m"), [{ messages: [] }]);
  assert.equal(turns[0].status, "error");
});

test("the cost of the session becomes the cost of each turn", async () => {
  const turn = (amount?: unknown, stopReason = "end_turn") => ({
    messages: [
      ...(amount === undefined ? [] : [cost(amount)]),
      { result: { stopReason } },
    ],
  });
  const costs = async (...turns: ReturnType<typeof turn>[]) =>
    (await record(sessionOf("claude", "m"), turns)).turns.map(
      ({ attributes }) => attributes["estafeta.cost.reported"],
    );
  // recorded: spikes/acpx-runtime/records/claude-1.jsonl
  assert.deepEqual(
    await costs(turn(0.0013284500000000001), turn(0.00159865)),
    [0.00132845, 0.0002702],
  );
  // after one that is unknown or a lower bound the next is unknown, and no other
  assert.deepEqual(await costs(turn(1), turn(), turn(3), turn(4)), [
    1,
    undefined,
    undefined,
    1,
  ]);
  assert.deepEqual(await costs(turn(1, "cancelled"), turn(3), turn(4)), [
    1,
    undefined,
    1,
  ]);
  // a total that shrinks is not a total
  assert.deepEqual(await costs(turn(2), turn(1), turn(1.5)), [
    2,
    undefined,
    0.5,
  ]);
  assert.deepEqual(await costs(turn("2"), turn(1)), [undefined, undefined]);
});

test("numbers that do not fit their total are not taken as they are", async () => {
  const of = async (usage: object) =>
    (await record(sessionOf("codex", "m"), [{ messages: [response(usage)] }]))
      .tokens;
  // the input would include the cache: the fields have another meaning now
  const other = await of({
    inputTokens: 100,
    outputTokens: 5,
    cachedReadTokens: 80,
    totalTokens: 105,
  });
  assert.deepEqual(other.input.sources, ["estimated"]);
  // some tokens are in no field
  const more = await of({
    inputTokens: 100,
    outputTokens: 5,
    totalTokens: 185,
  });
  assert.deepEqual(more.input, { ...reported(100), lower_bound: true });
  assert.deepEqual(more.cache_read.sources, ["unknown"]);
  // nothing says that there was no cache
  const none = await of({ inputTokens: 100, outputTokens: 5 });
  assert.deepEqual(none.input, { ...reported(100), lower_bound: true });
  assert.deepEqual(none.output, reported(5));
  const broken = await of({
    inputTokens: -1,
    outputTokens: "5",
    totalTokens: {},
  });
  assert.deepEqual(broken.output.sources, ["estimated"]);
});

test("a turn with more tokens than its models keeps its own numbers", async () => {
  const { tokens } = await record(sessionOf("claude", "claude-haiku-5-5"), [
    {
      messages: [
        response(
          {
            inputTokens: 100,
            outputTokens: 10,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            totalTokens: 110,
          },
          [["claude-haiku-5-5", 50, 10]],
        ),
      ],
    },
  ]);
  // it never has the hidden call
  assert.deepEqual(tokens.input, { ...reported(100), lower_bound: true });
});

test("the total of Claude Code alone is a lower bound", async () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 10,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 110,
  };
  const turn = { messages: [response(usage)] };
  const claude = await record(sessionOf("claude", "claude-haiku-5-5"), [turn]);
  assert.deepEqual(claude.tokens.input, {
    ...reported(100),
    lower_bound: true,
  });
  assert.deepEqual(claude.tokens.output, {
    ...reported(10),
    lower_bound: true,
  });
  const codex = await record(sessionOf("codex", "gpt-5.6-luna"), [turn]);
  assert.deepEqual(codex.tokens.input, reported(100));
});

test("nothing that a hostile agent sends breaks the recording", async () => {
  const quota = (model_usage: unknown) => ({
    result: { stopReason: 3, usage: [], _meta: { quota: { model_usage } } },
  });
  for (const message of [
    null,
    "x",
    { params: { update: null } },
    { params: { update: { sessionUpdate: "usage_update", cost: 3 } } },
    quota("x"),
    quota([null, 3, { model: {}, token_count: null }]),
    quota([
      {
        model: "a\nb",
        token_count: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]),
    quota([
      {
        model: "__proto__",
        token_count: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]),
  ])
    await record(sessionOf("claude", "m"), [{ messages: [message] }]);
});

/** DeepSeek Harness, with the log of a recorded session. */
function logged(...names: string[]): SessionLog {
  const root = mkdtempSync(join(directory, "log-"));
  const ids = names.map((name) => {
    const lines = linesOf(`dsh-session-log/samples/${name}.jsonl`);
    const place = join(root, "w", lines[0].id);
    mkdirSync(place, { recursive: true });
    const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
    writeFileSync(join(place, "session.v4.jsonl.zstd"), zstdCompressSync(text));
    return lines[0].id;
  });
  return new SessionLog(root, ids[0], { patience: 0 });
}
const done = { messages: [{ result: { stopReason: "end_turn" } }] };

test("DeepSeek Harness gets the counts of its session log", async () => {
  const { tokens, calls, turns } = await record(
    sessionOf("deepseek-harness", "deepseek-v4.1-flash"),
    [done],
    logged("subagent", "subagent-child"),
  );
  // one of the requests is that of the subagent
  assert.equal(calls.length, 5);
  assert.deepEqual(tokens.input, reported(1000 + 1101 + 500 + 1103 + 1104));
  assert.deepEqual(tokens.output, reported(50 + 10 + 7 + 10 + 10));
  assert.deepEqual(tokens.cache_read, reported(3300));
  assert.deepEqual(tokens.reasoning.sources, ["unknown"]);
  assert.equal(typeof turns[0].attributes["estafeta.time.model"], "number");
});

test("a request that DeepSeek Harness repeats keeps the cost of the run", async () => {
  const session = sessionOf("deepseek-harness", "deepseek-v4.1-flash");
  session.backend.pricing = "opencode-go";
  const { turns, tokens } = await record(session, [done], logged("retry"));
  // a request that failed can have used more than it says
  assert.deepEqual(tokens.input, {
    ...reported(1000 + 1100),
    lower_bound: true,
  });
  const { attributes } = turns[0];
  assert.ok(
    attributes["estafeta.cost.metered"] > 0,
    JSON.stringify(attributes),
  );
});

test("a call that was cut makes the turn an estimate of at least the others", async () => {
  const { tokens } = await record(
    sessionOf("deepseek-harness", "deepseek-v4.1-flash"),
    [{ messages: [{ result: { stopReason: "cancelled" } }] }],
    logged("cancel"),
  );
  assert.deepEqual(tokens.input, {
    value: 1000 + 1101 + 1102 + 1104,
    sources: ["estimated"],
    lower_bound: true,
  });
});

function response(
  usage: object,
  models: (readonly [string, number, number])[] = [],
) {
  return {
    result: {
      stopReason: "end_turn",
      usage,
      _meta: {
        quota: {
          model_usage: models.map(([model, inputTokens, outputTokens]) => ({
            model,
            token_count: {
              inputTokens,
              outputTokens,
              cachedInputTokens: 0,
              cachedWriteTokens: 0,
              totalTokens: inputTokens + outputTokens,
            },
          })),
        },
      },
    },
  };
}
function cost(amount: unknown) {
  return {
    params: {
      update: {
        sessionUpdate: "usage_update",
        cost: { amount, currency: "USD" },
      },
    },
  };
}
interface Answer {
  stopReason: string;
  usage: { totalTokens: number };
  _meta?: {
    quota?: { model_usage: { token_count: { totalTokens: number } }[] };
  };
}
