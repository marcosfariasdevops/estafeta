import { formatTable } from "../commands/table.ts";
import type {
  History,
  MoneyTotal,
  ProfileHistory,
  RunSummary,
  SecondTotal,
  Sum,
  TokenCount,
  TokenTotal,
} from "../generated/schemas.ts";
import type { Amount } from "../pricing/cost.ts";
import { oneLine } from "../validation.ts";
import type { Ledger } from "./ledger.ts";

export interface Filter {
  profile?: string | undefined;
  since?: Date | undefined;
}

/** Adds up the runs per profile. */
export function history(
  { records, skipped }: Ledger,
  ledger: string,
  { profile, since }: Filter = {},
): History {
  const groups = new Map<string, RunSummary[]>();
  // a run that was recorded again, such as after a crash, counts once
  const runs = new Map<string, RunSummary>();
  // who found it interrupted knows less than who saw it end
  for (const record of records)
    if (record.status !== "interrupted" || !runs.has(record.run_id))
      runs.set(record.run_id, record);
  for (const record of runs.values()) {
    const name = record.context["estafeta.profile"];
    if (profile !== undefined && name !== profile) continue;
    if (since && Date.parse(record.started_at) < since.getTime()) continue;
    const group = groups.get(name);
    if (group) group.push(record);
    else groups.set(name, [record]);
  }
  return {
    version: 1,
    ledger,
    ...(since && { since: since.toISOString() }),
    profiles: [...groups]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, runs]) => addRuns(name, runs)),
    skipped,
  };
}

function addRuns(profile: string, runs: RunSummary[]): ProfileHistory {
  const statuses: Record<string, number> = {};
  for (const { status } of runs) statuses[status] = (statuses[status] ?? 0) + 1;
  // without usage no turn ran, so there is nothing that could be unknown
  const used = runs.filter(({ usage }) => usage);
  const tokens = (metric: keyof NonNullable<RunSummary["usage"]>) =>
    addTokens(used.map(({ usage }) => usage?.[metric]));
  const seconds = (key: "wall" | "session" | "model" | "tool") =>
    addSeconds(runs.map((run) => run.seconds[key] ?? (run.usage ? null : 0)));
  const money = (key: "metered" | "metered_equivalent") =>
    addMoney(
      used.map(({ cost }) => ({
        amount: cost?.[key],
        currency: cost?.currency,
      })),
    );
  return {
    profile,
    runs: runs.length,
    statuses,
    last_started_at: runs
      .map(({ started_at }) => started_at)
      .reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)),
    tokens: {
      input: tokens("input"),
      output: tokens("output"),
      cache_read: tokens("cache_read"),
      cache_write: tokens("cache_write"),
      reasoning: tokens("reasoning"),
    },
    seconds: {
      wall: seconds("wall"),
      session: seconds("session"),
      model: seconds("model"),
      tool: seconds("tool"),
    },
    cost: {
      metered: money("metered"),
      metered_equivalent: money("metered_equivalent"),
    },
  };
}

const sources = ["reported", "backend", "estimated", "mixed"] as const;

function addTokens(counts: (TokenCount | undefined)[]): TokenTotal {
  const total: TokenTotal = { unknown_runs: 0 };
  for (const count of counts) {
    if (count?.value === undefined) {
      total.unknown_runs++;
      continue;
    }
    const [first, ...others] = count.sources;
    const source =
      !first || first === "unknown" || others.length ? "mixed" : first;
    total[source] = add(total[source], count.value, count.lower_bound);
  }
  return total;
}

function addSeconds(times: (number | null)[]): SecondTotal {
  const known = times.filter((time) => time !== null);
  return {
    value: withoutNoise(known.reduce((sum, time) => sum + time, 0)),
    unknown_runs: times.length - known.length,
  };
}

function addMoney(
  costs: { amount: Amount | null | undefined; currency: string | undefined }[],
): MoneyTotal {
  const total: MoneyTotal = { amounts: {}, unknown_runs: 0 };
  for (const { amount, currency } of costs) {
    if (amount?.value === 0 && !amount.lower_bound) continue;
    if (amount && currency)
      total.amounts[currency] = add(
        total.amounts[currency],
        amount.value,
        amount.lower_bound,
      );
    else total.unknown_runs++;
  }
  return total;
}

const add = (sum: Sum | undefined, value: number, lower?: boolean): Sum => ({
  value: withoutNoise((sum?.value ?? 0) + value),
  ...((lower || sum?.lower_bound) && { lower_bound: true }),
});

/** Hides the noise of adding fractions. */
const withoutNoise = (value: number) => Number(value.toFixed(12));

/** The time of --since: a date in UTC, or a time with its zone. */
export function parseSince(text: string): Date {
  const [, day] =
    /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/.exec(
      text,
    ) ?? [];
  const midnight = new Date(day ?? Number.NaN);
  const time = new Date(text);
  // a day that does not exist, such as 30 February, would become another one
  if (
    Number.isNaN(midnight.getTime()) ||
    Number.isNaN(time.getTime()) ||
    midnight.toISOString().slice(0, 10) !== day
  )
    throw new Error(
      `--since needs a date or a time with its zone, such as 2026-12-24 or 2026-12-24T10:00Z: ${text}`,
    );
  return time;
}

/** The totals as a table for people. The JSON has all of them. */
export function formatHistory({ ledger, profiles }: History): string {
  if (!profiles.length) return `No runs in ${oneLine(ledger)}\n`;
  return formatTable([
    [
      "PROFILE",
      "RUNS",
      "SUCCEEDED",
      "INPUT",
      "CACHE READ",
      "OUTPUT",
      "SECONDS",
      "COST",
      "EQUIVALENT",
    ],
    ...profiles.map(({ profile, runs, statuses, tokens, seconds, cost }) => [
      profile,
      `${runs}`,
      `${statuses.succeeded ?? 0}`,
      showTokens(tokens.input),
      showTokens(tokens.cache_read),
      showTokens(tokens.output),
      show([seconds.wall.value.toFixed(1)], seconds.wall),
      showMoney(cost.metered),
      showMoney(cost.metered_equivalent),
    ]),
  ]);
}

function showTokens(total: TokenTotal): string {
  return show(
    sources.flatMap((source) => {
      const sum = total[source];
      return sum ? `${bound(sum)}${sum.value} ${source}` : [];
    }),
    total,
  );
}

function showMoney(total: MoneyTotal): string {
  return show(
    Object.entries(total.amounts).map(
      ([currency, sum]) => `${bound(sum)}${currency} ${money(sum.value)}`,
    ),
    total,
  );
}

/** Four decimals, or two digits of a smaller amount. */
const money = (value: number) =>
  Number(value < 0.001 ? value.toPrecision(2) : value.toFixed(4));

const bound = ({ lower_bound }: Sum) => (lower_bound ? ">=" : "");

/** What is known, and in how many runs it is not. */
function show(
  parts: string[],
  { unknown_runs: unknown }: { unknown_runs: number },
): string {
  const missing = unknown
    ? [`${unknown} ${unknown === 1 ? "run" : "runs"} unknown`]
    : [];
  return [...parts, ...missing].join(", ") || "0";
}
