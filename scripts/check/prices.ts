// Checks pricing/prices.toml: warns about old prices, and fails when an example
// profile has no price. Run it with: node scripts/check/prices.ts
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/config.ts";
import { resolveProfile } from "../../src/config/resolve.ts";
import type { Config, Prices } from "../../src/generated/schemas.ts";
import { loadPrices, pricingOf } from "../../src/pricing/table.ts";

const day = 24 * 60 * 60 * 1000;

/** The sources that nobody has checked for more than 30 days. */
export function staleSources({ backends }: Prices, now: number): string[] {
  return Object.keys(backends).filter(
    (name) => now - Date.parse(backends[name]?.checked_at ?? "") > 30 * day,
  );
}

/** The profiles whose model has no price. */
export function unpricedProfiles(prices: Prices, config: Config): string[] {
  return Object.keys(config.profiles ?? {}).filter((name) => {
    // the login of this machine does not matter here
    const session = resolveProfile(config, name, "locate", () => "flat");
    return !pricingOf(prices, session).price;
  });
}

if (import.meta.main) {
  const prices = loadPrices();
  for (const name of staleSources(prices, Date.now()))
    console.warn(
      `prices: warning: ${name} was checked more than 30 days ago; run sh scripts/dev/prices.sh`,
    );
  const examples = new URL("../../examples/profiles.toml", import.meta.url);
  const missing = unpricedProfiles(prices, loadConfig(fileURLToPath(examples)));
  for (const name of missing)
    console.error(`prices: no price for the model of example profile ${name}`);
  if (missing.length) process.exitCode = 1;
}
