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

test("each login has the prices of its provider", () => {
  const prices = loadPrices();
  const backend = {
    name: "login",
    provider: "x",
    billing: "flat" as const,
    needsAuthorization: true,
  };
  for (const [harness, provider] of [
    ["codex", "openai"],
    ["claude", "anthropic"],
    ["antigravity", "google"],
  ] as const) {
    const models = prices.backends[provider]?.models ?? {};
    const [model = ""] = Object.keys(models);
    const { price } = pricingOf(prices, { harness, model, backend });
    assert.equal(price?.model, models[model]);
  }
});

test("a price or a condition that the parser does not know is refused", async () => {
  type Json = ReturnType<typeof JSON.parse>;
  const changed = (name: string, change: (page: Json) => void) => {
    const page = JSON.parse(fixture(name));
    change(page);
    return JSON.stringify(page);
  };
  const go = (change: (flash: Json, luna: Json) => void) => ({
    "https://go.test/models": changed("opencode-go.json", ({ data }) => {
      const find = (id: string) => data.find((model: Json) => model.id === id);
      change(find("deepseek-v4.1-flash"), find("gpt-5.6-luna"));
    }),
  });
  const dev = (change: (cost: Json) => void) => ({
    "https://models.test/": changed("models-dev.json", ({ openai }) =>
      change(openai.models["gpt-5.6-luna"].cost),
    ),
  });
  const page = (name: string, from: string, to: string) => {
    const text = fixture(name);
    assert.ok(text.includes(from), from);
    return text.replace(from, to);
  };
  const deepseek = (from: string, to: string) => ({
    "https://deepseek.test/": page("deepseek-html.txt", from, to),
  });
  const docs = (from: string, to: string) => ({
    "https://go.test/docs": page("opencode-go-html.txt", from, to),
  });
  const hours = (gte: string, lt: string) => [
    { all: [{ utc_hours: { gte } }, { utc_hours: { lt } }] },
  ];
  const cases: [Record<string, string>, RegExp][] = [
    [go((flash) => (flash.currency = "CNY")), /its own currency/],
    [go(({ go: plans }) => (plans.discount = 1)), /unknown key discount/],
    [go(({ cost }) => (cost.request = 1)), /unknown key request/],
    [go(({ cost }) => (cost.text.discount = 1)), /unknown key discount/],
    [go(({ cost }) => (cost.text.input.unit = "1K")), /unknown key unit/],
    [go(({ cost }) => (cost.text.input.cache.keep = 1)), /unknown key keep/],
    [go(({ cost }) => (cost.text.output.reasoning = 1)), /key reasoning/],
    [
      go(({ go: plans }) => delete plans.monthly_usage),
      /without monthly_usage/,
    ],
    [go(({ cost }) => cost.multipliers.push({})), /more than one multiplier/],
    [go(({ cost }) => (cost.multipliers[0].only = 1)), /unknown key only/],
    [go(({ cost }) => (cost.multipliers[0].when.region = 1)), /key region/],
    [
      go(({ cost }) => (cost.multipliers[0].when.utc_days.except = [])),
      /unknown key except/,
    ],
    [
      go(({ cost }) => cost.multipliers[0].when.any[0].all.push({})),
      /unknown|more than two limits/,
    ],
    [
      go(
        ({ cost }) => (cost.multipliers[0].when.any = hours("22:00", "02:00")),
      ),
      /22:00 to 02:00 must be a range within one day/,
    ],
    [
      go((_, { cost }) => (cost.text.input.overrides[0].when.tier = 1)),
      /unknown key tier/,
    ],
    [
      go((_, { cost }) => (cost.text.output.overrides[0].unit = 1)),
      /unknown key unit/,
    ],
    [dev((cost) => (cost.currency = "CNY")), /unknown key currency/],
    [
      {
        "https://models.test/": changed("models-dev.json", ({ openai }) => {
          openai.models["gpt-5.6-luna"].currency = "CNY";
        }),
      },
      /gpt-5.6-luna: has its own currency/,
    ],
    [
      {
        "https://models.test/": changed("models-dev.json", ({ openai }) => {
          openai.currency = "CNY";
        }),
      },
      /^Error: openai: has its own currency/,
    ],
    [
      {
        "https://go.test/models": changed("opencode-go.json", (list) => {
          list.currency = "CNY";
        }),
      },
      /unknown key currency/,
    ],
    [dev((cost) => (cost.reasoning = 9)), /reasoning has its own price/],
    [dev((cost) => (cost.multipliers = [])), /unknown key multipliers/],
    [dev((cost) => (cost.tiers[0].tier.type = "output")), /tier by output/],
    [dev((cost) => (cost.tiers[0].tier.min = 1)), /unknown key min/],
    [dev((cost) => delete cost.tiers), /without its tier/],
    [
      deepseek("through Friday", "through Friday and Sunday"),
      /nothing matches/,
    ],
    [deepseek("excluding Chinese", "including Chinese"), /nothing matches/],
    [deepseek("per 1M tokens", "per 1K tokens"), /nothing matches/],
    [deepseek("OFF-PEAK", "ALL DAY"), /cannot read/],
    [docs("per 1M tokens", "per 1K tokens"), /nothing matches/],
    [docs("monthly allowance.", "monthly allowance on Go."), /nothing matches/],
  ];
  for (const [i, [changes, message]] of cases.entries())
    await assert.rejects(build(changes), message, `case ${i}`);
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
    version: prices.version,
    account: '["go","go"]',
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
  assert.deepEqual(unknown, {
    billing: "flat",
    version: prices.version,
    account: '["go",null]',
    mayOverflow: true,
  });
  // a service without `pricing` does not get the prices of the harness
  const service = pricingOf(prices, {
    harness: "codex",
    model: "gpt-5.6-luna",
    backend: { ...bare, billing: "metered" },
  });
  assert.equal(service.price, undefined);
  const { endpoint, ...login } = bare;
  const own = pricingOf(prices, {
    harness: "opencode",
    model: `opencode-go/${model}`,
    backend: login,
  });
  assert.equal(own.price?.model.input, 0.15);
  assert.equal(own.limits, undefined);
});
