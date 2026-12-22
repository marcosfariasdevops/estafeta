import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "smol-toml";
import { staleSources, unpricedProfiles } from "../../scripts/check/prices.ts";
import { buildPrices } from "../../scripts/dev/prices.ts";
import { validateConfig } from "../../src/config/config.ts";
import type { Prices } from "../../src/generated/schemas.ts";
import {
  loadPrices,
  pricingOf,
  validatePrices,
} from "../../src/pricing/table.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const pages: Record<string, string> = {
  "https://go.test/models": fixture("opencode-go.json"),
  "https://go.test/docs": fixture("opencode-go-html.txt"),
  "https://deepseek.test/": fixture("deepseek-html.txt"),
  "https://models.test/": fixture("models-dev.json"),
};
const sources = {
  "opencode-go": {
    parser: "opencode-go",
    url: "https://go.test/models",
    plans: "https://go.test/docs",
  },
  deepseek: { parser: "deepseek", url: "https://deepseek.test/" },
  openai: { parser: "models.dev", url: "https://models.test/" },
};
const build = (changed: Record<string, string> = {}, today = "2026-12-22") =>
  buildPrices(
    sources,
    async (url) => {
      const text = { ...pages, ...changed }[url];
      if (text === undefined) throw new Error(`no page ${url}`);
      return text;
    },
    today,
  );
const table = async () =>
  // a plain copy: the parser returns objects without a prototype
  structuredClone(validatePrices(parse(await build())));
const peak = {
  days: ["mon", "tue", "wed", "thu", "fri"],
  hours: [
    { from: "01:00", to: "04:00" },
    { from: "06:00", to: "10:00" },
  ],
  factor: 2,
};

test("each source gives its prices, limits and peak hours", async () => {
  const { backends } = await table();
  const { plans, windows, models, currency } = backends["opencode-go"] ?? {};
  assert.equal(currency, "USD");
  assert.deepEqual(plans, { go: 10, "go-plus": 40, "go-teams": 20 });
  assert.deepEqual(windows, { five_hours: 0.2, week: 0.5, month: 1 });
  assert.deepEqual(models, {
    "deepseek-v4.1-flash": {
      input: 0.15,
      output: 0.6,
      cache_read: 0.003,
      peak,
      monthly_limit: { go: 100, "go-plus": 200, "go-teams": 105 },
    },
    "gpt-5.6-luna": {
      input: 0.2,
      output: 1.2,
      cache_read: 0.02,
      cache_write: 0.25,
      above: [
        {
          context: 272000,
          input: 0.4,
          output: 1.8,
          cache_read: 0.04,
          cache_write: 0.5,
        },
      ],
      monthly_limit: { go: 15, "go-plus": 60, "go-teams": 20 },
    },
    "kimi-k3": {
      input: 3,
      output: 15,
      cache_read: 0.3,
      cache_write: 3,
      monthly_limit: { go: 15, "go-plus": 60, "go-teams": 20 },
    },
  });
  assert.deepEqual(backends.deepseek?.models, {
    "deepseek-flash": { input: 0.15, output: 0.6, cache_read: 0.003, peak },
    "deepseek-v4-pro": { input: 0.66, output: 1.98, cache_read: 0.022, peak },
  });
  const luna = backends.openai?.models["gpt-5.6-luna"];
  assert.equal(luna?.above?.[0]?.output, 1.8);
});

test("the table changes only when a source does", async () => {
  const first = await build();
  assert.equal(await build(), first);
  const later = await build({}, "2027-01-05");
  assert.equal(
    later.replaceAll("2027-01-05", "2026-12-22"),
    first,
    "a new check changes only the date",
  );
  const dearer = await build({
    "https://models.test/": fixture("models-dev.json").replace(
      '"output": 1.2',
      '"output": 1.3',
    ),
  });
  assert.notEqual(parse(dearer).version, parse(first).version);
});

test("a source that changed its shape is refused", async () => {
  const go = fixture("opencode-go.json");
  const deepseek = fixture("deepseek-html.txt");
  const cases: [Record<string, string>, RegExp][] = [
    [{ "https://models.test/": "<html>" }, /^openai: /],
    [{ "https://models.test/": "{}" }, /^openai: expected an object/],
    [{ "https://go.test/models": '{"data":[]}' }, /models: must NOT have/],
    [
      { "https://go.test/models": go.replace('"utc_days"', '"month_days"') },
      /^opencode-go: deepseek-v4.1-flash: /,
    ],
    [
      { "https://go.test/models": go.replace('"price": 0.15', '"price": -1') },
      /expected a price, got -1/,
    ],
    [{ "https://go.test/docs": "no plans" }, /^opencode-go: nothing matches/],
    [
      { "https://deepseek.test/": deepseek.replace("$1.2<", "$1.3<") },
      /^deepseek: deepseek-flash: the peak price is not the double/,
    ],
    [
      { "https://deepseek.test/": deepseek.replace("are half of", "equal") },
      /^deepseek: nothing matches/,
    ],
  ];
  for (const [changed, message] of cases)
    await assert.rejects(
      build(changed),
      (error: Error) => message.test(error.message),
      String(message),
    );
});

test("the table in the repository is valid, and its version is of its prices", () => {
  const prices = loadPrices();
  const changed = structuredClone(prices);
  const list = changed.backends.openai as Prices["backends"][string];
  list.checked_at = "2020-01-01";
  assert.equal(validatePrices(changed), changed);
  Object.assign(Object.values(list.models)[0] as object, { input: 123 });
  assert.throws(() => validatePrices(changed), /version: does not match/);
});

test("old prices and profiles without a price are found", async () => {
  const prices = await table();
  const at = (date: string) => staleSources(prices, Date.parse(date));
  assert.deepEqual(at("2027-01-21"), []);
  assert.deepEqual(at("2027-01-22T00:00:01Z"), [
    "deepseek",
    "openai",
    "opencode-go",
  ]);
  const config = validateConfig({
    version: 1,
    profiles: {
      known: { harness: "codex", model: "gpt-5.6-luna" },
      typo: { harness: "codex", model: "gpt-5.6-lunar" },
      object: { harness: "codex", model: "constructor" },
    },
  });
  assert.deepEqual(unpricedProfiles(prices, config), ["typo", "object"]);
});

test("a session finds its prices and the limits of its plan", async () => {
  const prices = await table();
  const backend = {
    name: "go",
    provider: "opencode",
    billing: "flat" as const,
    overflow: "refuse" as const,
    needsAuthorization: false,
    plan: "go",
    pricing: "opencode-go",
    endpoint: { url: "https://x.test", headers: {} },
  };
  const model = "deepseek-v4.1-flash";
  const harness = "deepseek-harness";
  assert.deepEqual(pricingOf(prices, { harness, model, backend }), {
    billing: "flat",
    mayOverflow: false,
    price: {
      currency: "USD",
      model: prices.backends["opencode-go"]?.models[model],
    },
    limits: { five_hours: 20, week: 50, month: 100 },
  });
  const { plan, pricing, ...bare } = backend;
  const unknown = pricingOf(prices, {
    harness,
    model,
    backend: { ...bare, overflow: "unknown" },
  });
  assert.deepEqual(unknown, { billing: "flat", mayOverflow: true });
  const { endpoint, ...login } = bare;
  const own = pricingOf(prices, {
    harness: "opencode",
    model: `opencode-go/${model}`,
    backend: login,
  });
  assert.equal(own.price?.model.input, 0.15);
  assert.equal(own.limits, undefined);
});
