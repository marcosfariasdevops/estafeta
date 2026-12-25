import type { ResolvedSession } from "../config/resolve.ts";
import { estimateUsage, type TurnText } from "../estimation/usage.ts";
import type { Harness, Prices, SpanStatus } from "../generated/schemas.ts";
import { type Pricing, pricingOf } from "../pricing/table.ts";
import type { Span } from "../telemetry/recorder.ts";
import type { Counts } from "../telemetry/usage.ts";
import { object, type SessionLog } from "./session-log.ts";

/** What the driver saw of a turn. */
export interface TurnReport {
  /** The ACP messages that the agent sent for this turn, its last answer included. */
  messages: unknown[];
  text: TurnText;
  /** Left out, the answer decides: without one the turn is an error. */
  status?: SpanStatus;
  errorCode?: string;
}

/** The tokens of one model in a turn. */
interface Part {
  model?: unknown;
  counts: Counts | undefined;
  status?: SpanStatus;
  /** Its times, when it is one request. */
  request?: { start: unknown; end: unknown };
}

/**
 * Records the usage and the cost of the turns of one new session, as ADR 0004
 * defines them. Use one for each session, and end its turns in their order.
 */
export class SessionUsage {
  /** For `round.turn(session, pricing)`. */
  readonly pricing: Pricing;
  readonly #session: Pick<ResolvedSession, "harness" | "model" | "backend">;
  readonly #prices: Prices;
  readonly #log: SessionLog | undefined;
  /** What the session had cost after its last turn, undefined when nobody knows. */
  #cost: { amount: number; currency?: unknown } | undefined = { amount: 0 };

  /** DeepSeek Harness needs its log: nothing else has its tokens. */
  constructor(
    session: Pick<ResolvedSession, "harness" | "model" | "backend">,
    prices: Prices,
    log?: SessionLog,
  ) {
    this.#session = session;
    this.#prices = prices;
    this.#log = log;
    this.pricing = pricingOf(prices, session);
  }

  /** Ends a turn with everything that is known about its tokens and its cost. */
  async end(turn: Span, report: TurnReport): Promise<void> {
    // reading the log and counting take time that is not of the turn
    turn.stop();
    const answer = report.messages
      .map((message) => object(object(message).result))
      .findLast(({ stopReason }) => stopReason !== undefined);
    const status =
      report.status ??
      (!answer
        ? "error"
        : answer.stopReason === "cancelled"
          ? "cancelled"
          : "ok");

    const { harness } = this.#session;
    const own = turnCounts(harness, report.messages, answer);
    const parts: Part[] = this.#log
      ? (await this.#log.next()).map(({ start, end, usage, ...call }) => ({
          ...call,
          counts: countsOf(harness, usage),
          request: { start, end },
        }))
      : modelUsage(harness, answer);
    // a timeout can have ended the turn during the wait
    if (turn.ended) return;
    this.#recordParts(turn, parts, status);
    if (own && !covers(parts, own))
      turn.usage(harness === "claude" ? atLeast(own) : own);
    this.#recordCost(turn, report.messages, status);
    await estimateUsage(turn, this.#session, report.text);
    turn.end(status, report.errorCode);
  }

  #recordParts(turn: Span, parts: Part[], status: SpanStatus): void {
    // the price of the turn is enough when there is no other model
    const others = parts.some(
      ({ model }) => model !== undefined && model !== this.#session.model,
    );
    for (const { model, counts, request, ...part } of parts) {
      const call = turn.child("model_call", {}, wall(request?.start));
      if (!request) call.set({ "estafeta.usage.several_requests": true });
      call.answeredBy(model);
      if (others)
        call.price(
          pricingOf(this.#prices, {
            ...this.#session,
            ...(typeof model === "string" && { model }),
          }),
        );
      if (counts) call.usage(counts);
      if (request) call.stop(wall(request.end));
      call.end(part.status ?? status);
    }
  }

  /** The agent reports what the whole session has cost so far. */
  #recordCost(turn: Span, messages: unknown[], status: SpanStatus): void {
    const { amount, currency } = object(
      updates(messages).findLast(({ cost }) => cost !== undefined)?.cost,
    );
    const before = this.#cost;
    this.#cost = undefined;
    if (typeof amount !== "number" || !Number.isFinite(amount)) return;
    if (
      before &&
      amount >= before.amount &&
      (before.currency === undefined || before.currency === currency)
    )
      // hides the noise of the subtraction
      turn.reportedCost(Number((amount - before.amount).toFixed(12)), currency);
    // the cost of a turn that stopped early can still grow
    if (status === "ok") this.#cost = { amount, currency };
  }
}

/** The updates of the session in these messages. */
function updates(messages: unknown[]): Record<string, unknown>[] {
  return messages.map((message) =>
    object(object(object(message).params).update),
  );
}

/** What the agent says about the whole turn. */
function turnCounts(
  harness: Harness,
  messages: unknown[],
  answer: Record<string, unknown> | undefined,
): Counts | undefined {
  const counts = countsOf(harness, answer?.usage);
  if (counts || harness !== "antigravity") return counts;
  // it says on the way how much the turn has used, so a timeout leaves a part
  const last = updates(messages)
    .map(({ _meta }) => object(object(_meta).antigravity).turnUsage)
    .findLast((usage) => usage !== undefined);
  return countsOf(harness, last);
}

/**
 * The tokens of each model in the turn. Claude Code has calls here that its
 * total leaves out, and the real numbers of a cancelled turn.
 */
function modelUsage(
  harness: Harness,
  answer: Record<string, unknown> | undefined,
): Part[] {
  const { model_usage } = object(object(answer?._meta).quota);
  if (!Array.isArray(model_usage)) return [];
  return model_usage
    .map(object)
    .filter(({ token_count }) => !isZero(fieldsOf(token_count)))
    .map(({ model, token_count }) => ({
      model,
      counts: countsOf(harness, token_count),
    }));
}

type Fields = Record<
  "input" | "output" | "read" | "write" | "reasoning" | "total",
  number | undefined
>;

/** The fields of a harness, which has more than one name for some. */
function fieldsOf(value: unknown): Fields {
  const usage = object(value);
  const field = (...names: string[]) =>
    names
      .map((name) => usage[name])
      .find(
        (count): count is number =>
          Number.isSafeInteger(count) && Number(count) >= 0,
      );
  return {
    input: field("inputTokens"),
    output: field("outputTokens"),
    read: field("cachedReadTokens", "cachedInputTokens", "cacheReadTokens"),
    write: field(
      "cachedWriteTokens",
      "cacheWriteInputTokens",
      "cacheWriteTokens",
    ),
    reasoning: field(
      "thoughtTokens",
      "reasoningOutputTokens",
      "reasoningTokens",
    ),
    total: field("totalTokens"),
  };
}

/** A turn always has an input: zeros are what a harness sends when it does not know. */
function isZero(fields: Fields): boolean {
  const known = Object.values(fields).filter((count) => count !== undefined);
  return known.length > 0 && known.every((count) => count === 0);
}

/**
 * The counts of ADR 0004: input with the cache, and output with the reasoning.
 * No harness includes the cache, and only OpenCode leaves the reasoning out
 * (docs/spikes/acpx-ai-jail.md). The total shows whether that still holds.
 */
function countsOf(harness: Harness, value: unknown): Counts | undefined {
  const fields = fieldsOf(value);
  const { input, output, total } = fields;
  if (input === undefined || output === undefined || isZero(fields))
    return undefined;
  const apart = harness === "opencode";
  const parts = [
    fields.read,
    fields.write,
    ...(apart ? [fields.reasoning] : []),
  ];
  const sum = parts.reduce<number>(
    (all, part) => all + (part ?? 0),
    input + output,
  );
  // the fields mean something else than they did
  if (total !== undefined && sum > total) return undefined;
  const complete = sum === total;
  // a field that is missing is 0 when the total has no room for it
  const part = (count: number | undefined) =>
    count ?? (complete ? 0 : undefined);
  const [read, write] = [part(fields.read), part(fields.write)];
  const reasoning = apart ? part(fields.reasoning) : fields.reasoning;
  const hidden = total !== undefined && !complete;
  const count = (value: number | undefined, lowerBound = false) =>
    value === undefined
      ? undefined
      : { value, source: "reported" as const, lowerBound };
  const counts = {
    input: count(
      input + (read ?? 0) + (write ?? 0),
      hidden || read === undefined || write === undefined,
    ),
    output: count(
      output + (apart ? (reasoning ?? 0) : 0),
      hidden || (apart && reasoning === undefined),
    ),
    cache_read: count(read),
    cache_write: count(write),
    // Claude Code always says 0 here, also when the model did think
    reasoning: harness === "claude" ? undefined : count(reasoning),
  };
  return Object.fromEntries(
    Object.entries(counts).filter(([, found]) => found),
  );
}

/** The total of Claude Code never has its hidden call. */
function atLeast(counts: Counts): Counts {
  return Object.fromEntries(
    Object.entries(counts).map(([metric, count]) => [
      metric,
      { ...count, lowerBound: true },
    ]),
  );
}

/** Whether these parts have at least what the turn has. */
function covers(parts: Part[], turn: Counts): boolean {
  return (["input", "output"] as const).every((metric) => {
    const values = parts.map(({ counts }) => counts?.[metric]?.value);
    if (!values.every((value) => typeof value === "number")) return false;
    const sum = values.reduce((all, value) => all + value, 0);
    return values.length > 0 && sum >= Number(turn[metric]?.value ?? 0);
  });
}

/** A time from the log of a harness, on the wall clock. */
function wall(time: unknown): { wall: number } | undefined {
  return typeof time === "number" ? { wall: time } : undefined;
}
