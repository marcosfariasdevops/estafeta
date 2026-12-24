import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, validateConfig } from "../../src/config/config.ts";
import { loginBilling } from "../../src/config/harnesses.ts";
import { resolveProfile } from "../../src/config/resolve.ts";
import type { Billing, Harness } from "../../src/generated/schemas.ts";

const example = loadConfig(
  fileURLToPath(new URL("../../examples/profiles.toml", import.meta.url)),
);
const flat = (): Billing => "flat";

test("DeepSeek Harness resolves on Go and on the DeepSeek API", () => {
  const daily = resolveProfile(example, "daily", "locate", flat);
  assert.deepEqual(daily.backend, {
    name: "go",
    provider: "opencode",
    billing: "flat",
    overflow: "refuse",
    needsAuthorization: false,
    plan: "go",
    pricing: "opencode-go",
    endpoint: {
      protocol: "openai-chat",
      url: "https://opencode.ai/inference/go/openai/v1",
      keyEnv: "OPENCODE_API_KEY",
      headers: { "x-opencode-session": "{run_id}" },
    },
  });
  // a metered fallback is reported, not refused
  assert.deepEqual(
    daily.fallbacks.map(({ profile, backend }) => [profile, backend.billing]),
    [["daily-api", "metered"]],
  );
  assert.equal(daily.fallbacks[0]?.backend.needsAuthorization, true);
  assert.equal(
    daily.fallbacks[0]?.backend.endpoint?.url,
    "https://api.deepseek.com",
  );
});

test("a tier resolves to its profile, and an unknown name lists the known ones", () => {
  const { profile } = resolveProfile(example, "fast-reader", "locate", flat);
  assert.equal(profile, "daily");
  for (const name of ["nobody", "constructor"])
    assert.throws(
      () => resolveProfile(example, name, "locate", flat),
      /does not exist; known profiles and tiers: daily,/,
    );
});

test("a harness's own login has a provider, a billing and an overflow", () => {
  const config = validateConfig({
    version: 1,
    backends: { claude: { overflow: "refuse", plan: "max" } },
    profiles: {
      codex: { harness: "codex", model: "m" },
      claude: { harness: "claude", model: "m" },
    },
  });
  const backend = (name: string, billing: Billing) =>
    resolveProfile(config, name, "locate", () => billing).backend;
  assert.deepEqual(backend("codex", "flat"), {
    name: "codex",
    provider: "openai",
    billing: "flat",
    overflow: "unknown",
    needsAuthorization: true,
  });
  assert.deepEqual(backend("claude", "flat"), {
    name: "claude",
    provider: "anthropic",
    billing: "flat",
    overflow: "refuse",
    needsAuthorization: false,
    plan: "max",
  });
  // "refuse" is about a plan: it does not make an API key safe
  assert.equal(backend("claude", "metered").needsAuthorization, true);
  assert.equal(backend("claude", "metered").overflow, undefined);
});

test("OpenCode names its provider only for its own models", () => {
  for (const [model, provider] of [
    ["opencode-go/deepseek-v4", "opencode"],
    ["opencode/x", "opencode"],
    ["anthropic/x", "unknown"],
  ] as const) {
    const profiles = { a: { harness: "opencode", model } };
    const config = validateConfig({ version: 1, profiles });
    const { backend } = resolveProfile(config, "a", "locate", () => "metered");
    assert.equal(backend.provider, provider, model);
  }
});

test("fallbacks are followed in order, each profile once", () => {
  const to = (...fallbacks: string[]) => ({
    harness: "codex",
    model: "m",
    fallbacks,
  });
  const config = validateConfig({
    version: 1,
    profiles: {
      a: to("b", "c"),
      b: to("d"),
      c: to("d", "e"),
      d: to(),
      e: to(),
    },
  });
  assert.deepEqual(
    resolveProfile(config, "a", "implement", flat).fallbacks.map(
      ({ profile }) => profile,
    ),
    ["b", "d", "c", "e"],
  );
});

test("skill rules match by model, backend, harness and kind", () => {
  const deepseek = {
    harness: "deepseek-harness",
    model: "deepseek-v4.1-flash",
  };
  const config = validateConfig({
    version: 1,
    backends: example.backends,
    profiles: {
      go: { ...deepseek, backend: "go" },
      api: { ...deepseek, backend: "deepseek" },
      prefixed: {
        harness: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
      },
      claude: { harness: "claude", model: "haiku" },
      without: {
        ...deepseek,
        backend: "go",
        skills: { available: ["ponytail", "extra"], exclude: ["ponytail"] },
      },
      listed: {
        ...deepseek,
        backend: "go",
        skills: { available: ["ponytail", "extra"], active: ["own"] },
      },
    },
    skill_rules: [
      { model: "deepseek-*", kinds: ["implement"], active: ["ponytail"] },
      { backend: "g?", harness: "deepseek*", available: ["cheap"] },
      { backend: "go", kinds: ["review"], active: ["checklist"] },
      { model: "deepseek-v4", active: ["never"] },
      { model: "deepseek.v4*", active: ["never"] },
    ],
  });
  const skills = (name: string, kind: "locate" | "implement" | "review") =>
    resolveProfile(config, name, kind, flat).skills;
  const ponytail = { available: [], active: ["ponytail"] };
  const none = { available: [], active: [] };
  assert.deepEqual(skills("api", "implement"), ponytail);
  assert.deepEqual(skills("prefixed", "implement"), ponytail);
  assert.deepEqual(skills("go", "implement"), {
    available: ["cheap"],
    active: ["ponytail"],
  });
  assert.deepEqual(skills("api", "locate"), none);
  assert.deepEqual(skills("api", "review"), none);
  assert.deepEqual(skills("claude", "implement"), none);
  // only a rule that names the review reaches it
  assert.deepEqual(skills("listed", "review"), {
    available: [],
    active: ["checklist"],
  });
  assert.deepEqual(skills("without", "implement"), {
    available: ["extra", "cheap"],
    active: [],
  });
  assert.deepEqual(skills("listed", "implement"), {
    available: ["extra", "cheap"],
    active: ["own", "ponytail"],
  });
});

test("a glob with many wildcards is matched quickly", () => {
  const config = validateConfig({
    version: 1,
    profiles: { a: { harness: "codex", model: "a".repeat(200) } },
    skill_rules: [
      { model: `${"*a".repeat(60)}b`, active: ["never"] },
      { model: `${"*a".repeat(60)}*`, active: ["always"] },
    ],
  });
  const start = performance.now();
  const { skills } = resolveProfile(config, "a", "locate", flat);
  assert.deepEqual(skills.active, ["always"]);
  assert.ok(performance.now() - start < 1000);
});

test("changing a session does not change the next one", () => {
  const config = validateConfig({
    version: 1,
    backends: example.backends,
    mcp: { docs: { command: "docs-server", args: ["a"] } },
    profiles: {
      a: {
        harness: "deepseek-harness",
        model: "m",
        backend: "go",
        mcp: ["docs"],
      },
    },
  });
  const first = resolveProfile(config, "a", "locate", flat);
  first.mcp.docs?.args?.push("b");
  if (first.backend.endpoint) first.backend.endpoint.headers.x = "y";
  const second = resolveProfile(config, "a", "locate", flat);
  assert.deepEqual(second.mcp.docs?.args, ["a"]);
  assert.equal(second.backend.endpoint?.headers.x, undefined);
});

test("the sandbox policy and the MCP servers come with their values", () => {
  const config = validateConfig({
    version: 1,
    mcp: { docs: { command: "docs-server" } },
    sandbox: {
      default: { tasks: 64 },
      big: { memory_mb: 16384, tools: ["~/.cargo/bin/", "/opt/node"] },
    },
    profiles: {
      a: { harness: "codex", model: "m", mcp: ["docs"] },
      b: { harness: "codex", model: "m", sandbox: "big" },
    },
  });
  const a = resolveProfile(config, "a", "locate", flat);
  assert.deepEqual(a.mcp, { docs: { command: "docs-server" } });
  assert.equal(a.sandbox.tasks, 64);
  assert.equal(a.sandbox.memory_mb, 8192);
  assert.deepEqual(a.sandbox.allow_hosts, []);
  const b = resolveProfile(config, "b", "locate", flat);
  assert.equal(b.sandbox.memory_mb, 16384);
  assert.equal(b.sandbox.tasks, 1024);
  assert.deepEqual(a.sandbox.tools, []);
  assert.deepEqual(b.sandbox.tools, [
    join(homedir(), ".cargo/bin"),
    "/opt/node",
  ]);
});

test("the billing of a login follows its kind, and an unknown kind is metered", () => {
  const home = mkdtempSync(join(tmpdir(), "estafeta-"));
  const put = (file: string, content: unknown) => {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(
      join(home, file),
      typeof content === "string" ? content : JSON.stringify(content),
    );
  };
  const billing = (harness: Harness, model = "m") =>
    loginBilling(harness, model, home);
  const agy = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
  try {
    for (const harness of ["codex", "claude", "antigravity"] as const)
      assert.equal(billing(harness), "metered", "no login file");

    put(".codex/auth.json", { auth_mode: "chatgpt", OPENAI_API_KEY: null });
    assert.equal(billing("codex"), "flat");
    for (const login of [
      { auth_mode: "apikey", OPENAI_API_KEY: "k" },
      { auth_mode: "chatgpt", OPENAI_API_KEY: "k" },
      { auth_mode: "new" },
      "not json",
      "null",
    ]) {
      put(".codex/auth.json", login);
      assert.equal(billing("codex"), "metered", JSON.stringify(login));
    }

    const claude = ".claude/.credentials.json";
    put(claude, { claudeAiOauth: { subscriptionType: "max" } });
    assert.equal(billing("claude"), "flat");
    for (const subscriptionType of [null, "enterprise", "new"]) {
      put(claude, { claudeAiOauth: { subscriptionType } });
      assert.equal(billing("claude"), "metered");
    }

    put(agy, { auth_method: "consumer" });
    assert.equal(billing("antigravity"), "flat");
    put(agy, { auth_method: "other" });
    assert.equal(billing("antigravity"), "metered");

    assert.equal(billing("opencode", "opencode-go/x"), "flat");
    assert.equal(billing("opencode", "opencode/x"), "metered");
    assert.equal(billing("deepseek-harness"), "metered");
  } finally {
    rmSync(home, { recursive: true });
  }
});
