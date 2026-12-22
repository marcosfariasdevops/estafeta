import type { ModelPrice, TokenCount } from "../generated/schemas.ts";
import type { Metric } from "../telemetry/usage.ts";

export interface Amount {
  value: number;
  lower_bound?: true;
}

/** When the tokens were used, in milliseconds since 1970. */
export interface Period {
  start: number;
  end: number;
  /** Whether the counts are of one request, and not of a turn with several. */
  oneRequest: boolean;
}

const minute = 60_000;
const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/**
 * The price of these tokens; undefined when it is unknown. Where a detail is
 * missing, such as how much of the input came from the cache, the cheapest
 * price that is possible applies and the amount is a lower bound.
 */
export function costOf(
  counts: Record<Metric, TokenCount>,
  price: ModelPrice,
  period: Period,
): Amount | undefined {
  const { input, output, cache_read, cache_write } = counts;
  if (input.value === undefined || output.value === undefined) return undefined;
  let lower = Boolean(input.lower_bound || output.lower_bound);
  const read = cache_read.value ?? 0;
  const write = cache_write.value ?? 0;
  // input includes both; an estimate of it can miss them
  const total = input.lower_bound
    ? Math.max(input.value, read + write)
    : input.value;
  const rest = total - read - write;
  if (rest < 0) return undefined;

  const above = price.above?.findLast(({ context }) => total > context);
  // a turn adds up its requests, so none of them has to be that large
  if (above && !period.oneRequest) lower = true;
  const rates = above && period.oneRequest ? above : price;
  if (read > 0 && rates.cache_read === undefined) return undefined;
  if (write > 0 && rates.cache_write === undefined) return undefined;

  // the table has the lowest price of a write; one that lasts longer costs more
  const mayWrite = cache_write.value === undefined || cache_write.lower_bound;
  if (write > 0 || (rest > 0 && mayWrite && rates.cache_write)) lower = true;

  const possible = [rates.input];
  for (const [count, rate] of [
    [cache_read, rates.cache_read],
    [cache_write, rates.cache_write],
  ] as const)
    if (rate !== undefined && (count.value === undefined || count.lower_bound))
      possible.push(rate);
  const cheapest = Math.min(...possible);
  if (rest > 0 && possible.some((rate) => rate !== cheapest)) lower = true;

  const factors = peakFactors(price.peak, period);
  if (factors.min !== factors.max) lower = true;
  const value =
    ((rest * cheapest +
      read * (rates.cache_read ?? 0) +
      write * (rates.cache_write ?? 0) +
      output.value * rates.output) /
      1e6) *
    factors.min;
  return amount(value, lower);
}

/** Adds amounts; one that is unknown makes the sum unknown. */
export function addAmounts(parts: (Amount | undefined)[]): Amount | undefined {
  let value = 0;
  for (const part of parts) {
    if (!part) return undefined;
    value += part.value;
  }
  return amount(
    value,
    parts.some((part) => part?.lower_bound),
  );
}

function amount(value: number, lower: boolean): Amount {
  // hides the noise of adding fractions
  const rounded = Number(value.toFixed(12));
  return { value: rounded, ...(lower && { lower_bound: true as const }) };
}

/** The lowest and the highest factor in a period. */
function peakFactors(
  peak: ModelPrice["peak"],
  { start, end }: Period,
): { min: number; max: number } {
  if (!peak) return { min: 1, max: 1 };
  const factorAt = (time: number) => {
    const date = new Date(time);
    const clock = date.toISOString().slice(11, 16);
    return peak.days.includes(
      days[date.getUTCDay()] as (typeof days)[number],
    ) && peak.hours.some(({ from, to }) => clock >= from && clock < to)
      ? peak.factor
      : 1;
  };
  const found = [factorAt(start), factorAt(end)];
  // peak hours start and end on a minute, and repeat every week
  const last = Math.min(end, start + 7 * 24 * 60 * minute);
  for (
    let time = Math.ceil(start / minute) * minute;
    time < last;
    time += minute
  )
    found.push(factorAt(time));
  return { min: Math.min(...found), max: Math.max(...found) };
}
