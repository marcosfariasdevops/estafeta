import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { ResolvedSession } from "../config/resolve.ts";
import type {
  Billing,
  ModelPrice,
  Prices,
  QuotaWindows,
} from "../generated/schemas.ts";
import { check, InputError } from "../validation.ts";

/** What a turn needs to know to compute its cost. */
export interface Pricing {
  billing: Billing;
  /** The version of the table. */
  version: string;
  /** The backend and its plan: limits of two of them cannot be added. */
  account: string;
  /** Whether a flat plan may charge after its limit. */
  mayOverflow: boolean;
  /** Absent when the table has no price for the model. */
  price?: { currency: string; model: ModelPrice };
  /** The limits in money of a flat plan, when the table has them. */
  limits?: QuotaWindows;
}

const file = new URL("../../pricing/prices.toml", import.meta.url);

/** Reads the price table of this version of estafeta. */
export function loadPrices(): Prices {
  return validatePrices(parse(readFileSync(file, "utf8")));
}

/** Checks a price table. Throws an InputError. */
export function validatePrices(value: unknown): Prices {
  const problems = check("prices", value, { trusted: true });
  const prices = value as Prices;
  if (!problems.length)
    for (const [name, { models }] of Object.entries(prices.backends))
      for (const [model, { peak }] of Object.entries(models))
        for (const { from, to } of peak?.hours ?? [])
          if (from >= to)
            problems.push({
              key: `backends.${name}.models.${model}.peak`,
              message: `${from} to ${to} must be a range within one day`,
            });
  if (!problems.length && prices.version !== versionOf(prices.backends))
    problems.push({
      key: "version",
      message: "does not match the prices; run scripts/dev/prices.sh",
    });
  if (problems.length) throw new InputError("prices", problems);
  return prices;
}

/** The version changes with the prices, and not with the date of a check. */
export function versionOf(backends: Prices["backends"]): string {
  const sorted = (value: unknown): unknown =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.entries(value)
          .filter(([key]) => key !== "checked_at")
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, inner]) => [key, sorted(inner)])
      : Array.isArray(value)
        ? value.map(sorted)
        : value;
  return createHash("sha256")
    .update(JSON.stringify(sorted(backends)))
    .digest("hex")
    .slice(0, 12);
}

/** Finds the prices for a session. A price that is missing leaves its cost unknown. */
export function pricingOf(
  prices: Prices,
  {
    harness,
    model,
    backend,
  }: Pick<ResolvedSession, "harness" | "model" | "backend">,
): Pricing {
  const { billing, overflow, plan } = backend;
  const name =
    backend.pricing ??
    (backend.endpoint ? undefined : ownPrices(harness, model));
  const list =
    name !== undefined && Object.hasOwn(prices.backends, name)
      ? prices.backends[name]
      : undefined;
  // OpenCode puts the name of the service in front of the model
  const id = model.replace(/^opencode-go\//, "");
  const price =
    list && Object.hasOwn(list.models, id) ? list.models[id] : undefined;
  const limit =
    billing === "flat" && plan !== undefined
      ? price?.monthly_limit?.[plan]
      : undefined;
  const windows = list?.windows;
  return {
    billing,
    version: prices.version,
    account: JSON.stringify([backend.name, plan]),
    mayOverflow: billing === "flat" && overflow !== "refuse",
    ...(list && price && { price: { currency: list.currency, model: price } }),
    ...(limit !== undefined &&
      windows && {
        limits: {
          five_hours: limit * windows.five_hours,
          week: limit * windows.week,
          month: limit * windows.month,
        },
      }),
  };
}

/** The prices of the models that a harness reaches with its own login. */
function ownPrices(harness: string, model: string): string | undefined {
  if (harness === "opencode")
    return model.startsWith("opencode-go/") ? "opencode-go" : undefined;
  return { codex: "openai", claude: "anthropic", antigravity: "google" }[
    harness
  ];
}
