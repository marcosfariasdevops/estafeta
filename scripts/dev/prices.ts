// Rewrites pricing/prices.toml from pricing/sources.toml. Run it with: sh scripts/dev/prices.sh
import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "smol-toml";
import type {
  ModelPrice,
  PriceAbove,
  PriceList,
  Prices,
} from "../../src/generated/schemas.ts";
import { validatePrices, versionOf } from "../../src/pricing/table.ts";

interface Source {
  parser: string;
  url: string;
  plans?: string;
}
type Json = Record<string, unknown>;
type Parsed = Pick<PriceList, "models" | "plans" | "windows">;

/** Each parser throws on a price or a condition that it does not know, so that none is guessed. */
const parsers: Record<
  string,
  (name: string, text: string, plans: string) => Parsed
> = {
  "models.dev": (name, text) => ({ models: modelsDev(name, text) }),
  "opencode-go": (_, text, plans) => ({
    models: openCodeGo(text),
    ...openCodePlans(plans),
  }),
  deepseek: (_, text) => ({ models: deepSeek(text) }),
};

/** Builds the table. `fetchText` returns the body of a URL or throws. */
export async function buildPrices(
  sources: Record<string, Source>,
  fetchText: (url: string) => Promise<string>,
  today: string,
): Promise<string> {
  const pages = new Map<string, Promise<string>>();
  const page = (url: string) => {
    const known = pages.get(url) ?? fetchText(url);
    pages.set(url, known);
    return known;
  };
  const backends: Prices["backends"] = {};
  for (const name of Object.keys(sources).sort()) {
    const { parser, url, plans } = sources[name] as Source;
    const read = parsers[parser];
    if (!read) throw new Error(`${name}: no parser ${parser}`);
    const text = await page(url);
    const plansText = plans ? await page(plans) : "";
    try {
      const { models, ...rest } = read(name, text, plansText);
      backends[name] = {
        source: url,
        checked_at: today,
        currency: "USD",
        ...rest,
        models: Object.fromEntries(
          Object.entries(models).sort(([a], [b]) => (a < b ? -1 : 1)),
        ),
      };
    } catch (error) {
      throw new Error(`${name}: ${(error as Error).message}`, { cause: error });
    }
  }
  const prices = validatePrices({ version: versionOf(backends), backends });
  return `# Written by scripts/dev/prices.sh. Do not edit.
# Prices are per million tokens, and hours are in UTC.

${stringify(prices)}`;
}

function modelsDev(name: string, text: string): Record<string, ModelPrice> {
  const provider = object(object(JSON.parse(text))[name]);
  if (provider.currency !== undefined) throw new Error("has its own currency");
  const models = object(provider.models);
  const found: Record<string, ModelPrice> = {};
  for (const [id, model] of Object.entries(models)) {
    const { cost, modalities, currency } = object(model);
    if (!cost || !array(object(modalities).output).includes("text")) continue;
    try {
      if (currency !== undefined) throw new Error("has its own currency");
      found[id] = devModel(object(cost));
    } catch (error) {
      throw new Error(`${id}: ${(error as Error).message}`, { cause: error });
    }
  }
  return found;
}

function devModel({ tiers, context_over_200k, ...cost }: Json): ModelPrice {
  // an older form of the tiers
  if (context_over_200k !== undefined && tiers === undefined)
    throw new Error("a price for large requests without its tier");
  const above = array(tiers ?? []).map((item): PriceAbove => {
    const { tier, ...prices } = object(item);
    const { type, size } = only(tier, "type", "size");
    if (type !== "context") throw new Error(`tier by ${type}`);
    return { context: number(size), ...rates(prices) };
  });
  return { ...rates(cost), ...sortedAbove(above) };
}

function rates(cost: Json) {
  const { input, output, cache_read, cache_write, reasoning } = only(
    cost,
    "input",
    "output",
    "cache_read",
    "cache_write",
    "reasoning",
    // sessions send no audio
    "input_audio",
    "output_audio",
  );
  // the output of a run includes its reasoning
  if (reasoning !== undefined && reasoning !== output)
    throw new Error("reasoning has its own price");
  return {
    input: number(input),
    output: number(output),
    ...(cache_read !== undefined && { cache_read: number(cache_read) }),
    ...(cache_write !== undefined && { cache_write: number(cache_write) }),
  };
}

function openCodeGo(text: string): Record<string, ModelPrice> {
  const found: Record<string, ModelPrice> = {};
  for (const item of array(only(JSON.parse(text), "object", "data").data)) {
    const { id, type, cost, go, currency } = object(item);
    if (typeof id !== "string") throw new Error("a model without an id");
    if (type !== "chat") continue;
    try {
      if (currency !== undefined) throw new Error("has its own currency");
      found[id] = goModel(object(cost), object(go));
    } catch (error) {
      throw new Error(`${id}: ${(error as Error).message}`, { cause: error });
    }
  }
  return found;
}

function goModel(cost: Json, go: Json): ModelPrice {
  const { text, multipliers = [] } = only(
    cost,
    "text",
    "multipliers",
    "audio", // sessions send none
  );
  const { input, output } = only(text, "input", "output");
  const { overrides: inputOverrides, ...inputPrice } = object(input);
  const { overrides: outputOverrides, ...outputPrice } = object(output);
  const base = {
    ...goInput(inputPrice),
    output: number(only(outputPrice, "price").price),
  };
  const byContext = (overrides: unknown = []) =>
    new Map(
      array(overrides).map((item) => {
        const { when, ...prices } = object(item);
        const { gt } = only(only(when, "context").context, "gt");
        return [number(gt), prices];
      }),
    );
  const inputs = byContext(inputOverrides);
  const outputs = byContext(outputOverrides);
  const above = [...new Set([...inputs.keys(), ...outputs.keys()])].map(
    (context): PriceAbove => ({
      context,
      ...base,
      ...(inputs.has(context) && goInput(object(inputs.get(context)))),
      ...(outputs.has(context) && {
        output: number(only(outputs.get(context), "price").price),
      }),
    }),
  );
  const { monthly_usage: limits } = only(
    go,
    "monthly_usage",
    // these say nothing about the price
    "training",
    "zdr",
    "limited_regions",
    "featured",
  );
  if (!limits && (base.input > 0 || base.output > 0))
    throw new Error("a price without monthly_usage");
  const [multiplier, ...more] = array(multipliers);
  if (more.length) throw new Error("more than one multiplier");
  return {
    ...base,
    ...sortedAbove(above),
    ...(multiplier !== undefined && { peak: goPeak(object(multiplier)) }),
    ...(limits
      ? {
          monthly_limit: Object.fromEntries(
            Object.entries(object(limits)).map(([plan, limit]) => [
              plan,
              number(limit),
            ]),
          ),
        }
      : {}),
  };
}

function goInput(input: Json) {
  const { price, cache } = only(input, "price", "cache");
  const { read, write } = only(cache ?? {}, "read", "write");
  // one price per lifetime of the cache; costOf treats the lowest as a lower bound
  const writes =
    typeof write === "object" && write !== null
      ? Object.values(write).map(number)
      : write === undefined
        ? []
        : [number(write)];
  return {
    input: number(price),
    ...(read !== undefined && { cache_read: number(read) }),
    ...(writes.length > 0 && { cache_write: Math.min(...writes) }),
  };
}

function goPeak(multiplier: Json): NonNullable<ModelPrice["peak"]> {
  const { when, factor } = only(multiplier, "when", "factor");
  const { utc_days, any } = only(when, "utc_days", "any");
  return {
    days: array(only(utc_days, "in").in) as NonNullable<
      ModelPrice["peak"]
    >["days"],
    hours: array(any).map((range) => {
      const [from, to, ...more] = array(only(range, "all").all).map(
        (part) => only(part, "utc_hours").utc_hours,
      );
      if (more.length) throw new Error("more than two limits for the hours");
      const { gte } = only(from, "gte");
      const { lt } = only(to, "lt");
      return { from: String(gte), to: String(lt) };
    }),
    factor: number(factor),
  };
}

/** The price of each plan and the size of its quota windows, from the documentation. */
function openCodePlans(html: string): Pick<PriceList, "plans" | "windows"> {
  const text = plain(html);
  match(text, /(Token prices are per 1M tokens)/);
  const plan = (name: string) =>
    number(
      match(text, new RegExp(`\\| ${name} \\| \\$([\\d.]+)/(?:member/)?month`)),
    );
  return {
    plans: {
      go: plan("Go"),
      "go-plus": plan("Go Plus"),
      "go-teams": plan("Go Teams"),
    },
    windows: {
      five_hours:
        number(
          match(text, /5-hour limit is ([\d.]+)% of your monthly allowance\./),
        ) / 100,
      week:
        number(
          match(text, /weekly limit is ([\d.]+)% of your monthly allowance\./),
        ) / 100,
      month: 1,
    },
  };
}

function deepSeek(html: string): Record<string, ModelPrice> {
  const text = plain(html);
  match(text, /(Model prices are listed per 1M tokens)/);
  if (/prices are listed per (?!1M tokens)/.test(html))
    throw new Error("prices are not only per 1M tokens");
  const names = match(text, /\| MODEL \|((?: [\w.-]+(?: ?\(\d\))? \|)+)/)
    .split("|")
    .map((name) => name.replace(/\(\d\)/, "").trim())
    .filter(Boolean);
  const row = (label: string, peak: "OFF-PEAK" | "PEAK") => {
    // both rows belong to the label, with nothing in between
    const prices = String.raw`((?: \$[\d.]+ \|)+)`;
    const pattern = new RegExp(
      `${label.replace(/[()]/g, "\\$&")} \\| OFF-PEAK \\|${prices} PEAK \\|${prices}`,
    );
    const [, off, on] = pattern.exec(text) ?? [];
    const values = ((peak === "PEAK" ? on : off) ?? "")
      .split("|")
      .map((value) => value.trim().slice(1))
      .filter(Boolean)
      .map(number);
    if (values.length !== names.length) throw new Error(`cannot read ${label}`);
    return values;
  };
  const labels = {
    input: "1M INPUT TOKENS (CACHE MISS)",
    output: "1M OUTPUT TOKENS",
    cache_read: "1M INPUT TOKENS (CACHE HIT)",
  };
  const hours = match(
    text,
    /Off-peak rates are half of the peak rates\. Peak hours are ([\d: and-]+) UTC, Monday through Friday, excluding Chinese public holidays\. All other hours are off-peak/,
  );
  const peak: NonNullable<ModelPrice["peak"]> = {
    days: ["mon", "tue", "wed", "thu", "fri"],
    hours: hours.split(" and ").map((range) => {
      const [from = "", to = ""] = range.split(" - ");
      return { from, to };
    }),
    factor: 2,
  };
  const found: Record<string, ModelPrice> = {};
  for (const [i, name] of names.entries()) {
    const price = {} as ModelPrice;
    for (const [key, label] of Object.entries(labels) as [
      keyof typeof labels,
      string,
    ][]) {
      price[key] = row(label, "OFF-PEAK")[i] as number;
      if (row(label, "PEAK")[i] !== Number((price[key] * 2).toFixed(6)))
        throw new Error(`${name}: the peak price is not the double`);
    }
    found[name] = { ...price, peak };
  }
  return found;
}

/** The text of a page, with "|" between the cells of a table. */
function plain(html: string): string {
  return html
    .replace(/<(script|style)\b.*?<\/\1>/gs, "")
    .replace(/<\/?(td|th|tr)\b[^>]*>/g, " | ")
    .replace(/<\/?(br|p|li|div)\b[^>]*>/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .replace(/\|( \|)+/g, "|");
}

function sortedAbove(above: PriceAbove[]) {
  if (!above.length) return {};
  return { above: above.toSorted((a, b) => a.context - b.context) };
}

function match(text: string, pattern: RegExp): string {
  const found = pattern.exec(text)?.[1];
  if (found === undefined) throw new Error(`nothing matches ${pattern}`);
  return found;
}

function object(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value as Json;
}

/** An object that has no other keys. */
function only(value: unknown, ...keys: string[]): Json {
  const found = object(value);
  for (const key of Object.keys(found))
    if (!keys.includes(key)) throw new Error(`unknown key ${key}`);
  return found;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value))
    throw new Error(`expected a list, got ${JSON.stringify(value)}`);
  return value;
}

function number(value: unknown): number {
  const found = typeof value === "string" && value ? Number(value) : value;
  if (typeof found !== "number" || !Number.isFinite(found) || found < 0)
    throw new Error(`expected a price, got ${JSON.stringify(value)}`);
  return found;
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

if (import.meta.main) {
  const directory = new URL("../../pricing/", import.meta.url);
  const sources = parse(
    readFileSync(new URL("sources.toml", directory), "utf8"),
  ) as unknown as Record<string, Source>;
  const today = new Date().toISOString().slice(0, 10);
  const text = await buildPrices(sources, fetchText, today);
  writeFileSync(new URL("prices.toml", directory), text);
}
