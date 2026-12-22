import type {
  SpanAttributes,
  TokenCount,
  TraceSpan,
} from "../generated/schemas.ts";
import { InputError } from "../validation.ts";

/** The token metrics of ADR 0004, with the names they have in a span. */
export const metrics = {
  input: "input_tokens",
  output: "output_tokens",
  cache_read: "cache_read.input_tokens",
  cache_write: "cache_write.input_tokens",
  reasoning: "reasoning.output_tokens",
} as const;
export type Metric = keyof typeof metrics;

/** From the weakest to the strongest: a stronger source replaces a weaker one. */
const sources = ["unknown", "estimated", "backend", "reported"] as const;
export type UsageSource = (typeof sources)[number];

/** A count as it arrives. An adapter is not trusted, so the value can be anything. */
export interface Count {
  value?: unknown;
  source: UsageSource;
  lowerBound?: boolean;
}
export type Counts = Partial<Record<Metric, Count>>;
/** Which estimator made the number that each count has now. */
export type Estimators = Partial<Record<Metric, string>>;

/**
 * Returns the attributes with these counts. The strongest source of each count
 * stays, and the latest one of the same source. A malformed number becomes
 * unknown; a count without a source is a mistake of the caller and throws.
 */
export function addUsage(
  before: SpanAttributes,
  counts: Counts,
  estimator?: string,
  estimatorsBefore: Estimators = {},
): { attributes: SpanAttributes; estimators: Estimators } {
  const attributes = { ...before };
  const estimators = { ...estimatorsBefore };
  for (const [metric, count] of Object.entries(counts) as [Metric, Count][]) {
    const refuse = (message: string) =>
      new InputError("usage", [{ key: metric, message }]);
    const rank = sources.indexOf(count.source);
    if (rank < 0) throw refuse(`needs a source: ${sources.join(", ")}`);
    if (count.source === "estimated" && !estimator)
      throw refuse("needs the name and version of its estimator");

    const name = metrics[metric];
    const known = attributes[`estafeta.usage.${name}.source`];
    const knownRank = known ? sources.indexOf(known) : -1;
    const { value } = count;
    const valid =
      rank > 0 && Number.isSafeInteger(value) && (value as number) >= 0;
    // a malformed number says nothing against one from another source
    if (rank < knownRank || (!valid && knownRank > 0 && rank !== knownRank))
      continue;
    delete attributes[`gen_ai.usage.${name}`];
    delete attributes[`estafeta.usage.${name}.lower_bound`];
    delete estimators[metric];
    attributes[`estafeta.usage.${name}.source`] = valid
      ? count.source
      : "unknown";
    if (!valid) continue;
    attributes[`gen_ai.usage.${name}`] = value as number;
    const estimated = count.source === "estimated";
    // the harness adds a system prompt and tools that no estimate can see
    if (count.lowerBound || (estimated && metric === "input"))
      attributes[`estafeta.usage.${name}.lower_bound`] = true;
    if (estimated && estimator) estimators[metric] = estimator;
  }
  // one attribute serves the whole span, so it lists each estimator once
  const names = [...new Set(Object.values(estimators))].join(", ");
  if (names) attributes["estafeta.usage.estimator"] = names;
  else delete attributes["estafeta.usage.estimator"];
  return { attributes, estimators };
}

/**
 * The spans that hold a metric of these turns: the turn, or its model calls
 * when only they have a number or when each of theirs has a stronger source.
 * The calls of a turn that did not end as ok are lower bounds: one can be missing.
 */
export function usageSpans(
  turns: UsageSpan[],
  calls: (turn: UsageSpan) => UsageSpan[],
  metric: Metric,
): UsageSpan[] {
  return turns.flatMap((turn) => {
    const parts = calls(turn);
    if (!parts.length || weakest(parts, metric) <= weakest([turn], metric))
      return [turn];
    if ((turn.status ?? "ok") === "ok") return parts;
    const mark = `estafeta.usage.${metrics[metric]}.lower_bound` as const;
    return parts.map((call) => ({
      ...call,
      attributes: { ...call.attributes, [mark]: true },
    }));
  });
}

/** The total of every metric over these turns and their model calls. */
export function countsOf(
  turns: UsageSpan[],
  calls: (turn: UsageSpan) => UsageSpan[],
): Record<Metric, TokenCount> {
  const count = (metric: Metric) =>
    totalTokens(usageSpans(turns, calls, metric), metric);
  return {
    input: count("input"),
    output: count("output"),
    cache_read: count("cache_read"),
    cache_write: count("cache_write"),
    reasoning: count("reasoning"),
  };
}

/** The rank of the weakest source of a metric in these spans. */
function weakest(spans: UsageSpan[], metric: Metric): number {
  const found = totalTokens(spans, metric).sources;
  return Math.min(...found.map((source) => sources.indexOf(source)));
}

export type UsageSpan = Pick<TraceSpan, "id" | "attributes"> &
  Partial<Pick<TraceSpan, "status">>;

/** The sum of one metric over spans. It is known only when each part is. */
export function totalTokens(spans: UsageSpan[], metric: Metric): TokenCount {
  const name = metrics[metric];
  const parts = spans.map(({ attributes }) => ({
    value: attributes[`gen_ai.usage.${name}`],
    source: attributes[`estafeta.usage.${name}.source`] ?? "unknown",
    lowerBound: attributes[`estafeta.usage.${name}.lower_bound`],
  }));
  const found = new Set(
    parts.map(({ value, source }) =>
      value === undefined ? "unknown" : source,
    ),
  );
  const sum = parts.reduce((total, { value = 0 }) => total + value, 0);
  if (!parts.length || !Number.isSafeInteger(sum)) found.add("unknown");
  return {
    ...(!found.has("unknown") && { value: sum }),
    sources: [...found].sort() as TokenCount["sources"],
    ...(!found.has("unknown") &&
      parts.some(({ lowerBound }) => lowerBound) && { lower_bound: true }),
  };
}
