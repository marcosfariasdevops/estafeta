import type {
  RunContext,
  RunSummary,
  SpanAttributes,
  SpanName,
  ToolTotals,
  TraceRecord,
  TraceSpan,
} from "../generated/schemas.ts";
import { type Amount, addAmounts } from "../pricing/cost.ts";
import { type Metric, metrics, totalTokens, usageSpans } from "./usage.ts";

const second = 1e9;

/**
 * Totals of one run from the lines of its trace. Without its run span the run
 * was interrupted: what it did after the last line is not known, so the tokens,
 * the times and the counters of the run are unknown. The other counts hold what
 * was seen.
 */
export function summarize(records: TraceRecord[]): RunSummary {
  const header = records.find((record) => record.type === "header");
  if (!header) throw new Error("a trace needs its header");
  const spans = records.filter((record) => record.type === "span");
  const named = (name: SpanName) => spans.filter((span) => span.name === name);
  const run = named("run")[0];
  const turns = named("turn");
  const attributes = run?.attributes ?? {};
  // the run span has it too, but not when the run crashed
  const prices = turns
    .flatMap(({ context }) => context?.["estafeta.version.prices"] ?? [])
    .at(-1);
  const calls = ({ id }: { id: string }) =>
    named("model_call").filter(({ parent_id }) => parent_id === id);
  /** Written with the run span only. */
  const counted = (key: CounterOfRun) => (run ? (attributes[key] ?? 0) : null);

  const ifEnded = (value: number | undefined) =>
    run === undefined || value === undefined ? null : value;
  const total = (name: SpanName) =>
    ifEnded(named(name).reduce((sum, span) => sum + seconds(span), 0));
  /** The sum over the turns; unknown as soon as one turn does not know it. */
  const sumOfTurns = (key: TimeOfTurn) => {
    const times = turns.map(({ attributes }) => attributes[key]);
    return ifEnded(
      times.reduce<number | undefined>(
        (sum, time) =>
          sum === undefined || time === undefined ? undefined : sum + time,
        0,
      ),
    );
  };
  // without a turn there was no model to wait for
  const model = turns.length ? sumOfTurns("estafeta.time.model") : null;
  const usage = Object.fromEntries(
    (Object.keys(metrics) as Metric[]).map((metric) => {
      const count = totalTokens(usageSpans(turns, calls, metric), metric);
      if (run || count.sources.includes("unknown")) return [metric, count];
      return [metric, { sources: [...count.sources, "unknown"] }];
    }),
  ) as unknown as NonNullable<RunSummary["usage"]>;
  const rate = model && usage.output.value !== undefined;
  const tools = toolTotals(spans);

  return {
    schema_version: 1,
    run_id: header.trace_id,
    trace: traceName(header.trace_id),
    started_at: header.started_at,
    status: attributes["estafeta.run.status"] ?? "interrupted",
    ...(run?.error_code !== undefined && { error_code: run.error_code }),
    ...(run && {
      review_outcome: attributes["estafeta.run.review_outcome"] ?? "not_run",
    }),
    observations: counted("estafeta.run.observations"),
    rounds: named("round").length,
    context: {
      ...header.context,
      ...(prices !== undefined && { "estafeta.version.prices": prices }),
      ...run?.context,
    } as RunContext,
    ...((turns.length > 0 || !run) && { usage, cost: costTotals(turns, run) }),
    seconds: {
      wall: ifEnded(run && seconds(run)),
      session: ifEnded(sessionSeconds(spans)),
      jail_start: total("jail_start"),
      adapter_start: total("adapter_start"),
      session_open: total("session_open"),
      to_first_token: turns.length
        ? sumOfTurns("estafeta.time.to_first_token")
        : null,
      model,
      tool: sumOfTurns("estafeta.time.tool"),
      permission_wait: sumOfTurns("estafeta.time.permission_wait"),
    },
    output_tokens_per_second: rate ? (usage.output.value ?? 0) / model : null,
    ...(rate &&
      usage.output.lower_bound && { output_rate_is_lower_bound: true }),
    tools,
    permission_denials: Object.values(tools).reduce(
      (sum, { denials }) => sum + denials,
      0,
    ),
    reliability: {
      retries: counted("estafeta.retries"),
      rate_limits: turns.reduce(
        (sum, turn) => sum + (turn.attributes["estafeta.rate_limits"] ?? 0),
        0,
      ),
      fallbacks: counted("estafeta.fallbacks"),
      fallbacks_refused: counted("estafeta.fallbacks_refused"),
      timeouts: counted("estafeta.timeouts"),
      exit_codes: records
        .filter((record) => record.type === "event")
        .map((event) => event.attributes["estafeta.exit_code"]),
    },
  };
}

type CounterOfRun =
  | "estafeta.run.observations"
  | "estafeta.retries"
  | "estafeta.fallbacks"
  | "estafeta.fallbacks_refused"
  | "estafeta.timeouts";

type TimeOfTurn =
  | "estafeta.time.to_first_token"
  | "estafeta.time.model"
  | "estafeta.time.tool"
  | "estafeta.time.permission_wait";

/** The file name of the trace of a run. */
export const traceName = (run: string) => `${run}.jsonl`;

export const seconds = (span: Pick<TraceSpan, "start_ns" | "end_ns">) =>
  (span.end_ns - span.start_ns) / second;

/**
 * From opening each session to the end of its last turn, added over the
 * sessions. What estafeta did after a turn, before the next one, is left out.
 */
export function sessionSeconds(spans: TraceSpan[]): number {
  return spans
    .filter(({ name }) => name === "session_open")
    .reduce((sum, { id, start_ns, end_ns }) => {
      const turns = spans.filter(
        ({ attributes }) => attributes["estafeta.session"] === id,
      );
      const last = Math.max(end_ns, ...turns.map((turn) => turn.end_ns));
      const busy = [{ start_ns, end_ns }, ...turns];
      const pauses = turns.map((turn) => {
        const pause = turn.attributes["estafeta.time.after_stop"] ?? 0;
        return {
          // a wrong time from the jail can be before the session
          start_ns: Math.max(start_ns, turn.end_ns),
          end_ns: Math.min(last, turn.end_ns + pause * second),
        };
      });
      // a turn that started during a pause counts whole
      const paused = unionSeconds([...busy, ...pauses]) - unionSeconds(busy);
      return sum + Math.max(0, (last - start_ns) / second - paused);
    }, 0);
}

/** How long at least one of the spans was open. */
export function unionSeconds(
  spans: Pick<TraceSpan, "start_ns" | "end_ns">[],
): number {
  let covered = 0;
  let until = 0;
  for (const span of spans.toSorted((a, b) => a.start_ns - b.start_ns)) {
    covered += Math.max(0, span.end_ns - Math.max(span.start_ns, until));
    until = Math.max(until, span.end_ns);
  }
  return covered / second;
}

function toolTotals(spans: TraceSpan[]): Record<string, ToolTotals> {
  const totals: Record<string, ToolTotals> = {};
  for (const span of spans) {
    if (span.name !== "tool_call" && span.name !== "permission_request")
      continue;
    const kind = span.attributes["estafeta.tool.kind"] ?? "other";
    totals[kind] ??= { calls: 0, failures: 0, denials: 0, seconds: 0 };
    const entry = totals[kind];
    if (span.name === "tool_call") {
      entry.calls++;
      entry.seconds += seconds(span);
      if (span.status === "error") entry.failures++;
    } else if (span.attributes["estafeta.permission.outcome"] === "denied")
      entry.denials++;
  }
  return totals;
}

/** The costs of a run. What nobody knows is null, as is every cost of an interrupted run. */
function costTotals(
  turns: TraceSpan[],
  run: TraceSpan | undefined,
): NonNullable<RunSummary["cost"]> {
  const all = turns.map(({ attributes }) => attributes);
  const ofRun = run?.attributes ?? {};
  /** One currency for every turn that has one, or none. */
  const same = (key: CurrencyKey) => {
    const [first, ...others] = new Set(all.flatMap((turn) => turn[key] ?? []));
    return others.length ? undefined : first;
  };
  const currency = same("estafeta.cost.currency");
  const mixed = all.some((turn) => turn["estafeta.cost.currency"]) && !currency;
  const sum = (key: CostKey, otherwise?: (turn: SpanAttributes) => boolean) => {
    if (!run || mixed) return null;
    const amounts = all.map((turn): Amount | undefined => {
      const value = turn[key];
      if (value === undefined) return otherwise?.(turn) ? { value: 0 } : value;
      return {
        value,
        ...(turn[`${key}.lower_bound`] && { lower_bound: true }),
      };
    });
    return addAmounts(amounts) ?? null;
  };
  const reportedIn = same("estafeta.cost.reported.currency");
  const reported = addAmounts(
    all.map(({ "estafeta.cost.reported": value }) =>
      value === undefined ? undefined : { value },
    ),
  );
  const quota = ofRun["estafeta.cost.quota_fraction"];
  return {
    ...(run && currency && { currency }),
    metered: sum(
      "estafeta.cost.metered",
      (turn) =>
        Boolean(turn["estafeta.cost.may_overflow"]) &&
        Boolean(ofRun["estafeta.cost.plan_stayed_below_limit"]),
    ),
    metered_equivalent: sum("estafeta.cost.metered_equivalent"),
    reported:
      run && reported && reportedIn
        ? { value: reported.value, currency: reportedIn }
        : null,
    quota_fraction: quota ?? null,
    ...(ofRun["estafeta.cost.quota_fraction.lower_bound"] && {
      quota_fraction_is_lower_bound: true,
    }),
  };
}

type CurrencyKey = "estafeta.cost.currency" | "estafeta.cost.reported.currency";
type CostKey = "estafeta.cost.metered" | "estafeta.cost.metered_equivalent";
