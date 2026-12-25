import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { SessionLog } from "../../src/executor/session-log.ts";

const root = mkdtempSync(join(tmpdir(), "estafeta-log-"));
after(() => rmSync(root, { recursive: true }));
const samples = new URL(
  "../../spikes/dsh-session-log/samples/",
  import.meta.url,
);
const sample = (name: string) =>
  readFileSync(new URL(`${name}.jsonl`, samples), "utf8")
    .trim()
    .split("\n");
const idOf = (lines: string[]): string => JSON.parse(lines[0] as string).id;

/** A directory of sessions with these logs, written as the harness does: one frame for each write. */
function sessions(...logs: string[][]) {
  const directory = mkdtempSync(join(root, "sessions-"));
  const write = (lines: string[]) => {
    const place = join(directory, "--workspace--", idOf(lines));
    mkdirSync(place, { recursive: true });
    const file = join(place, "session.v4.jsonl.zstd");
    writeFileSync(
      file,
      Buffer.concat(lines.map((line) => zstdCompressSync(`${line}\n`))),
    );
    return file;
  };
  const files = logs.map(write);
  return { directory, write, files };
}
const line = (type: string, time: number, data: object = {}) =>
  JSON.stringify({ type, time, data });
const header = (id: string, more = {}) =>
  JSON.stringify({ type: "session", version: 4, id, createdAt: 0, ...more });
const usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
const message = (time: number, more: object = { usage }) =>
  line("assistant/message", time, {
    message: { source: { model: "m" } },
    ...more,
  });

test("each step of the recorded session is one call", async () => {
  const lines = sample("cancel");
  const { directory } = sessions(lines);
  const calls = await new SessionLog(directory, idOf(lines)).next();
  assert.deepEqual(
    calls.map(({ usage, model, status }) => [
      (usage as { inputTokens?: number } | undefined)?.inputTokens,
      model,
      status,
    ]),
    [
      [700, "deepseek-v4.1-flash", "ok"],
      [101, "deepseek-v4.1-flash", "ok"],
      [102, "deepseek-v4.1-flash", "ok"],
      [undefined, "deepseek-v4.1-flash", "cancelled"],
      [104, "deepseek-v4.1-flash", "ok"],
    ],
  );
  // the tool ran after the first call and is not in its time
  const at = (type: string) =>
    JSON.parse(lines.find((text) => text.includes(`"${type}"`)) as string).time;
  assert.equal(calls[0]?.start, at("step/start"));
  assert.equal(calls[0]?.end, at("assistant/message"));
});

test("each turn gets only the calls that are new", async () => {
  const lines = sample("cancel");
  const second = lines.findIndex((text) => text.includes('{"turn":2}'));
  const { directory, write } = sessions(lines.slice(0, second));
  const log = new SessionLog(directory, idOf(lines));
  assert.equal((await log.next()).length, 2);
  write(lines);
  assert.equal((await log.next()).length, 3);
});

test("the calls of a subagent are included, and those of another session are not", async () => {
  const [parent, child] = [sample("subagent"), sample("subagent-child")];
  const { directory } = sessions(parent, child, sample("cancel"));
  const calls = await new SessionLog(directory, idOf(parent)).next();
  assert.deepEqual(
    calls
      .map(({ usage }) => (usage as { inputTokens: number }).inputTokens)
      .sort((a, b) => a - b),
    [101, 103, 104, 500, 700],
  );
});

test("what a fork inherited from its parent does not count again", async () => {
  const { directory } = sessions(
    [header("a"), line("step/start", 1), message(2), line("turn/end", 3)],
    [
      header("b", { parentSession: "a" }),
      line("step/start", 1),
      message(2),
      line("session/end-seed", 4, { inherited: true }),
      line("step/start", 5),
      message(6),
    ],
  );
  const calls = await new SessionLog(directory, "a").next();
  assert.deepEqual(
    calls.map(({ start }) => start),
    [1, 5],
  );
});

test("a retry, a compaction and a call that was cut are calls too", async () => {
  const { directory } = sessions([
    header("a"),
    line("step/start", 10),
    line("assistant/attempt", 20, {
      stream: [{ type: "chunk", chunk: { type: "usage", usage } }],
    }),
    line("llm/retry-started", 30),
    message(40),
    line("step/end", 50),
    line("compaction/start", 60),
    line("compaction/summary", 70, { model: "small", usage }),
    line("compaction/end", 71),
    line("compaction/start", 72),
    line("compaction/end", 75, { error: "failed" }),
    line("step/start", 80),
    line("step/end", 90),
    line("step/start", 100),
  ]);
  const log = new SessionLog(directory, "a", { patience: 0 });
  const [attempt, answer, summary, failed, empty, open, ...others] =
    await log.next();
  assert.deepEqual(attempt, {
    start: 10,
    end: 20,
    status: "error",
    usage,
    model: undefined,
  });
  assert.deepEqual([answer?.start, answer?.end], [30, 40]);
  assert.deepEqual(
    [summary?.start, summary?.end, summary?.model, summary?.status],
    [60, 70, "small", "ok"],
  );
  assert.deepEqual(
    [failed?.start, failed?.usage, failed?.status],
    [72, undefined, "error"],
  );
  assert.deepEqual(
    [empty?.start, empty?.end, empty?.status, empty?.usage],
    [80, 90, "cancelled", undefined],
  );
  assert.deepEqual(
    [open?.start, open?.end, open?.usage],
    [100, undefined, undefined],
  );
  assert.equal(others.length, 0);
});

test("a request that failed has the model that was asked", async () => {
  const lines = sample("retry");
  const { directory } = sessions(lines);
  const calls = await new SessionLog(directory, idOf(lines)).next();
  assert.deepEqual(
    calls.map(({ model, status, usage }) => [
      model,
      status,
      (usage as { inputTokens: number }).inputTokens,
    ]),
    [
      ["deepseek-v4.1-flash", "error", 700],
      ["deepseek-v4.1-flash", "ok", 100],
    ],
  );
});

test("a call that is still open comes back with its tokens", async () => {
  const lines = [header("a"), line("step/start", 1)];
  const { directory, write } = sessions(lines);
  const log = new SessionLog(directory, "a", { patience: 0 });
  assert.equal((await log.next())[0]?.usage, undefined);
  write([...lines, message(2)]);
  assert.deepEqual((await log.next())[0]?.usage, usage);
});

test("the log of a turn can arrive a little later", async () => {
  const lines = [header("a"), line("turn/start", 1), line("step/start", 1)];
  const { directory, write } = sessions(lines);
  setTimeout(() => write([...lines, message(2), line("turn/end", 3)]), 60);
  const calls = await new SessionLog(directory, "a").next();
  assert.deepEqual(calls[0]?.usage, usage);
});

test("a log that was cut in the middle gives what it has", async () => {
  const { directory, files } = sessions([
    header("a"),
    line("step/start", 1),
    message(2),
    line("step/end", 3),
    message(4),
  ]);
  const file = files[0] as string;
  truncateSync(file, readFileSync(file).length - 9);
  const log = new SessionLog(directory, "a", { patience: 0 });
  assert.equal((await log.next()).length, 1);
});

test("nothing that a hostile harness left there breaks the reader", async () => {
  const { directory } = sessions([
    header("a", { parentSession: "a" }),
    "null",
    "[]",
    "not json",
    line("step/start", Number.NaN),
    '{"type":"assistant/message"}',
    '{"type":"assistant/attempt","time":"x","data":{"stream":{}}}',
    '{"type":"assistant/attempt","data":{"stream":[null,{"chunk":3}]}}',
  ]);
  const loop = join(directory, "--workspace--");
  symlinkSync(loop, join(loop, "loop"));
  mkdirSync(join(loop, "b", "session.v4.jsonl.zstd"), { recursive: true });
  mkdirSync(join(loop, "c"));
  symlinkSync("/dev/zero", join(loop, "c", "session.v4.jsonl.zstd"));
  mkdirSync(join(loop, "d"));
  writeFileSync(join(loop, "d", "session.v4.jsonl.zstd"), "no zstd");
  const log = new SessionLog(directory, "a", { patience: 0 });
  for (const { usage, model } of await log.next())
    assert.deepEqual([usage, model], [undefined, undefined]);
  const none = new SessionLog(join(directory, "no"), "a", { patience: 0 });
  assert.deepEqual(await none.next(), []);
});

/** Reads session "a" next to another log with this text, and says what a lost log leaves. */
async function readNextTo(text: string | Buffer): Promise<boolean> {
  const { directory } = sessions([
    header("a"),
    line("step/start", 1),
    message(2),
    line("step/end", 3),
  ]);
  const place = join(directory, "--workspace--", "z");
  mkdirSync(place);
  writeFileSync(join(place, "session.v4.jsonl.zstd"), zstdCompressSync(text));
  const log = new SessionLog(directory, "a", { patience: 0 });
  const [first, lost] = await log.next();
  assert.deepEqual(first?.usage, usage);
  assert.equal(lost?.usage, undefined);
  return lost !== undefined;
}

test("a small log that unpacks to a lot does not hold up the program", async () => {
  const child = header("z", { parentSession: "a" });
  const hostile: [string, string | Buffer][] = [
    ["empty lines", Buffer.alloc(2 ** 24, "\n")],
    ["empty lines after a header", `${child}\n${"\n".repeat(2 ** 24)}`],
    ["one long line", `${child}\n[${"[],".repeat(2 ** 23)}0]`],
    [
      "many calls",
      `${child}\n${'{"type":"assistant/message"}\n'.repeat(2 ** 20)}`,
    ],
    ["far too much", Buffer.alloc(2 ** 28)],
  ];
  for (const [name, text] of hostile) {
    let last = performance.now();
    let longest = 0;
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const start = performance.now();
    const lost = await readNextTo(text);
    longest = Math.max(longest, performance.now() - last);
    clearInterval(timer);
    assert.equal(lost, true, name);
    assert.ok(performance.now() - start < 10_000, name);
    // timeouts and signals still get their turn
    assert.ok(longest < 3000, `${name}: ${longest}`);
  }
});

test("the limit is for all logs together", async () => {
  const { directory } = sessions([header("a"), message(2)]);
  const zeros = zstdCompressSync(Buffer.alloc(2 ** 26 - 2 ** 20));
  for (let i = 0; i < 40; i++) {
    const place = join(directory, "--workspace--", `z${i}`);
    mkdirSync(place);
    writeFileSync(join(place, "session.v4.jsonl.zstd"), zeros);
  }
  const start = performance.now();
  const log = new SessionLog(directory, "a", { patience: 0 });
  for (const call of await log.next()) assert.ok(call.status);
  assert.ok(performance.now() - start < 3000);
});

test("too many directories leave the counts unknown", async () => {
  const { directory } = sessions([header("a"), message(2)]);
  for (let i = 0; i < 1100; i++)
    mkdirSync(join(directory, "--workspace--", `z${i}`));
  const log = new SessionLog(directory, "a", { patience: 0 });
  const calls = await log.next();
  assert.ok(!calls.length || calls.some(({ usage: found }) => !found));
});

test("a log with another version or a broken header is not left out silently", async () => {
  for (const text of [
    '{"type":"session","version":5,"id":"z","parentSession":"a"}\n',
    "not json\n",
  ])
    assert.equal(await readNextTo(text), true, text);
  assert.equal(await readNextTo(""), false);
});

test("a broken log of another session does not take the own one away", async () => {
  const { directory } = sessions([header("m"), message(2)]);
  for (const name of ["a", "z"]) {
    const place = join(directory, "--workspace--", name);
    mkdirSync(place);
    writeFileSync(join(place, "session.v4.jsonl.zstd"), "no zstd");
  }
  const log = new SessionLog(directory, "m", { patience: 0 });
  assert.deepEqual(
    (await log.next()).map(({ usage: found }) => found),
    [usage, undefined],
  );
});

test("a log that is far too large is not read", async () => {
  const { directory, files } = sessions([header("a"), message(2)]);
  const zeros = zstdCompressSync(Buffer.alloc(2 ** 28));
  writeFileSync(
    files[0] as string,
    Buffer.concat([readFileSync(files[0] as string), zeros]),
  );
  const log = new SessionLog(directory, "a", { patience: 0 });
  assert.deepEqual(await log.next(), []);
});
