import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
    process.env.ESTAFETA_CONFIG = "other.toml";
    assert.throws(() => loadConfig(), /must be an absolute path/);
    process.env.ESTAFETA_CONFIG = join(dir, "key.json");
    writeFileSync(join(dir, "key.json"), "sk-short");
    assert.throws(
      () => loadConfig(),
      (error: Error) => !error.message.includes("sk-short"),
    );
  } finally {
    // homedir() does not see a replaced process.env
    for (const name of Object.keys(process.env))
      if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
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
  const opencode = (model: string) => ({
    backends: { go },
    profiles: { a: { harness: "opencode", model, backend: "go" } },
  });
  assert.deepEqual(problems(opencode("opencode-go/m")), []);
  // the model id decides who pays, so it cannot borrow the billing of Go
  refused(opencode("opencode/m"), at, /starts with "opencode-go\/"/);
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
  for (const key of [
    "sk-not-a-real-key",
    "gsk_notreal",
    "hf_notreal",
    "AIzaNotReal",
    "ghp_notreal",
    "sk_live_notreal",
  ]) {
    const server = (change: object) => ({ mcp: { m: change } });
    const using = (change: object) => ({
      profiles: { a: { ...profile, ...change } },
    });
    for (const config of [
      { backends: { b: { ...go, key_env: key } } },
      { backends: { b: { ...go, headers: { x: key } } } },
      server({ command: "x", env: [key] }),
      server({ command: "x", args: ["--key", key] }),
      server({ command: `x --key=${key}` }),
      server({ url: `https://m.example/${key}` }),
      server({ url: `https://m.example/?k=${key}` }),
      using({ backend: key }),
      using({ sandbox: key }),
      using({ mcp: [key] }),
      using({ fallbacks: [key] }),
      { tiers: { fast: key } },
    ]) {
      const found = problems(config).join("\n");
      assert.notEqual(found, "", JSON.stringify(config));
      assert.ok(!found.includes(key), found);
    }
  }
});

test("a header that carries a login is refused", () => {
  const header = (name: string, text = "x") =>
    problems({ backends: { b: { ...go, headers: { [name]: text } } } });
  for (const name of [
    "X-Auth",
    "X-Auth-Key",
    "X-Key",
    "X-Authorization",
    "X-Access-Key",
    "Ocp-Apim-Subscription-Key",
    "Cookie",
  ])
    assert.match(header(name).join(), /looks like a secret/, name);
  assert.match(header("User-Agent", "Bearer abc").join(), /like a secret/);
  assert.match(header("x-id", "0123456789abcdef01234567").join(), /secret/);
  assert.deepEqual(header("User-Agent", "estafeta/1.0"), []);
  assert.deepEqual(
    header("anthropic-beta", "interleaved-thinking-2025-05-14"),
    [],
  );
  assert.deepEqual(
    header("HTTP-Referer", "https://example.com/some/long/path/of/a/page"),
    [],
  );
  assert.deepEqual(header("x-opencode-session", "{run_id}"), []);
});

test("an ordinary MCP server is not mistaken for a secret", () => {
  const server = {
    command: "npx",
    args: [
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "--task-id",
      "--max-token=100",
      "--ssh-key=/path",
      "Authorization: Bearer $AUTH_TOKEN",
      "a basic server",
      "basic JavaScript tools",
      "basic examples/v2",
      '{"Authorization":"$LOGIN"}',
    ],
    env: ["DOCS_TOKEN", "https_proxy", "npm_config_registry"],
  };
  assert.deepEqual(problems({ mcp: { files: server } }), []);
  const login = Buffer.from("user:pass").toString("base64");
  for (const arg of [
    "--api-key=4aaa",
    "--token=1234:AA",
    "Authorization: Basic aaaaBBBB",
    "Authorization: aaaa",
    '{"Authorization":"Basic aaaaBBBB"}',
    `Authorization=Basic ${login}`,
    `basic ${login}`,
  ])
    refused(
      { mcp: { a: { command: "x", args: [arg] } } },
      "mcp.a.args[0]",
      /looks like a secret/,
    );
});

test("a wrong name or a missing choice says what to do", () => {
  refused(
    { profiles: { "a b": profile } },
    "profiles.a b",
    /the name must be /,
  );
  refused({ mcp: { a: {} } }, "mcp.a", /exactly one of: command, url/);
  refused(
    { mcp: { a: { command: "x", url: "https://m.example" } } },
    "mcp.a",
    /exactly one of: command, url/,
  );
  refused(
    { skill_rules: [{ model: "m" }] },
    "skill_rules[0]",
    /at least one of: available, active/,
  );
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

/** Runs with a new home directory, and puts the environment back. */
function withHome(run: (home: string) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  const names = [
    "HOME",
    "ESTAFETA_CONFIG",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
    "CODEX_HOME",
    "CARGO_HOME",
  ];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  process.env.HOME = home;
  try {
    run(home);
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true });
  }
}
const tools = (...paths: string[]) => ({ sandbox: { s: { tools: paths } } });

test("a sandbox policy can name directories with tools", () => {
  withHome((home) => {
    mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
    assert.deepEqual(
      problems(tools("~/.cargo/bin", "~/.rustup", "/opt/node", "/nix/store")),
      [],
    );
    for (const path of [
      "bin",
      "./bin",
      "~",
      "~me/bin",
      "/opt/../etc",
      "/opt/*",
      "/a:/b",
      "/a\nb",
    ])
      refused(tools("/opt/a", path), "sandbox.s.tools[1]", /absolute path/);
  });
});

test("tools cannot open estafeta's own directories or a login", () => {
  withHome((home) => {
    for (const path of ["~/.local/state/estafeta", "~/.config/estafeta/x"])
      refused(tools(path), "sandbox.s.tools[0]", /estafeta's own/);
    mkdirSync(join(home, ".codex"));
    refused(tools("~/.codex"), "sandbox.s.tools[0]", /logins or keys/);
    refused(tools("~/.codex/bin"), "sandbox.s.tools[0]", /logins or keys/);
    // the directory above holds a login too, once there is one
    mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
    assert.deepEqual(problems(tools("~/.cargo")), []);
    writeFileSync(join(home, ".cargo", "credentials.toml"), "");
    refused(tools("~/.cargo"), "sandbox.s.tools[0]", /logins or keys/);
    assert.deepEqual(problems(tools("~/.cargo/bin")), []);
    symlinkSync(join(home, ".codex"), join(home, "link"));
    refused(tools("~/link"), "sandbox.s.tools[0]", /logins or keys/);
    assert.ok(problems(tools("/")).length);
    const gems = join(home, ".local", "share", "gem");
    mkdirSync(gems, { recursive: true });
    writeFileSync(join(gems, "credentials"), "");
    refused(tools("~/.local/share/gem"), "sandbox.s.tools[0]", /logins or/);
    // one reason, not a list of all protected places
    symlinkSync("loop", join(home, "loop"));
    refused(tools("~/loop"), "sandbox.s.tools[0]", /followed to its end/);
    mkdirSync(join(home, "rust"));
    writeFileSync(join(home, "rust", "credentials.toml"), "");
    process.env.CARGO_HOME = join(home, "rust");
    refused(tools("~/rust"), "sandbox.s.tools[0]", /logins or keys/);
  });
});

test("the host of an MCP server must be open in the policy of the profile", () => {
  const config = (change: object, url = "https://M.example/x") => ({
    mcp: { m: { url }, local: { command: "x" } },
    sandbox: { s: { allow_hosts: ["m.example"] }, other: {} },
    profiles: { a: { ...profile, mcp: ["local", "m"], ...change } },
  });
  assert.deepEqual(problems(config({ sandbox: "s" })), []);
  const at = "profiles.a.mcp[1]";
  refused(config({ sandbox: "other" }), at, /m\.example.*sandbox\.other/);
  refused(config({}), at, /m\.example.*sandbox\.default/);
  // only the exact name counts
  refused(
    config({ sandbox: "s" }, "https://a.m.example/"),
    at,
    /a\.m\.example/,
  );
  refused(config({ sandbox: "s" }, "https://[::"), at, /not a valid URL/);
  // the advice to add it would only lead to the next error
  for (const url of [
    "https://localhost:1",
    "https://[::1]/",
    "https://m.example.",
  ])
    refused(config({ sandbox: "s" }, url), at, /allow_hosts cannot hold/);
});
