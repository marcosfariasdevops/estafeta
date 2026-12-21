import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, validateConfig } from "../../src/config/config.ts";
import { InputError } from "../../src/validation.ts";

const profile = { harness: "codex", model: "gpt-5.6-luna" };
const go = {
  provider: "opencode",
  base_url: "https://opencode.ai/inference/go",
  key_env: "OPENCODE_API_KEY",
  billing: "flat",
  protocols: { "openai-chat": "/openai/v1" },
};

function problems(config: object): string[] {
  try {
    validateConfig({ version: 1, ...config }, "profiles.toml");
  } catch (error) {
    assert.ok(error instanceof InputError);
    return error.problems.map(({ key, message }) => `${key}: ${message}`);
  }
  return [];
}
/** Expects exactly one problem, at this key. */
function refused(config: object, key: string, message: RegExp) {
  const found = problems(config);
  assert.equal(found.length, 1, found.join("\n") || "accepted");
  assert.ok(found[0]?.startsWith(`${key}: `), found[0]);
  assert.match(found[0] ?? "", message);
}

test("the example is valid", () => {
  const file = fileURLToPath(
    new URL("../../examples/profiles.toml", import.meta.url),
  );
  assert.ok(loadConfig(file).profiles?.daily);
  assert.deepEqual(problems({}), []);
});

test("the file comes from the user's configuration, and an error names it", () => {
  const dir = mkdtempSync(join(tmpdir(), "estafeta-"));
  const saved = { ...process.env };
  const file = join(dir, "estafeta", "profiles.toml");
  try {
    delete process.env.ESTAFETA_CONFIG;
    process.env.XDG_CONFIG_HOME = dir;
    assert.throws(() => loadConfig(), new RegExp(`${file}: ENOENT`));
    mkdirSync(join(dir, "estafeta"));
    writeFileSync(
      file,
      "version = 1\n[profiles.a]\nharness = 'vim'\nmodel = 'm'",
    );
    assert.throws(
      () => loadConfig(),
      new RegExp(`${file}: profiles\\.a\\.harness: must be one of: opencode`),
    );
    process.env.ESTAFETA_CONFIG = join(dir, "other.toml");
    assert.throws(() => loadConfig(), /other\.toml: ENOENT/);
  } finally {
    process.env = saved;
    rmSync(dir, { recursive: true });
  }
});

test("a reference to something that does not exist is refused", () => {
  const using = (change: object) => ({
    profiles: { a: { ...profile, ...change } },
  });
  refused(using({ backend: "x" }), "profiles.a.backend", /not in backends/);
  refused(using({ mcp: ["x"] }), "profiles.a.mcp[0]", /not in mcp/);
  refused(using({ sandbox: "x" }), "profiles.a.sandbox", /not in sandbox/);
  refused(using({ fallbacks: ["x"] }), "profiles.a.fallbacks[0]", /not exist/);
  refused({ tiers: { fast: "x" } }, "tiers.fast", /does not exist/);
  refused(
    { ...using({}), tiers: { a: "a" } },
    "tiers.a",
    /also the name of a profile/,
  );
  // a name that every JavaScript object has is not a hit
  refused(
    using({ backend: "constructor" }),
    "profiles.a.backend",
    /not in backends/,
  );
  assert.deepEqual(problems(using({ sandbox: "default" })), []);
});

test("a cycle in the fallbacks is refused, a shared fallback is not", () => {
  const chain = (links: Record<string, string[]>) => ({
    profiles: Object.fromEntries(
      Object.entries(links).map(([name, fallbacks]) => [
        name,
        { ...profile, fallbacks },
      ]),
    ),
  });
  refused(chain({ a: ["a"] }), "profiles.a.fallbacks", /a -> a/);
  refused(
    chain({ a: ["b"], b: ["c"], c: ["b"] }),
    "profiles.c.fallbacks",
    /b -> c -> b/,
  );
  assert.deepEqual(
    problems(chain({ a: ["b", "c"], b: ["d"], c: ["d"], d: [] })),
    [],
  );
});

test("a harness only gets a backend it can use", () => {
  const using = (harness: string, backend?: string, more = {}) => ({
    backends: { go, ...more },
    profiles: { a: { harness, model: "m", ...(backend && { backend }) } },
  });
  const at = "profiles.a.backend";
  assert.deepEqual(problems(using("deepseek-harness", "go")), []);
  assert.deepEqual(problems(using("opencode", "go")), []);
  assert.deepEqual(problems(using("codex", "codex")), []);
  refused(using("deepseek-harness"), at, /is required/);
  refused(using("codex", "go"), at, /openai-responses/);
  refused(using("antigravity", "go"), at, /uses only its login/);
  refused(using("codex", "claude"), at, /the login of claude/);
  refused(
    using("opencode", "other", { other: { ...go, provider: "acme" } }),
    at,
    /service of OpenCode/,
  );
});

test("a backend with contradicting or unsafe fields is refused", () => {
  const backend = (change: object) => ({
    backends: { b: { ...go, ...change } },
  });
  const metered = { billing: "metered" };
  assert.deepEqual(problems(backend(metered)), []);
  assert.deepEqual(
    problems(backend({ billing: "free", key_env: undefined })),
    [],
  );
  for (const field of ["overflow", "plan"])
    refused(
      backend({ ...metered, [field]: "refuse" }),
      `backends.b.${field}`,
      /only for billing/,
    );
  refused(
    backend({ headers: { Authorization: "Bearer x" } }),
    "backends.b.headers.Authorization",
    /key_env/,
  );
  refused(
    backend({ headers: { x: "{HOME}" } }),
    "backends.b.headers.x",
    /run_id/,
  );
  for (const base_url of [
    "http://a.example",
    "https://user:pass@a.example",
    "https://a.example/?key=1",
    "https://a.example/",
  ])
    refused(backend({ base_url }), "backends.b.base_url", /https URL/);
  refused(
    { backends: { "deepseek-harness": go } },
    "backends.deepseek-harness",
    /without a login/,
  );
  refused(
    { backends: { codex: { billing: "free" } } },
    "backends.codex.billing",
    /unknown field/,
  );
});

test("a key pasted by mistake is refused without being shown", () => {
  const key = "sk-not-a-real-key";
  const { key_env: _, ...rest } = go;
  const [found = ""] = problems({ backends: { b: { ...rest, key_env: key } } });
  assert.match(found, /name of an environment variable/);
  assert.ok(!found.includes(key));
});

test("an MCP server is a command or a URL, and hosts are exact", () => {
  assert.deepEqual(
    problems({
      mcp: { a: { command: "x" }, b: { url: "https://m.example/x" } },
    }),
    [],
  );
  assert.notDeepEqual(problems({ mcp: { a: {} } }), []);
  assert.notDeepEqual(
    problems({ mcp: { a: { command: "x", url: "https://m.example" } } }),
    [],
  );
  for (const host of ["*.example.com", "https://a.example", "a.example:80"])
    refused(
      { sandbox: { s: { allow_hosts: [host] } } },
      "sandbox.s.allow_hosts[0]",
      /exact host/,
    );
});
