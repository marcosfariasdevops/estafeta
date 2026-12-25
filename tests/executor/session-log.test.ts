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

test("a log that is far too large is not read", async () => {
  const { directory, files } = sessions([header("a"), message(2)]);
  const zeros = zstdCompressSync(Buffer.alloc(2 ** 28));
  writeFileSync(
    files[0] as string,
    Buffer.concat([readFileSync(files[0] as string), zeros, zeros]),
  );
  const log = new SessionLog(directory, "a", { patience: 0 });
  assert.deepEqual(await log.next(), []);
});
