import type {
  RunContext,
  RunSummary,
  SpanName,
  ToolTotals,
  TraceRecord,
  TraceSpan,
} from "../generated/schemas.ts";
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
    context: { ...header.context, ...run?.context } as RunContext,
    ...((turns.length > 0 || !run) && { usage }),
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

/** From opening each session to the end of its last turn, added over the sessions. */
export function sessionSeconds(spans: TraceSpan[]): number {
  return spans
    .filter(({ name }) => name === "session_open")
    .reduce((sum, { id, start_ns, end_ns }) => {
      const ends = spans
        .filter(({ attributes }) => attributes["estafeta.session"] === id)
        .map((turn) => turn.end_ns);
      return sum + (Math.max(end_ns, ...ends) - start_ns) / second;
    }, 0);
}

/** How long at least one of the spans was open. */
export function unionSeconds(spans: TraceSpan[]): number {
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
