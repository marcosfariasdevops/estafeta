import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type {
  Billing,
  QuotaWindows,
  ReviewOutcome,
  RunContext,
  RunStatus,
  RunSummary,
  SpanAttributes,
  SpanName,
  SpanStatus,
  TokenCount,
  ToolKind,
  TraceRecord,
  TraceSpan,
} from "../generated/schemas.ts";
import { stateDir } from "../paths.ts";
import {
  type Amount,
  addAmounts,
  costOf,
  type Period,
} from "../pricing/cost.ts";
import type { Pricing } from "../pricing/table.ts";
import { check, InputError } from "../validation.ts";
import {
  sessionSeconds,
  summarize,
  traceName,
  unionSeconds,
} from "./summary.ts";
import {
  addUsage,
  type Counts,
  countsOf,
  type Estimators,
  type Metric,
  metrics,
  totalTokens,
  usageSpans,
} from "./usage.ts";

/** Where each span may be (ADR 0004). */
const parents: Record<SpanName, SpanName[]> = {
  run: [],
  jail_start: ["run", "round"],
  adapter_start: ["run", "round"],
  session_open: ["run", "round"],
  round: ["run"],
  turn: ["round"],
  model_call: ["turn"],
  tool_call: ["turn"],
  permission_request: ["turn"],
};

export interface Options {
  runId: string;
  context: RunContext;
  /** Values that must never be written, such as the key of the backend. */
  secrets?: string[];
  /** The task, only when the run opts in. */
  brief?: string;
  directory?: string;
  /** Monotonic nanoseconds. */
  clock?: () => bigint;
  /** Milliseconds since 1970, for the prices that depend on the time of the day. */
  wallClock?: () => number;
}

/**
 * When something happened, as the driver or the log of a harness says it. One
 * clock is enough: the other one follows from how long ago it was.
 */
export interface Time {
  /** The clock of the recorder, which the host and the jail share. */
  monotonic?: bigint;
  /** Milliseconds since 1970. */
  wall?: number;
}
/** The same in nanoseconds since the start of the run, and on the wall clock. */
interface Moment {
  ns: number;
  wall: number;
}

export interface Outcome {
  status: RunStatus;
  errorCode?: string;
  reviewOutcome?: ReviewOutcome;
  /** How many observations the agent sent. */
  observations?: number;
  /** What was learned during the run, such as the version of the adapter. */
  context?: Partial<RunContext>;
  /**
   * Whether no flat plan of the run can have reached its limit: each was below
   * it before and after the run, and no quota window was reset in between.
   * Left out, a plan that may overflow has an unknown cost.
   */
  planStayedBelowLimit?: boolean;
}

type Counter =
  | "estafeta.retries"
  | "estafeta.rate_limits"
  | "estafeta.fallbacks"
  | "estafeta.fallbacks_refused"
  | "estafeta.timeouts";

/**
 * Writes the trace of one run. Each line goes to the file as soon as its span
 * ends, so the trace of a run that crashed can still be read.
 */
export class Recorder {
  readonly file: string;
  readonly run: Span;
  readonly #options: Options;
  readonly #clock: () => bigint;
  readonly #start: bigint;
  readonly #fd: number;
  readonly #records: TraceRecord[] = [];
  #spans = 0;
  #finished = false;
  readonly #accounts = new Set<string>();
  /** Use of each turn as a part of the limits of its plan, per window. */
  readonly #quota: (QuotaUse | undefined)[] = [];

  constructor(options: Options) {
    const { runId, context, brief } = options;
    must("common#/$defs/id", runId, "run id");
    this.#options = options;
    this.#clock = options.clock ?? process.hrtime.bigint;
    const directory = options.directory ?? join(stateDir(), "traces");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, traceName(runId));
    this.#start = this.#clock();
    const header: TraceRecord = {
      type: "header",
      schema_version: 1,
      trace_id: runId,
      started_at: new Date(this.wallTime()).toISOString(),
      context: this.cleanContext(context),
      ...(brief !== undefined && { brief: this.clean(brief) }),
    };
    must("trace#/$defs/header", header);
    // "x": a run never writes over the trace of another one
    this.#fd = openSync(this.file, "wx", 0o600);
    this.#append(header);
    this.run = new Span(this, "run");
  }

  /**
   * Records the exit code of the jail that this jail_start span started. Wait
   * for the jail before `finish`: nothing can be written after it.
   */
  jailExit(jail: Span, code: number): void {
    if (jail.name !== "jail_start")
      throw new Error("an exit code needs the jail_start span of its jail");
    this.write({
      type: "event",
      trace_id: this.#options.runId,
      name: "jail_exit",
      span_id: jail.id,
      time_ns: this.now(),
      attributes: { "estafeta.exit_code": code },
    });
  }

  /** Ends the run with every span that is still open, and returns its totals. */
  finish(outcome: Outcome): RunSummary {
    const { status, reviewOutcome, observations = 0, context } = outcome;
    this.run.closeChildren();
    this.run.set({
      "estafeta.run.status": status,
      "estafeta.run.review_outcome": reviewOutcome ?? "not_run",
      "estafeta.run.observations": observations,
      "estafeta.time.session": sessionSeconds(this.spans()),
      ...(outcome.planStayedBelowLimit && {
        "estafeta.cost.plan_stayed_below_limit": true,
      }),
      ...this.#quotaFraction(),
    });
    if (context) this.run.describe(context);
    const tokenizers = new Set(
      this.spans().flatMap(
        ({ attributes }) =>
          attributes["estafeta.usage.estimator"]?.split(", ") ?? [],
      ),
    );
    if (tokenizers.size)
      // it was cleaned when it was recorded
      this.run.addContext({
        "estafeta.version.tokenizer": [...tokenizers].join(", ").slice(0, 200),
      });
    this.run.close(
      status === "succeeded"
        ? "ok"
        : status === "cancelled" || status === "interrupted"
          ? "cancelled"
          : "error",
      outcome.errorCode,
    );
    this.#finished = true;
    closeSync(this.#fd);
    return summarize(this.#records);
  }

  /** @internal */
  now(): number {
    return Number(this.#clock() - this.#start);
  }

  /** @internal The moment of a time, now when it has none or a broken one. */
  moment(time: Time = {}): Moment {
    const now = { ns: this.now(), wall: this.wallTime() };
    const wall = Number.isFinite(time.wall) ? time.wall : undefined;
    const ns =
      time.monotonic !== undefined
        ? Number(time.monotonic - this.#start)
        : now.ns - (now.wall - (wall ?? now.wall)) * 1e6;
    return {
      ns: Math.round(ns),
      wall: wall ?? now.wall - (now.ns - ns) / 1e6,
    };
  }

  /** @internal The monotonic clock stops while the machine sleeps, so prices need this one. */
  wallTime(): number {
    return (this.#options.wallClock ?? Date.now)();
  }

  /** @internal */
  addQuota(account: string, use: QuotaUse | undefined): void {
    this.#accounts.add(account);
    this.#quota.push(use);
  }

  #quotaFraction(): SpanAttributes {
    const sum = (window: keyof QuotaUse) =>
      addAmounts(this.#quota.map((use) => use?.[window]));
    const [five_hours, week, month] = [
      sum("five_hours"),
      sum("week"),
      sum("month"),
    ];
    if (this.#accounts.size !== 1 || !five_hours || !week || !month) return {};
    return {
      "estafeta.cost.quota_fraction": {
        five_hours: five_hours.value,
        week: week.value,
        month: month.value,
      },
      ...(month.lower_bound && {
        "estafeta.cost.quota_fraction.lower_bound": true,
      }),
    };
  }

  /** @internal */
  nextId(): string {
    return String(++this.#spans);
  }

  /** @internal The spans that ended so far. */
  spans(): TraceSpan[] {
    return this.#records.filter((record) => record.type === "span");
  }

  /** @internal A copy without the secrets. */
  clean<T>(value: T): T {
    return redact(value, this.#options.secrets ?? []);
  }

  /** @internal The same for a context. A name that the word made too long is only the word. */
  cleanContext<T extends Partial<RunContext>>(context: T): T {
    const clean = this.clean(context) as Record<string, unknown>;
    const before = context as Record<string, unknown>;
    const refuses = (key: string, value: unknown) =>
      check("common#/$defs/runContext", { [key]: value }, { trusted: true })
        .length > 0;
    const { "estafeta.skills": skills } = context;
    for (const [key, value] of Object.entries(clean)) {
      if (!refuses(key, value) || refuses(key, before[key])) continue;
      clean[key] =
        key === "estafeta.skills"
          ? skills?.map((skill) => {
              const { name } = this.clean(skill);
              const long = refuses("estafeta.profile", name);
              return { ...skill, name: long ? "redacted" : name };
            })
          : "redacted";
    }
    return clean as T;
  }

  /** @internal The billing of the run, where no round or turn has another. */
  get billing(): Billing {
    return this.#options.context["estafeta.billing"];
  }

  /** @internal The text in the line must be clean already. */
  write(record: TraceRecord): void {
    // the number of a closed file can already belong to another one
    if (this.#finished) throw new Error("the run has finished");
    must(`trace#/$defs/${record.type}`, record);
    this.#append(record);
  }

  #append(record: TraceRecord): void {
    appendFileSync(this.#fd, `${JSON.stringify(record)}\n`);
    this.#records.push(record);
  }

  /** @internal */
  get traceId(): string {
    return this.#options.runId;
  }
}

/** One part of a run. Made by Recorder and by `child`. */
export class Span {
  readonly id: string;
  readonly name: SpanName;
  readonly #recorder: Recorder;
  readonly #parent: Span | undefined;
  readonly #start: Moment;
  /** When its work was over, if that was before `end`. */
  #stopped: Moment | undefined;
  #end: Moment | undefined;
  /** The model calls of this turn that ended. */
  readonly #calls = new Map<string, Span>();
  /** The end of the last part. */
  #latest: Moment | undefined;
  #attributes: SpanAttributes = {};
  #estimators: Estimators = {};
  #context: Partial<RunContext> | undefined;
  readonly #open = new Set<Span>();
  readonly #ended: TraceSpan[] = [];
  #accepted: number | undefined;
  #pricing: Pricing | undefined;
  #done = false;

  /** @internal */
  constructor(recorder: Recorder, name: SpanName, parent?: Span, start?: Time) {
    this.#recorder = recorder;
    this.name = name;
    this.#parent = parent;
    this.id = recorder.nextId();
    this.#start =
      name === "run"
        ? { ns: 0, wall: recorder.wallTime() }
        : this.#within(
            recorder.moment(start),
            parent ? parent.#start : undefined,
          );
  }

  /** This moment, or the nearest one from `from` to now or to where the parent stopped. */
  #within({ ns, wall }: Moment, from?: Moment): Moment {
    const parent = this.#parent;
    const to =
      (parent ? parent.#limit() : undefined) ?? this.#recorder.moment();
    return {
      ns: Math.max(Math.min(ns, to.ns), from?.ns ?? 0),
      wall: Math.max(Math.min(wall, to.wall), from?.wall ?? 0),
    };
  }

  /** When this span, or one above it, stopped. Nothing in it is later. */
  #limit(): Moment | undefined {
    const parent = this.#parent;
    return this.#stopped ?? (parent ? parent.#limit() : undefined);
  }

  /** The last moment that something in this span has so far. */
  #reached(): Moment {
    const open = [...this.#open].map((span) => span.#reached());
    return [this.#stopped, this.#latest, ...open].reduce<Moment>(
      later,
      this.#start,
    );
  }

  /**
   * Starts a part of this span, now or at the given time. That time can come
   * from the jail: it is moved into this span and never after now.
   */
  child(name: SpanName, attributes: SpanAttributes = {}, start?: Time): Span {
    this.#mustBeOpen();
    if (!parents[name].includes(this.name))
      throw new Error(`a ${name} span cannot be in a ${this.name} span`);
    if (name === "turn" && attributes["estafeta.session"] === undefined)
      throw new Error("a turn needs its session; use turn()");
    if (
      (name === "tool_call" || name === "permission_request") &&
      attributes["estafeta.tool.kind"] === undefined
    )
      throw new Error(`a ${name} needs its kind; use tool()`);
    const span = new Span(this.#recorder, name, this, start);
    span.set(attributes);
    this.#open.add(span);
    return span;
  }

  /**
   * Starts a turn of the session that this session_open span opened. Without
   * `pricing` its cost is unknown.
   */
  turn(session: Span, pricing?: Pricing, start?: Time): Span {
    if (session.name !== "session_open")
      throw new Error("a turn needs the session_open span of its session");
    const turn = this.child("turn", { "estafeta.session": session.id }, start);
    turn.#pricing = pricing;
    if (pricing) {
      const version = { "estafeta.version.prices": pricing.version };
      this.#recorder.run.describe(version);
      // a run that crashes has no run span
      turn.describe(version);
    }
    return turn;
  }

  /**
   * The prices of this model call, where its turn used more than one model.
   * They come from the same table as those of the turn, which needs its own.
   * Record every call of such a turn: the cost of the turn is their sum, and a
   * call that is missing shows only when the turn has a higher count.
   */
  price(pricing: Pricing): void {
    this.#mustBeOpen();
    if (this.name !== "model_call")
      throw new Error("only a model call has a price of its own; use turn()");
    const turn = this.#parent;
    if (!(turn ? turn.#pricing : undefined))
      throw new Error("a price of a model call needs the pricing of its turn");
    this.#pricing = pricing;
  }

  /** Starts a tool call or a permission request. A kind that ACP does not know is "other". */
  tool(
    name: "tool_call" | "permission_request",
    kind: unknown,
    start?: Time,
  ): Span {
    const known = !check("common#/$defs/toolKind", kind, { trusted: true })
      .length;
    return this.child(
      name,
      { "estafeta.tool.kind": known ? (kind as ToolKind) : "other" },
      start,
    );
  }

  /** Adds attributes. An invalid one throws an InputError and changes nothing. */
  set(attributes: SpanAttributes): void {
    // cleaned here, so that what is accepted now is what the end writes
    this.#replace({
      ...this.#attributes,
      ...this.#recorder.clean(attributes),
    });
  }

  #replace(attributes: SpanAttributes): void {
    this.#mustBeOpen();
    if (
      this.name !== "model_call" &&
      attributes["estafeta.usage.several_requests"] !== undefined
    )
      throw new Error("only a model call can stand for several requests");
    must("trace#/$defs/attributes", attributes);
    this.#attributes = attributes;
  }

  /** What differs from the run in this part, such as the profile of a review. */
  describe(context: Partial<RunContext>): void {
    this.addContext(this.#recorder.cleanContext(context));
  }

  /** @internal The same for a context without secrets: a second time would clean the word itself. */
  addContext(context: Partial<RunContext>): void {
    this.#mustBeOpen();
    must("common#/$defs/runContext", context);
    this.#context = { ...this.#context, ...context };
  }

  /** The model that the adapter says it used. Anything but a model id is left out. */
  answeredBy(model: unknown): void {
    this.#mustBeOpen();
    if (typeof model !== "string") return;
    const context = { "gen_ai.response.model": this.#recorder.clean(model) };
    if (!check("common#/$defs/runContext", context, { trusted: true }).length)
      this.#context = { ...this.#context, ...context };
  }

  /** Adds token counts; the strongest source of each one stays. */
  usage(counts: Counts, estimator?: string): void {
    this.#mustBeOpen();
    if (this.name !== "turn" && this.name !== "model_call")
      throw new Error(`a ${this.name} span has no usage`);
    const { attributes, estimators } = addUsage(
      this.#attributes,
      counts,
      this.#recorder.clean(estimator),
      this.#estimators,
    );
    this.#replace(attributes);
    this.#estimators = estimators;
  }

  /**
   * What this turn or model call knows of a token count so far, with its model
   * calls. `atLeast` adds up what is known, also when the total is not.
   */
  tokens(metric: Metric): TokenCount & { atLeast: number } {
    const own = { id: this.id, attributes: this.#attributes };
    const calls = [
      ...this.#ended.filter(({ name }) => name === "model_call"),
      ...[...this.#open]
        .filter(({ name }) => name === "model_call")
        .map((call) => ({ id: call.id, attributes: call.#attributes })),
    ];
    const count = totalTokens(
      usageSpans([own], () => calls, metric),
      metric,
    );
    const known = calls.reduce(
      (sum, call) => sum + (totalTokens([call], metric).value ?? 0),
      0,
    );
    return { ...count, atLeast: Math.max(count.value ?? 0, known) };
  }

  /** The cost that the agent reports for this turn. It is kept, and never used as the cost. */
  reportedCost(value: unknown, currency: unknown): void {
    if (this.name !== "turn") throw new Error("only a turn has a cost");
    const {
      "estafeta.cost.reported": _,
      "estafeta.cost.reported.currency": __,
      ...others
    } = this.#attributes;
    this.#replace(others);
    const attributes = {
      "estafeta.cost.reported": value,
      "estafeta.cost.reported.currency": currency,
    } as SpanAttributes;
    // it comes from inside the jail
    if (
      !check("trace#/$defs/attributes", attributes, { trusted: false }).length
    )
      this.set(attributes);
  }

  /** Adds one to a counter of the run, or to the rate limits of a turn. */
  count(counter: Counter): void {
    const owner = counter === "estafeta.rate_limits" ? "turn" : "run";
    if (this.name !== owner)
      throw new Error(`${counter} is counted on the ${owner} span`);
    this.set({ [counter]: (this.#attributes[counter] ?? 0) + 1 });
  }

  /** The transport accepted the prompt of this turn. */
  promptAccepted(): void {
    this.#accepted ??= this.#recorder.now();
  }

  /** A chunk of output or thought arrived. Only the first one after the prompt counts. */
  outputArrived(): void {
    const key = "estafeta.time.to_first_token";
    if (this.#done || this.#accepted === undefined) return;
    if (this.#attributes[key] !== undefined) return;
    this.set({ [key]: (this.#recorder.now() - this.#accepted) / 1e9 });
  }

  /**
   * The work of this span was over now, or at the given time. What follows
   * until `end`, such as an estimate, does not count as its time. The first
   * call decides. It is not before anything that a part of this span has.
   */
  stop(time?: Time): void {
    this.#mustBeOpen();
    this.#stopped ??= this.#within(
      this.#recorder.moment(time),
      this.#reached(),
    );
  }

  /** Whether the span has ended. */
  get ended(): boolean {
    return this.#done;
  }

  /**
   * Ends the span and what is still open in it. Ending it again does nothing.
   * The run ends with `finish`.
   */
  end(status: SpanStatus = "ok", errorCode?: string): void {
    if (this.name === "run") throw new Error("the run ends with finish()");
    this.close(status, errorCode);
  }

  /** @internal */
  close(status: SpanStatus, errorCode?: string): void {
    if (this.#done) return;
    const code = "trace#/$defs/span/properties/error_code";
    if (errorCode !== undefined) must(code, errorCode, "error code");
    let cleanCode = this.#recorder.clean(errorCode);
    // the word can make a code too long
    if (
      cleanCode !== undefined &&
      check(code, cleanCode, { trusted: true }).length
    )
      cleanCode = "redacted";
    const paused = this.#stopped !== undefined;
    this.stop();
    this.closeChildren();
    const end = this.#stopped as Moment;
    this.#end = end;
    if (status !== "ok") this.#markPartialUsage();
    if (this.name === "turn" || this.name === "model_call") {
      this.set({
        "estafeta.time.started_at": new Date(this.#start.wall).toISOString(),
        "estafeta.time.ended_at": new Date(end.wall).toISOString(),
      });
    }
    if (this.name === "turn") {
      const after = (this.#recorder.now() - end.ns) / 1e9;
      if (paused && after > 0) this.set({ "estafeta.time.after_stop": after });
      this.#measureTurn(status);
      this.#priceTurn(status === "ok");
    }
    if (this.name === "permission_request")
      this.#replace({
        // nobody answered it
        "estafeta.permission.outcome": "cancelled",
        ...this.#attributes,
      });
    const span: TraceSpan = {
      type: "span",
      trace_id: this.#recorder.traceId,
      id: this.id,
      ...(this.#parent && { parent_id: this.#parent.id }),
      name: this.name,
      start_ns: this.#start.ns,
      end_ns: end.ns,
      status,
      ...(cleanCode !== undefined && { error_code: cleanCode }),
      ...(this.#context && { context: this.#context }),
      attributes: this.#attributes,
    };
    this.#recorder.write(span);
    this.#done = true;
    this.#parent?.childEnded(this, span);
  }

  /** @internal */
  closeChildren(): void {
    for (const span of this.#open) span.end("cancelled");
  }

  /** @internal */
  childEnded(child: Span, span: TraceSpan): void {
    this.#open.delete(child);
    if (child.#end) this.#latest = later(child.#end, this.#latest);
    if (this.name !== "turn") return;
    this.#ended.push(span);
    if (child.name === "model_call") this.#calls.set(child.id, child);
  }

  #measureTurn(status: SpanStatus): void {
    const union = (name: SpanName) =>
      unionSeconds(this.#ended.filter((span) => span.name === name));
    this.set({
      "estafeta.time.tool": union("tool_call"),
      "estafeta.time.permission_wait": union("permission_request"),
    });
    // never taken from other times: an adapter without model calls leaves it unknown
    const calls = this.#ended.filter(({ name }) => name === "model_call");
    if (
      !calls.length ||
      calls.some(
        ({ attributes }) => attributes["estafeta.usage.several_requests"],
      )
    )
      return;
    const model = union("model_call");
    this.set({ "estafeta.time.model": model });
    const turn = { id: this.id, attributes: this.#attributes, status };
    const output = totalTokens(
      usageSpans([turn], () => calls, "output"),
      "output",
    );
    if (output.value === undefined || model === 0) return;
    this.set({
      "estafeta.output_tokens_per_second": output.value / model,
      ...(output.lower_bound && {
        "estafeta.output_tokens_per_second.lower_bound": true,
      }),
    });
  }

  #hasTokens(): boolean {
    return Object.values(metrics).some(
      (name) => this.#attributes[`gen_ai.usage.${name}`] !== undefined,
    );
  }

  /** A harness that stopped early can miss tokens, or send zeros. */
  #markPartialUsage(): void {
    for (const name of Object.values(metrics))
      if (this.#attributes[`gen_ai.usage.${name}`] !== undefined)
        this.set({ [`estafeta.usage.${name}.lower_bound`]: true });
  }

  /** The billing of this part: its own, or the one of what it belongs to. */
  #billing(): Billing {
    const parent = this.#parent;
    return (
      this.#context?.["estafeta.billing"] ??
      (parent ? parent.#billing() : this.#recorder.billing)
    );
  }

  #priceTurn(complete: boolean): void {
    if (!this.#pricing) {
      // its use of the plan is missing from the total
      if (this.#billing() === "flat") this.#recorder.addQuota("", undefined);
      return;
    }
    const { billing, account, mayOverflow } = this.#pricing;
    const parts = this.#costs()?.map(({ amount, ...part }) => ({
      ...part,
      amount:
        amount && !complete
          ? { ...amount, lower_bound: true as const }
          : amount,
    }));
    const [currency, ...others] = new Set(
      parts?.map(({ pricing }) => pricing.price?.currency),
    );
    const equivalent =
      parts && currency && !others.length
        ? addAmounts(parts.map(({ amount }) => amount))
        : undefined;
    if (currency && equivalent)
      this.set({
        "estafeta.cost.currency": currency,
        "estafeta.cost.metered_equivalent": equivalent.value,
        ...(equivalent.lower_bound && {
          "estafeta.cost.metered_equivalent.lower_bound": true,
        }),
      });
    const metered = billing === "metered" ? equivalent : { value: 0 };
    if (mayOverflow) this.set({ "estafeta.cost.may_overflow": true });
    else if (metered)
      this.set({
        "estafeta.cost.metered": metered.value,
        ...(metered.lower_bound && {
          "estafeta.cost.metered.lower_bound": true,
        }),
      });
    if (billing !== "flat") return;
    // a plan can have another limit for each model
    const use = (window: keyof QuotaWindows) =>
      addAmounts(
        (equivalent ? (parts ?? []) : [undefined]).map((part) => {
          const limit = part?.pricing.limits?.[window];
          return part?.amount && limit !== undefined
            ? { ...part.amount, value: part.amount.value / limit }
            : undefined;
        }),
      );
    const [five_hours, week, month] = [
      use("five_hours"),
      use("week"),
      use("month"),
    ];
    this.#recorder.addQuota(
      account,
      five_hours && week && month && { five_hours, week, month },
    );
  }

  /**
   * What the tokens of this turn cost at the metered price: of each model call,
   * or of the turn. Undefined when the turn used models without a price.
   */
  #costs(): { pricing: Pricing; amount: Amount | undefined }[] | undefined {
    const pricing = this.#pricing as Pricing;
    const calls = this.#ended.filter(({ name }) => name === "model_call");
    const spans = [...this.#calls.values()];
    const ownPrices = spans.some((call) => call.#pricing);
    const answered = this.#context?.["gen_ai.response.model"];
    const models = new Set(answered === undefined ? [] : [answered]);
    let unnamed = false;
    for (const call of spans) {
      const model =
        call.#context?.["gen_ai.response.model"] ??
        call.#context?.["gen_ai.request.model"];
      if (model !== undefined) models.add(model);
      // one that ended before it had a name or a token says nothing
      else if (call.#hasTokens()) unnamed = true;
    }
    // without the name of the turn, nobody knows that it is the same model
    const several =
      models.size > 1 || (unnamed && models.size > 0 && answered === undefined);
    if (several && !spans.every((call) => call.#pricing)) return undefined;

    const turn = { id: this.id, attributes: this.#attributes };
    const now = {
      start: this.#start.wall,
      end: (this.#end ?? this.#start).wall,
    };
    const both = ["input", "output"] as const;
    // the calls say more about the size and the time of each request
    const fromCalls = both.every(
      (metric) => usageSpans([turn], () => calls, metric)[0] !== turn,
    );
    const cost = (
      { price }: Pricing,
      counts: Record<Metric, TokenCount>,
      period: Period,
    ) => price && costOf(counts, price.model, period);
    if (!fromCalls && !ownPrices)
      return [
        {
          pricing,
          amount: cost(
            pricing,
            countsOf([turn], () => calls),
            { ...now, oneRequest: false },
          ),
        },
      ];
    // the turn knows of tokens that no call with a price has
    const missing = both.some(
      (metric) =>
        usageSpans([turn], () => calls, metric)[0] === turn &&
        (totalTokens([turn], metric).value ?? 0) >
          (totalTokens(calls, metric).value ?? 0),
    );
    return calls.map((call) => {
      const span = this.#calls.get(call.id);
      const own = (span ? span.#pricing : undefined) ?? pricing;
      const total = call.attributes["estafeta.usage.several_requests"];
      const amount = cost(
        own,
        countsOf([call], () => []),
        {
          // nobody knows when in the turn several requests ran
          ...(span && !total
            ? { start: span.#start.wall, end: (span.#end ?? span.#start).wall }
            : now),
          oneRequest: !total,
        },
      );
      return {
        pricing: own,
        amount: amount && missing ? { ...amount, lower_bound: true } : amount,
      };
    });
  }

  #mustBeOpen(): void {
    if (this.#done) throw new Error(`the ${this.name} span has ended`);
  }
}

const later = (one: Moment, other: Moment | undefined): Moment =>
  other
    ? { ns: Math.max(one.ns, other.ns), wall: Math.max(one.wall, other.wall) }
    : one;

type QuotaUse = Record<keyof QuotaWindows, Amount>;

function must(schema: string, value: unknown, source = "trace"): void {
  const problems = check(schema, value, { trusted: true });
  if (problems.length) throw new InputError(source, problems);
}

/** Fields with a fixed set of values or a strict form, which cannot hold a secret. */
const fixed =
  /^(estafeta\.(contract\.kind|time\.(started|ended)_at|cost\.(reported\.)?currency|billing|session|tool\.kind|permission\.outcome|run\.status|run\.review_outcome|usage\..*\.source)|sha256|mode|delivery)$/;

/**
 * A copy without the secrets. The word that replaces them is valid in an
 * identifier too.
 */
function redact<T>(value: T, secrets: string[]): T {
  const known = secrets.filter(Boolean);
  const clean = (item: unknown): unknown => {
    if (typeof item === "string") return redactText(item, known);
    if (Array.isArray(item)) return item.map(clean);
    if (typeof item === "object" && item !== null)
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [
          key,
          fixed.test(key) ? inner : clean(inner),
        ]),
      );
    return item;
  };
  return clean(value) as T;
}

/**
 * Finds every secret in the original text before it replaces one: secrets can
 * overlap, and a short one can be part of the word itself.
 */
function redactText(text: string, secrets: string[]): string {
  const found: { from: number; to: number }[] = [];
  for (const secret of secrets)
    for (
      let from = text.indexOf(secret);
      from >= 0;
      from = text.indexOf(secret, from + 1)
    )
      found.push({ from, to: from + secret.length });
  let clean = "";
  let done = 0;
  for (const { from, to } of found.sort((a, b) => a.from - b.from)) {
    // one that starts inside the last one is covered by its word
    if (from >= done) clean += `${text.slice(done, from)}redacted`;
    done = Math.max(done, to);
  }
  return clean + text.slice(done);
}
