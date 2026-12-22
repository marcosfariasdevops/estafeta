import type { SpanAttributes, TokenCount } from "../generated/schemas.ts";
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
 * Adds counts to the attributes of a span. A malformed number becomes unknown; a
 * count without a source is a mistake of the caller and throws an InputError.
 */
export function addUsage(
  attributes: SpanAttributes,
  counts: Counts,
  estimator?: string,
): void {
  for (const [metric, count] of Object.entries(counts) as [Metric, Count][]) {
    const refuse = (message: string) =>
      new InputError("usage", [{ key: metric, message }]);
    const rank = sources.indexOf(count.source);
    if (rank < 0) throw refuse(`needs a source: ${sources.join(", ")}`);
    const { value } = count;
    const valid = Number.isSafeInteger(value) && (value as number) >= 0;
    const source = valid ? count.source : "unknown";
    if (source === "estimated" && !estimator)
      throw refuse("needs the name and version of its estimator");

    const name = metrics[metric];
    const known = attributes[`estafeta.usage.${name}.source`] ?? "unknown";
    if (sources.indexOf(source) < sources.indexOf(known)) continue;
    attributes[`estafeta.usage.${name}.source`] = source;
    delete attributes[`gen_ai.usage.${name}`];
    delete attributes[`estafeta.usage.${name}.lower_bound`];
    if (source === "unknown") continue;
    attributes[`gen_ai.usage.${name}`] = value as number;
    // the harness adds a system prompt and tools that no estimate can see
    if (count.lowerBound || (source === "estimated" && metric === "input"))
      attributes[`estafeta.usage.${name}.lower_bound`] = true;
  }
  const estimated = Object.values(metrics).some(
    (name) => attributes[`estafeta.usage.${name}.source`] === "estimated",
  );
  if (!estimated) delete attributes["estafeta.usage.estimator"];
  else if (estimator) attributes["estafeta.usage.estimator"] = estimator;
}

/** The sum of one metric over spans. It is known only when each part is. */
export function totalTokens(
  spans: { attributes: SpanAttributes }[],
  metric: Metric,
): TokenCount {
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
