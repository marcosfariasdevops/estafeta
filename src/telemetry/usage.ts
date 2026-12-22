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

/**
 * Returns the attributes with these counts. The strongest source of each count
 * stays, and the latest one of the same source. A malformed number becomes
 * unknown; a count without a source is a mistake of the caller and throws.
 */
export function addUsage(
  before: SpanAttributes,
  counts: Counts,
  estimator?: string,
): SpanAttributes {
  const attributes = { ...before };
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
    attributes[`estafeta.usage.${name}.source`] = valid
      ? count.source
      : "unknown";
    if (!valid) continue;
    attributes[`gen_ai.usage.${name}`] = value as number;
    const estimated = count.source === "estimated";
    // the harness adds a system prompt and tools that no estimate can see
    if (count.lowerBound || (estimated && metric === "input"))
      attributes[`estafeta.usage.${name}.lower_bound`] = true;
    if (!estimated || !estimator) continue;
    // one name serves the whole span, so it lists each estimator once
    const names = attributes["estafeta.usage.estimator"]?.split(", ") ?? [];
    attributes["estafeta.usage.estimator"] = [
      ...new Set([...names, estimator]),
    ].join(", ");
  }
  if (
    !Object.values(metrics).some(
      (name) => attributes[`estafeta.usage.${name}.source`] === "estimated",
    )
  )
    delete attributes["estafeta.usage.estimator"];
  return attributes;
}

/**
 * The spans that hold a metric of these turns: the turn, or its model calls
 * when only they have a number.
 */
export function usageSpans(
  turns: UsageSpan[],
  calls: (turn: UsageSpan) => UsageSpan[],
  metric: Metric,
): UsageSpan[] {
  return turns.flatMap((turn) => {
    if (turn.attributes[`gen_ai.usage.${metrics[metric]}`] !== undefined)
      return [turn];
    const parts = calls(turn);
    return parts.length ? parts : [turn];
  });
}
export type UsageSpan = Pick<TraceSpan, "id" | "attributes">;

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
