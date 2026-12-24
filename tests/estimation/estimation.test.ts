import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { estimatorFor, maxCounted } from "../../src/estimation/estimator.ts";
import { estimateUsage, type TurnText } from "../../src/estimation/usage.ts";
import type { Harness } from "../../src/generated/schemas.ts";
import { Recorder } from "../../src/telemetry/recorder.ts";
import type { Counts } from "../../src/telemetry/usage.ts";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

interface Sample {
  model: string;
  prompt: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
  answer: string;
}
const samples = read("spikes/tokenizer/samples.jsonl")
  .trim()
  .split("\n")
  .map((line): Sample => JSON.parse(line));
const prompt = (name: string) => read(`spikes/tokenizer/prompts/${name}.txt`);
const mean = (list: number[]) =>
  list.reduce((sum, item) => sum + item, 0) / list.length;

// mean and worst error in percent, from the table in docs/spikes/token-estimation.md
for (const [model, input, output] of [
  ["gpt-5.6-luna", [0.4, 0.8], [1.5, 2.2]],
  ["deepseek-v4.1-flash", [2.0, 4.5], [0.4, 0.6]],
  // 39 in the table, which did not use the rounded factor
  ["claude-haiku-5-5", [5.4, 13.0], [21, 41]],
  ["claude-sonnet", [5.4, 13.0], [3.0, 5.1]],
  ["gemini-4-hydrogen", [7.9, 15.5], [6.1, 9.7]],
] as [string, [number, number], [number, number]][])
  test(`the estimate for ${model} is as good as the spike found`, async () => {
    const { count } = await estimatorFor(model);
    const own = samples.filter((sample) => sample.model === model);
    const total = (sample: Sample) =>
      sample.input + sample.cacheRead + sample.cacheWrite;
    const start = prompt("in-base");
    const base = mean(
      own.filter((sample) => sample.prompt === "in-base").map(total),
    );
    const error = (estimate: number, real: number) =>
      Math.abs(estimate / real - 1) * 100;
    const errors = {
      input: own
        .filter((sample) => /^in-(?!base)/.test(sample.prompt))
        .map((sample) =>
          error(
            count(prompt(sample.prompt).slice(start.length)),
            total(sample) - base,
          ),
        ),
      output: own
        .filter((sample) => sample.prompt.startsWith("out-"))
        .map(({ answer, output, reasoning }) =>
          error(
            count(answer),
            // OpenCode reports the reasoning apart
            output - (model.startsWith("deepseek") ? 0 : (reasoning ?? 0)),
          ),
        ),
    };
    for (const [side, [average, worst]] of [
      ["input", input],
      ["output", output],
    ] as const) {
      assert.equal(errors[side].length, 5);
      const [found, most] = [mean(errors[side]), Math.max(...errors[side])];
      // the table is rounded
      assert.ok(found < average + 0.1, `${side}: mean ${found}`);
      assert.ok(most < worst + 0.5, `${side}: worst ${most}`);
    }
  });

test("each model has its estimator, with its version", async () => {
  const name = async (model: string) => (await estimatorFor(model)).name;
  assert.equal(await name("gpt-5.6-luna"), "o200k_base (gpt-tokenizer 4.1.2)");
  assert.equal(
    await name("opencode-go/deepseek-v4.1-flash"),
    "deepseek (v4.1-flash-1214)",
  );
  assert.equal(await name("sonnet"), "deepseek (v4.1-flash-1214) × 1.45");
  assert.equal(
    await name("gemini-4-hydrogen"),
    "o200k_base (gpt-tokenizer 4.1.2) × 1.1",
  );
  assert.equal(await name("glm-5.3"), "characters (1) × 0.3333");
  // a new version of the package is a new estimator
  const { dependencies } = JSON.parse(read("package.json"));
  assert.equal(dependencies["gpt-tokenizer"], "4.1.2");
  const file = new URL(
    "tokenizers/deepseek-v4.1-flash-1214/tokenizer.json.gz",
    root,
  );
  assert.equal(
    createHash("sha256")
      .update(gunzipSync(readFileSync(file)))
      .digest("hex"),
    "c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b",
  );
});

test("text from the jail cannot break or block the count", async () => {
  const halfOfAPair = String.fromCharCode(0xd800);
  for (const model of ["gpt-5.6-luna", "deepseek-v4.1-flash", "other"]) {
    const { count } = await estimatorFor(model);
    assert.equal(count(""), 0);
    assert.ok(count("<|endoftext|> <|im_start|> <｜end▁of▁sentence｜>") > 0);
    assert.ok(count(`a${halfOfAPair}b`) > 0);
    const full = count("a".repeat(maxCounted));
    assert.ok(full > 0);
    assert.equal(count("a".repeat(maxCounted + 50_000)), full);
  }
  // cutting a long text into pieces changes almost nothing
  const { count } = await estimatorFor("gpt-5.6-luna");
  const long = prompt("in-prose");
  const parts = count(long.repeat(12));
  assert.ok(Math.abs(parts / (count(long) * 12) - 1) < 0.001);
});

let directory: string;
let runs = 0;
before(() => {
  directory = mkdtempSync(join(tmpdir(), "estafeta-"));
});
after(() => rmSync(directory, { recursive: true }));

const text: TurnText = {
  prompt: "Find the retries.",
  answer: "They are in retry.ts.",
};
/** One turn with these reported counts, and an estimate for the rest. */
async function run(
  counts: Counts,
  text: TurnText,
  harness: Harness = "codex",
  model = "gpt-5.6-luna",
  calls: Counts[] = [],
) {
  const recorder = new Recorder({
    runId: `estimate-${++runs}`,
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "p",
      "gen_ai.agent.name": harness,
      "estafeta.backend": "b",
      "estafeta.billing": "metered",
      "gen_ai.request.model": model,
      "estafeta.version.estafeta": "0.0.0",
    },
    directory,
    wallClock: () => Date.parse("2026-12-21T12:00Z"),
  });
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session, {
    billing: "metered",
    version: "0123456789ab",
    account: "api",
    mayOverflow: false,
    price: { currency: "USD", model: { input: 1, output: 1, cache_read: 0.5 } },
  });
  for (const call of calls) {
    const span = turn.child("model_call");
    span.usage(call);
    span.end();
  }
  turn.usage(counts);
  await estimateUsage(turn, { harness, model }, text);
  turn.end();
  const summary = recorder.finish({ status: "succeeded" });
  return { ...summary, trace: readFileSync(recorder.file, "utf8") };
}
const reported = (value: number) => ({ value, source: "reported" as const });

test("a turn without usage gets estimates, and the cost a lower bound", async () => {
  const { usage, cost, trace, context } = await run({}, text);
  const { count } = await estimatorFor("gpt-5.6-luna");
  const [input, output] = [count(text.prompt), count(text.answer)];
  assert.deepEqual(usage?.input, {
    value: input,
    sources: ["estimated"],
    lower_bound: true,
  });
  // Codex does not send its reasoning
  assert.deepEqual(usage?.output, {
    value: output,
    sources: ["estimated"],
    lower_bound: true,
  });
  assert.deepEqual(usage?.cache_read, { sources: ["unknown"] });
  assert.deepEqual(usage?.reasoning, { sources: ["unknown"] });
  assert.deepEqual(cost?.metered, {
    value: Number(((input * 0.5 + output) / 1e6).toFixed(12)),
    lower_bound: true,
  });
  assert.match(trace, /"estafeta\.usage\.input_tokens\.lower_bound":true/);
  assert.match(trace, /"estafeta\.cost\.metered\.lower_bound":true/);
  assert.equal(
    context["estafeta.version.tokenizer"],
    "o200k_base (gpt-tokenizer 4.1.2)",
  );
  assert.match(trace, /estimator":"o200k_base \(gpt-tokenizer 4\.1\.2\)"/);
  assert.doesNotMatch(trace, /retr/);
});

test("reported and estimated counts stand side by side", async () => {
  const { usage } = await run({ output: reported(500) }, text);
  assert.deepEqual(usage?.output, { value: 500, sources: ["reported"] });
  assert.deepEqual(usage?.input.sources, ["estimated"]);

  const full = await run({ input: reported(9), output: reported(5) }, text);
  assert.deepEqual(full.usage?.input, { value: 9, sources: ["reported"] });
  assert.doesNotMatch(full.trace, /estimator|tokenizer/);
});

test("the text of tools and the reasoning count", async () => {
  const { count } = await estimatorFor("deepseek-v4.1-flash");
  const toolOutputs = ["export const retries = 3;", "nothing"];
  const toolInputs = ['{"path":"retry.ts"}'];
  const thoughts = "Where could they be?";
  const all = { ...text, thoughts, toolInputs, toolOutputs };
  const model = "opencode-go/deepseek-v4.1-flash";
  const { usage } = await run({}, all, "opencode", model);
  assert.equal(
    usage?.input.value,
    count([text.prompt, ...toolOutputs].join("\n")),
  );
  const reasoning = count(thoughts);
  assert.deepEqual(usage?.reasoning, {
    value: reasoning,
    sources: ["estimated"],
  });
  const visible = count([text.answer, ...toolInputs].join("\n"));
  // OpenCode sends its reasoning, so nothing is hidden
  assert.deepEqual(usage?.output, {
    value: visible + reasoning,
    sources: ["estimated"],
  });

  // a reported number is better than the count of the thoughts
  const other = await run(
    { reasoning: reported(1000) },
    all,
    "opencode",
    model,
  );
  assert.deepEqual(other.usage?.output, {
    value: visible + 1000,
    sources: ["estimated"],
  });
  const long = { ...all, answer: "a ".repeat(maxCounted) };
  const cut = await run({}, long, "opencode", model);
  assert.equal(cut.usage?.output.lower_bound, true);
  assert.equal(cut.usage?.reasoning?.lower_bound, undefined);
});

test("without a thought, or for a model not measured, reasoning is unknown", async () => {
  const flash = "opencode-go/deepseek-v4.1-flash";
  const haiku = "opencode-go/claude-haiku-5-5";
  const thoughts = "Where?";
  for (const [harness, model, seen] of [
    ["opencode", flash, ""],
    ["opencode", haiku, thoughts],
    ["opencode", "opencode-go/deepseek-v4-pro", thoughts],
    ["codex", flash, thoughts],
    ["claude", flash, thoughts],
    ["antigravity", flash, thoughts],
    ["deepseek-harness", flash, thoughts],
  ] as [Harness, string, string][]) {
    const counts = { input: reported(9) };
    const { usage, cost } = await run(
      counts,
      { ...text, thoughts: seen },
      harness,
      model,
    );
    assert.deepEqual(usage?.reasoning, { sources: ["unknown"] });
    assert.equal(usage?.output.lower_bound, true, `${harness} ${model}`);
    assert.equal(cost?.metered?.lower_bound, true);
  }
});

test("an estimate never hides what the model calls reported", async () => {
  const call = { input: reported(6000), output: reported(900) };
  const turn = (calls: Counts[]) =>
    run({}, text, "deepseek-harness", "deepseek-v4.1-flash", calls);
  const complete = await turn([call, call]);
  assert.deepEqual(complete.usage?.input, {
    value: 12000,
    sources: ["reported"],
  });
  assert.deepEqual(complete.usage?.output, {
    value: 1800,
    sources: ["reported"],
  });
  assert.doesNotMatch(complete.trace, /estimator/);
  // the last call was stopped before it reported
  const { usage } = await turn([call, call, {}]);
  assert.deepEqual(usage?.input, {
    value: 12000,
    sources: ["estimated"],
    lower_bound: true,
  });
  assert.deepEqual(usage?.output, {
    value: 1800,
    sources: ["estimated"],
    lower_bound: true,
  });
});

test("the counts agree with each other", async () => {
  const flash = "opencode-go/deepseek-v4.1-flash";
  const cached = await run({ cache_read: reported(5000) }, text);
  assert.equal(cached.usage?.input.value, 5000);
  const thoughts = "word ".repeat(100);
  const small = await run(
    { output: reported(5) },
    { ...text, thoughts },
    "opencode",
    flash,
  );
  assert.equal(small.usage?.reasoning?.value, 5);
});

test("the mark of cut thoughts and of a partial count stays", async () => {
  const flash = "opencode-go/deepseek-v4.1-flash";
  const long = { ...text, thoughts: "a ".repeat(maxCounted) };
  const cut = await run({}, long, "opencode", flash);
  assert.equal(cut.usage?.reasoning?.lower_bound, true);
  assert.equal(cut.usage?.output.lower_bound, true);
  const partial = await run(
    { reasoning: { ...reported(7), lowerBound: true } },
    { ...text, thoughts: "Where?" },
    "opencode",
    flash,
  );
  assert.equal(partial.usage?.output.lower_bound, true);
});

test("any number and size of tool texts is counted in a short time", async () => {
  const flash = "deepseek-v4.1-flash";
  const many = Array.from({ length: 200_000 }, () => "x");
  const big = Array.from({ length: 600 }, () => "b".repeat(1_000_000));
  const slow = "a's ".repeat(maxCounted / 4);
  const start = performance.now();
  for (const toolOutputs of [many, big, [slow]]) {
    const all = { ...text, toolInputs: toolOutputs, toolOutputs };
    const { usage } = await run({}, all, "deepseek-harness", flash);
    assert.ok(usage?.input.value);
    assert.equal(usage.output.lower_bound, true);
  }
  assert.ok(performance.now() - start < 15_000);
});

test("many different words do not make the next count slow", async () => {
  const { count } = await estimatorFor("deepseek-v4.1-flash");
  count(Array.from({ length: 60_000 }, (_, i) => i.toString(36)).join(" "));
  const start = performance.now();
  count("a's ".repeat(maxCounted / 4));
  // about 0.2 s, and 3 s with a full cache
  assert.ok(performance.now() - start < 1500);
});

/** A run with an open turn, for a clock in seconds. */
function open(clock?: () => number) {
  const recorder = new Recorder({
    runId: `estimate-${++runs}`,
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "p",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "b",
      "estafeta.billing": "metered",
      "gen_ai.request.model": "gpt-5.6-luna",
      "estafeta.version.estafeta": "0.0.0",
    },
    directory,
    ...(clock && { clock: () => BigInt(Math.round(clock() * 1e9)) }),
  });
  const session = recorder.run.child("session_open");
  session.end();
  const turn = recorder.run.child("round").turn(session);
  return { recorder, turn };
}
const luna = { harness: "codex" as const, model: "gpt-5.6-luna" };

test("the time of an estimate is not in the session", async () => {
  let now = 0;
  const { recorder, turn } = open(() => now);
  now = 5;
  const waiting = estimateUsage(turn, luna, text);
  now = 9;
  await waiting;
  turn.end();
  const { seconds, usage } = recorder.finish({ status: "succeeded" });
  assert.equal(seconds.session, 5);
  assert.deepEqual(usage?.input.sources, ["estimated"]);
});

test("a timer can run while a long text is counted", async () => {
  const { count } = await estimatorFor("deepseek-v4.1-flash");
  count("");
  const { recorder, turn } = open();
  const long = { ...text, answer: "a's ".repeat(maxCounted / 4) };
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);
  const start = performance.now();
  await estimateUsage(
    turn,
    { harness: "codex", model: "deepseek-v4.1-flash" },
    long,
  );
  const whole = performance.now() - start;
  longest = Math.max(longest, performance.now() - last);
  clearInterval(timer);
  assert.ok(longest < whole / 2, `${longest} of ${whole} ms`);
  turn.end();
  recorder.finish({ status: "succeeded" });
});

test("a turn that ends during its estimate stays as it ended", async () => {
  const { recorder, turn } = open();
  const waiting = estimateUsage(turn, luna, text);
  turn.end("cancelled", "timeout");
  const { usage } = recorder.finish({ status: "timed_out" });
  await waiting;
  assert.deepEqual(usage?.input, { sources: ["unknown"] });
});

test("a count that arrives while the tokenizer loads is not hidden", async () => {
  const recorder = new Recorder({
    runId: `estimate-${++runs}`,
    context: {
      "estafeta.contract.id": "x",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "p",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "b",
      "estafeta.billing": "metered",
      "gen_ai.request.model": "gpt-5.6-luna",
      "estafeta.version.estafeta": "0.0.0",
    },
    directory,
  });
  const session = recorder.run.child("session_open");
  const turn = recorder.run.child("round").turn(session);
  const call = turn.child("model_call");
  const silent = turn.child("model_call");
  const waiting = estimateUsage(
    turn,
    { harness: "codex", model: "gpt-5.6-luna" },
    text,
  );
  call.usage({ input: reported(6000), output: reported(900) });
  await waiting;
  call.end();
  // stopped before it reported, so the summary uses the count of the turn
  silent.end("cancelled");
  turn.end();
  const { usage } = recorder.finish({ status: "succeeded" });
  assert.equal(usage?.input.value, 6000);
  assert.equal(usage.output.value, 900);
});

test("a sum of only some calls and a limit from a partial count are marked", async () => {
  const flash = "opencode-go/deepseek-v4.1-flash";
  const all = { ...text, thoughts: "Where could they be?" };
  const turn = (counts: Counts, calls: Counts[] = []) =>
    run(counts, all, "opencode", flash, calls);
  const output = await turn({}, [{ output: reported(900) }, {}]);
  assert.equal(output.usage?.output.value, 900);
  assert.equal(output.usage.output.lower_bound, true);
  const reasoning = await turn({}, [{ reasoning: reported(900) }, {}]);
  assert.equal(reasoning.usage?.reasoning?.value, 900);
  assert.equal(reasoning.usage.reasoning.lower_bound, true);
  const limited = await turn({ output: { ...reported(2), lowerBound: true } });
  assert.equal(limited.usage?.reasoning?.value, 2);
  assert.equal(limited.usage.reasoning.lower_bound, true);
  const toolInputs = ["b".repeat(maxCounted)];
  const cut = await run({}, { ...all, toolInputs }, "opencode", flash);
  assert.equal(cut.usage?.output.lower_bound, true);
});
