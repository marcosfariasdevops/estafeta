import {
  closeSync,
  constants,
  fstatSync,
  opendirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  setImmediate as rest,
  setTimeout as sleep,
} from "node:timers/promises";
import { constants as zstd, zstdDecompressSync } from "node:zlib";
import type { SpanStatus } from "../generated/schemas.ts";

/** One request to a model, as DeepSeek Harness wrote it down. The jail wrote it: nothing here is checked. */
export interface LoggedCall {
  model?: unknown;
  /** Its token counts, absent when the call was cut or its log cannot be read. */
  usage?: unknown;
  /** Milliseconds since 1970. */
  start?: unknown;
  end?: unknown;
  status: SpanStatus;
}

interface Log {
  id: unknown;
  parent: unknown;
  calls: LoggedCall[];
  /** A request that has no end yet. */
  open?: LoggedCall;
  /** How many of its own turns ended, and whether one is running. */
  turns: number;
  running: boolean;
}

/** The only version whose fields are known (docs/spikes/acpx-ai-jail.md). */
const file = "session.v4.jsonl.zstd";
/** The largest line that is parsed, in characters: nothing can interrupt that. */
const maxLine = 2 ** 23;

/**
 * What one read may use, for all the logs together. The agent can write these
 * files, and a few bytes can unpack to a lot.
 */
class Budget {
  /** Unpacked, and 1 KiB more for each frame, because an empty one takes time too. */
  bytes = 2 ** 26;
  entries = 1000;
  lines = 2 ** 20;
  calls = 10_000;
  /** Whether something was left out. */
  lost = false;
  #busySince = performance.now();

  /** Whether to call `pause`, which would cost too much for every line. */
  get busy(): boolean {
    return performance.now() - this.#busySince > 20;
  }

  /** Lets timers and signals have their turn. */
  async pause(): Promise<void> {
    await rest();
    this.#busySince = performance.now();
  }
}

/**
 * Reads the model calls of a session of DeepSeek Harness from its log, the only
 * place that has its token counts. The log is in the state directory of the
 * session, so read it before that directory goes.
 */
export class SessionLog {
  readonly #directory: string;
  readonly #session: string;
  readonly #patience: number;
  /** How many calls of each log were returned. */
  readonly #seen = new Map<unknown, number>();
  #turns = 0;

  /**
   * `directory` is `.dsh/sessions` in the state directory. `patience` is how
   * long to wait, in ms, for a turn that has not been written yet.
   */
  constructor(
    directory: string,
    session: string,
    { patience = 2000 }: { patience?: number } = {},
  ) {
    this.#directory = directory;
    this.#session = session;
    this.#patience = patience;
  }

  /**
   * The calls since the last time, of the session and its subagents. Call it
   * when a turn is over. One that is still open has no tokens, and comes back
   * the next time.
   */
  async next(): Promise<LoggedCall[]> {
    const until = performance.now() + this.#patience;
    let logs = await this.#read();
    while (!this.#settled(logs) && performance.now() < until) {
      await sleep(50);
      logs = await this.#read();
    }
    this.#turns = this.#own(logs)?.turns ?? this.#turns;
    return logs.flatMap(({ id, calls, open }) => {
      const fresh = calls.slice(this.#seen.get(id) ?? 0);
      this.#seen.set(id, calls.length);
      return open ? [...fresh, open] : fresh;
    });
  }

  #isOwn(path: string): number {
    return Number(basename(path) === this.#session);
  }

  #own(logs: Log[]): Log | undefined {
    return logs.find(({ id }) => id === this.#session);
  }

  #settled(logs: Log[]): boolean {
    const turns = this.#own(logs)?.turns ?? 0;
    return turns > this.#turns && !logs.some(({ running }) => running);
  }

  /** The logs of this session and of what descends from it. */
  async #read(): Promise<Log[]> {
    const logs = new Map<unknown, Log>();
    const budget = new Budget();
    const sessions = directories(this.#directory, budget)
      .flatMap((workspace) => directories(workspace, budget))
      // the own log first, so that no other one can use up the budget
      .sort((a, b) => this.#isOwn(b) - this.#isOwn(a));
    for (const session of sessions) {
      const text = await readLog(join(session, file), budget);
      const log = text ? await parseLog(text, budget) : undefined;
      if (log) logs.set(log.id, log);
      else if (text !== "") budget.lost = true;
    }
    if (!logs.has(this.#session)) return [];
    const ours = [...logs.values()].filter((log) => {
      const seen = new Set<unknown>();
      let at: Log | undefined = log;
      while (at && !seen.has(at.id)) {
        if (at.id === this.#session) return true;
        seen.add(at.id);
        at = logs.get(at.parent);
      }
      return false;
    });
    // it can be a subagent, so the total is not known
    const open: LoggedCall = { status: "cancelled" };
    const lost = { id: undefined, parent: undefined, calls: [], open };
    return budget.lost
      ? [...ours, { ...lost, turns: 0, running: false }]
      : ours;
  }
}

/** The directories in this one, without following a link. */
function directories(path: string, budget: Budget): string[] {
  const found: string[] = [];
  try {
    const directory = opendirSync(path);
    try {
      for (;;) {
        const entry = directory.readSync();
        if (!entry) break;
        if (budget.entries-- <= 0) {
          budget.lost = true;
          break;
        }
        if (entry.isDirectory()) found.push(join(path, entry.name));
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    // what is not there has no logs
  }
  return found.sort();
}

/** The text of a log, "" when there is none and undefined when it cannot be read. */
async function readLog(
  path: string,
  budget: Budget,
): Promise<string | undefined> {
  let fd: number;
  try {
    // the harness can put a link or a pipe there
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > budget.bytes) return undefined;
    return await unpack(readFileSync(fd), budget);
  } catch {
    // nobody knows how much it had unpacked
    budget.bytes = 0;
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Each write of the harness is a frame of its own, and the last one can be incomplete. */
async function unpack(packed: Buffer, budget: Budget): Promise<string> {
  const parts: Buffer[] = [];
  let rest = packed;
  while (rest.length) {
    // Node 22 stops after the first frame, and Node 24 reads them all
    const { buffer, engine } = zstdDecompressSync(rest, {
      info: true,
      finishFlush: zstd.ZSTD_e_flush,
      maxOutputLength: budget.bytes + 1,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    parts.push(buffer);
    budget.bytes -= buffer.length + 1024;
    if (budget.bytes < 0) throw new Error("more than the limit");
    if (!engine.bytesWritten) break;
    rest = rest.subarray(engine.bytesWritten);
    if (budget.busy) await budget.pause();
  }
  return Buffer.concat(parts).toString();
}

/** The lines of a text, one at a time. */
function* linesOf(text: string): Generator<string> {
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end < 0 ? text.length : end);
    start += line.length + 1;
    yield line;
  }
}

/** Undefined when it is not a log that is known, or too much. */
async function parseLog(
  text: string,
  budget: Budget,
): Promise<Log | undefined> {
  const lines = linesOf(text);
  const head = lines.next().value ?? "";
  if (head.length > maxLine) return undefined;
  const first = parse(head);
  if (first.type !== "session" || first.version !== 4) return undefined;
  const log: Log = {
    id: first.id,
    parent: first.parentSession,
    calls: [],
    turns: 0,
    running: false,
  };
  /** Since when a request can have run, and whether nothing came of it yet. */
  let step: { start: unknown; waiting: boolean } | undefined;
  let compaction: { start: unknown } | undefined;
  /** The model that is asked, which a request that failed does not name. */
  let model: unknown;
  for (const line of lines) {
    if (budget.busy) await budget.pause();
    const tooMuch =
      line.length > maxLine ||
      budget.lines-- <= 0 ||
      budget.calls < log.calls.length;
    if (tooMuch) return undefined;
    if (!line) continue;
    const { type, time, data: value } = parse(line);
    const data = object(value);
    switch (type) {
      case "turn/start":
        log.running = true;
        break;
      case "turn/end":
        log.turns++;
        log.running = false;
        break;
      case "step/start":
      // the wait before a retry is not the time of a model
      case "llm/retry-started":
        step = { start: time, waiting: true };
        break;
      case "request/header":
        model = object(object(data.header).config).model;
        break;
      case "assistant/message":
      case "assistant/attempt":
        log.calls.push({
          model: object(object(data.message).source).model ?? model,
          usage: data.usage ?? streamUsage(data.stream),
          start: step ? step.start : time,
          end: time,
          status:
            type === "assistant/attempt"
              ? "error"
              : data.interrupted
                ? "cancelled"
                : "ok",
        });
        step = { start: time, waiting: false };
        break;
      case "step/end":
        // it was cut before the first word
        if (step?.waiting)
          log.calls.push({ start: step.start, end: time, status: "cancelled" });
        step = undefined;
        break;
      case "compaction/start":
        compaction = { start: time };
        break;
      case "compaction/summary":
        log.calls.push({
          model: data.model,
          usage: data.usage,
          start: compaction ? compaction.start : time,
          end: time,
          status: "ok",
        });
        compaction = undefined;
        break;
      case "compaction/end":
        if (compaction && data.error !== undefined)
          log.calls.push({
            start: compaction.start,
            end: time,
            status: "error",
          });
        compaction = undefined;
        break;
      case "session/end-seed":
        if (data.inherited !== true) break;
        // everything so far is a copy of what the parent did
        Object.assign(log, { calls: [], turns: 0, running: false });
        step = undefined;
        compaction = undefined;
    }
  }
  budget.calls -= log.calls.length;
  const open = step?.waiting ? step : compaction;
  if (open) log.open = { start: open.start, status: "cancelled" };
  return log;
}

function streamUsage(stream: unknown): unknown {
  if (!Array.isArray(stream)) return undefined;
  return stream
    .map((part) => object(object(part).chunk))
    .findLast(({ type }) => type === "usage")?.usage;
}

/** A line of the log; the last one can be cut in the middle. */
function parse(line: string): Record<string, unknown> {
  try {
    return object(JSON.parse(line));
  } catch {
    return {};
  }
}

/** The fields of an object, none for anything else. */
export function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}
