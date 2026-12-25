import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPlatform, missingInJail } from "../src/commands/doctor.ts";
import type { DoctorCheck, DoctorReport } from "../src/generated/schemas.ts";
import { check } from "../src/validation.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
let top: string;
let home: string;
let count = 0;

before(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-doctor-")));
});
after(() => rmSync(top, { recursive: true }));

const KEY = "the-value-of-the-key";
const TOKEN = "the-value-of-the-token";
const HOUR = 3_600_000;

function put(path: string, content: unknown, mode = 0o644): string {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  chmodSync(file, mode);
  return file;
}
const program = (name: string, script: string) =>
  put(
    `bin/${name}`,
    `#!/bin/sh\necho "$0 $*" >> ${home}/calls\n${script}\n`,
    0o755,
  );

/** A package as npm installs it: the program is a link into it. */
function npm(name: string, bin: string, version: string) {
  put(`lib/node_modules/${name}/package.json`, { name, version });
  const file = put(`lib/node_modules/${name}/dist/${bin}.js`, "", 0o755);
  mkdirSync(join(home, "bin"), { recursive: true });
  rmSync(join(home, "bin", bin), { force: true });
  symlinkSync(file, join(home, "bin", bin));
}

const capabilities = {
  version: "3.10.1",
  schema_version: 1,
  exit_codes: { backend_unavailable: 5 },
};
function jail(change = {}, run = "exit 0") {
  const text = JSON.stringify({ ...capabilities, ...change });
  program(
    "ai-jail",
    `if [ "$1" = capabilities ]; then echo '${text}'; exit 0; fi\n${run}`,
  );
}

const jwt = (exp: number) =>
  ["{}", JSON.stringify({ exp }), "x"]
    .map((part) => Buffer.from(part).toString("base64url"))
    .join(".");
const codexLogin = (end = Date.now() + 100 * HOUR) => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(Math.floor(end / 1000)), refresh_token: TOKEN },
});

const CONFIG = `version = 1
[backends.go]
provider = "opencode"
base_url = "https://opencode.ai/inference/go"
key_env = "GO_KEY"
billing = "flat"
overflow = "refuse"
protocols = { openai-chat = "/openai/v1" }
[backends.codex]
overflow = "refuse"
[profiles.daily]
harness = "deepseek-harness"
model = "m"
backend = "go"
[profiles.own]
harness = "codex"
model = "m"
[tiers]
fast = "daily"
`;

/** A computer where every profile of CONFIG works. */
beforeEach(() => {
  home = join(top, String(++count));
  put(".config/estafeta/profiles.toml", CONFIG);
  jail();
  program("systemd-run", "exit 0");
  npm("acpx", "acpx", "0.27.1");
  npm("@deepseek-ai/dsh", "dsh", "0.3.0-rc.4");
  npm("@agentclientprotocol/codex-acp", "codex-acp", "2.16.1");
  put("lib/node_modules/@openai/codex/package.json", {
    name: "@openai/codex",
    version: "0.178.0",
  });
  put(".codex/auth.json", codexLogin());
});
const config = (more: string) =>
  put(".config/estafeta/profiles.toml", `${CONFIG}${more}`);

function doctor(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(
    process.execPath,
    [join(root, "bin/estafeta.js"), "doctor", ...args],
    {
      cwd: home,
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: join(home, "bin"), HOME: home, GO_KEY: KEY, ...env },
    },
  );
  const all = `${run.stdout}${run.stderr}`;
  assert.ok(!all.includes(KEY) && !all.includes(TOKEN), all);
  return run;
}
/** The checks that did not pass, from the JSON. */
function problems(profile: string, env = {}): DoctorCheck[] {
  const run = doctor(["--profile", profile, "--json"], env);
  assert.equal(run.stderr, "");
  const report: DoctorReport = JSON.parse(run.stdout);
  assert.deepEqual(check("cli-doctor", report, { trusted: true }), []);
  const failed = report.checks.filter(({ status }) => status === "failed");
  assert.equal(report.ok, !failed.length);
  assert.equal(run.status, failed.length ? 1 : 0);
  for (const { name, fix } of failed) assert.ok(fix, `${name} needs a fix`);
  return report.checks.filter(({ status }) => status !== "ok");
}
function only(found: DoctorCheck[], status: string, text: RegExp) {
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.status, status);
  const { name, message, fix } = found[0] as DoctorCheck;
  assert.match(`${name}: ${message}; ${fix}`, text);
}

test("a working profile passes, and no session starts", () => {
  for (const name of ["daily", "fast", "own"]) {
    const run = doctor(["--profile", name]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    assert.match(run.stdout, /ai-jail.*3\.10\.1/);
    assert.deepEqual(problems(name), []);
  }
  // of the programs, only the sandbox and systemd run
  const calls = readFileSync(join(home, "calls"), "utf8");
  assert.doesNotMatch(calls, /acpx|dsh|codex/);
});

test("a missing program and a missing variable each say what to do", () => {
  rmSync(join(home, "bin/dsh"));
  const run = doctor(["--profile", "daily"], { GO_KEY: "" });
  assert.equal(run.status, 1);
  const lines = run.stderr.trimEnd().split("\n");
  assert.equal(lines.length, 2, run.stderr);
  assert.match(
    lines[0] ?? "",
    /^daily: dsh: .*not in PATH.*npm install -g @deepseek-ai\/dsh@0\.3\.0-rc\.4/,
  );
  assert.match(lines[1] ?? "", /^daily: GO_KEY: is not set.*export/);
  for (const name of ["acpx", "ai-jail"]) {
    rmSync(join(home, "bin", name));
    const found = problems("daily").map((entry) => entry.name);
    assert.ok(found.includes(name), name);
  }
});

test("another version than the tested one is a warning", () => {
  npm("acpx", "acpx", "0.28.0");
  only(problems("daily"), "warning", /acpx: .*0\.28\.0.*0\.27\.1/);
  npm("acpx", "acpx", "0.27.1");
  jail({ version: "4.0.0" });
  only(problems("daily"), "warning", /ai-jail: .*4\.0\.0.*3\.10\.1/);
  jail();
  put("lib/node_modules/@openai/codex/package.json", {
    name: "@openai/codex",
    version: "9.9.9",
  });
  only(problems("own"), "warning", /@openai\/codex: .*9\.9\.9.*0\.178\.0/);
});

test("a program without a version that can be read is a warning", () => {
  rmSync(join(home, "bin/acpx"));
  program("acpx", "exit 0");
  only(problems("daily"), "warning", /acpx: .*version.*0\.27\.1/);
  // the launcher of another package manager is not started to ask it
  assert.doesNotMatch(readFileSync(join(home, "calls"), "utf8"), /acpx/);
});

test("OpenCode says its version, without the keys of the user", () => {
  config(
    '[profiles.oc]\nharness = "opencode"\nmodel = "opencode-go/m"\nbackend = "go"\n',
  );
  program("opencode", 'echo "2.5.1$GO_KEY"');
  assert.deepEqual(problems("oc"), []);
  program("opencode", "echo 2.6.0");
  only(problems("oc"), "warning", /opencode: .*2\.6\.0.*2\.5\.1/);
  program("opencode", `echo ${KEY} >&2; exit 3`);
  only(problems("oc"), "failed", /opencode: does not run/);
});

test("a sandbox that cannot do what estafeta needs is refused", () => {
  jail({}, 'echo "unknown option: --egress-log" >&2; exit 1');
  only(problems("daily"), "failed", /sandbox: .*options.*3\.10\.1/);
  jail({}, "exit 5");
  only(problems("daily"), "failed", /sandbox: .*bubblewrap/);
  jail({ exit_codes: { backend_unavailable: 9 } }, "exit 9");
  only(problems("daily"), "failed", /sandbox: .*bubblewrap/);
  jail({ schema_version: 2 });
  only(problems("daily"), "failed", /ai-jail: .*capabilities.*3\.10\.1/);
  program("ai-jail", "echo nonsense");
  only(problems("daily"), "failed", /ai-jail: .*capabilities/);
});

test("the sandbox is tried with the options of a run, and starts only true", () => {
  problems("daily");
  const calls = readFileSync(join(home, "calls"), "utf8").split("\n");
  const run = calls.filter((line) => line.includes("--exec"));
  assert.equal(run.length, 1);
  assert.match(run[0] ?? "", / -- true$/);
  for (const option of [
    "--clean",
    "--no-save-config",
    "--no-update-check",
    "--no-toolchains",
    "--no-mise",
    "--no-agent-state",
    "--no-gpu",
    "--no-display",
    "--no-network",
    "--allow-host",
    "--map",
    "--rw-map",
    "--mask",
    "--deny-path",
    "--rlimit",
    "--egress-log",
    "--run-summary",
  ])
    assert.ok(run[0]?.includes(` ${option} `), option);
});

test("all limits of a run are tried", () => {
  problems("daily");
  const calls = readFileSync(join(home, "calls"), "utf8");
  const [run = ""] = calls.split("\n").filter((l) => l.includes("--scope"));
  for (const limit of [
    "MemoryMax",
    "MemorySwapMax",
    "TasksMax",
    "CPUQuota",
    "OOMPolicy",
  ])
    assert.ok(run.includes(` -p ${limit}=`), limit);
});

test("a temporary directory that is not there is a problem of the sandbox", () => {
  only(
    problems("daily", { TMPDIR: join(home, "none") }),
    "failed",
    /sandbox: .*TMPDIR/,
  );
});

test("programs run outside the directory of the caller, and only from absolute places", () => {
  program("systemd-run", `pwd > ${home}/cwd`);
  problems("daily");
  assert.equal(readFileSync(join(home, "cwd"), "utf8"), "/\n");
  const names = problems("daily", { PATH: "bin" }).map(({ name }) => name);
  assert.ok(names.includes("ai-jail") && names.includes("acpx"));
});

test("without a user systemd, the policy has to accept it", () => {
  program("systemd-run", "exit 1");
  only(problems("daily"), "failed", /systemd: .*allow_without_cgroup/);
  rmSync(join(home, "bin/systemd-run"));
  only(problems("daily"), "failed", /systemd: .*allow_without_cgroup/);
  config("[sandbox.default]\nallow_without_cgroup = true\n");
  only(problems("daily"), "warning", /systemd: .*per process/);
});

test("the login is checked without printing it", () => {
  const login = (content: unknown) => put(".codex/auth.json", content);
  rmSync(join(home, ".codex/auth.json"));
  only(problems("own"), "failed", /login: .*auth\.json.*codex.*sign in/);
  for (const content of [
    `{"${TOKEN}`,
    "[]",
    { auth_mode: "chatgpt" },
    { ...codexLogin(), tokens: { access_token: TOKEN } },
    { auth_mode: "new", tokens: codexLogin().tokens },
  ]) {
    login(content);
    only(problems("own"), "failed", /login: .*format/);
  }
  login(codexLogin(Date.now() - HOUR));
  only(problems("own"), "failed", /login: ended .*start codex once .*renews/);
  login(codexLogin(Date.now() + HOUR / 4));
  only(problems("own"), "warning", /login: ends .*time limit/);
  // a key costs money and has no end
  login({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN });
  only(problems("own"), "warning", /billing: .*--allow-metered/);
});

test("the logins of the other harnesses are known too", () => {
  config(`[profiles.cc]
harness = "claude"
model = "m"
[profiles.agy]
harness = "antigravity"
model = "m"
[profiles.oc]
harness = "opencode"
model = "opencode-go/m"
[profiles.other]
harness = "opencode"
model = "anthropic/m"
[backends.claude]
overflow = "refuse"
[backends.antigravity]
overflow = "refuse"
[backends.opencode]
overflow = "refuse"
`);
  npm("@agentclientprotocol/claude-agent-acp", "claude-agent-acp", "0.119.0");
  put("lib/node_modules/@anthropic-ai/claude-agent-sdk/package.json", {
    name: "@anthropic-ai/claude-agent-sdk",
    version: "0.3.353",
  });
  program("agy", "echo 1.6.1");
  program("opencode", "echo 2.5.1");
  const claude = (expiresAt: unknown) =>
    put(".claude/.credentials.json", {
      claudeAiOauth: {
        accessToken: TOKEN,
        refreshToken: TOKEN,
        expiresAt,
        subscriptionType: "max",
      },
    });
  claude(Date.now() + 5 * HOUR);
  assert.deepEqual(problems("cc"), []);
  claude(Date.now() - 1);
  only(problems("cc"), "failed", /login: ended/);
  for (const end of ["soon", 1e300]) {
    claude(end);
    only(problems("cc"), "failed", /login: .*format/);
  }
  put(".claude/.credentials.json", {
    claudeAiOauth: { expiresAt: Date.now() + HOUR, subscriptionType: "max" },
  });
  only(problems("cc"), "failed", /login: .*format/);

  const agy = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
  put(agy, { auth_method: "consumer", refresh_token: TOKEN });
  // it stays off until its exact host is known, whatever its login is
  const agyProblems = problems("agy");
  assert.match(agyProblems[0]?.message ?? "", /Antigravity.*#102/);
  only(
    agyProblems.filter(({ name }) => name === "login"),
    "warning",
    /login: .*end.*not known/,
  );
  put(agy, { refresh_token: TOKEN });
  only(
    problems("agy").filter(({ name }) => name === "login"),
    "failed",
    /format/,
  );

  const oc = ".local/share/opencode/auth.json";
  only(problems("oc"), "failed", /login: .*opencode auth login/);
  for (const logins of [
    { other: { type: "api", key: TOKEN } },
    { opencode: {} },
    { opencode: { type: "api", key: "" } },
  ]) {
    put(oc, logins);
    only(problems("oc"), "failed", /login: .*opencode auth login/);
  }
  put(oc, { opencode: { type: "api", key: TOKEN } });
  assert.deepEqual(problems("oc"), []);
  // another service has another login, which estafeta does not take
  only(
    problems("other").filter(({ name }) => name === "login"),
    "failed",
    /login: .*opencode-go\//,
  );
  put("data/opencode/auth.json", {});
  only(
    problems("oc", { XDG_DATA_HOME: join(home, "data") }),
    "failed",
    /login: /,
  );
});

test("a profile that can cost money says so", () => {
  config(
    '[profiles.paid]\nharness = "codex"\nmodel = "m"\nbackend = "pay"\n[backends.pay]\nprovider = "x"\nbase_url = "https://x.example"\nkey_env = "PAY_KEY"\nbilling = "metered"\nprotocols = { openai-responses = "" }\n',
  );
  only(
    problems("paid", { PAY_KEY: KEY }),
    "warning",
    /billing: .*metered.*--allow-metered/,
  );
});

test("a plan that may charge after its limit says how to settle it", () => {
  put(
    ".config/estafeta/profiles.toml",
    CONFIG.replace('[backends.codex]\noverflow = "refuse"\n', ""),
  );
  only(
    problems("own"),
    "warning",
    /billing: .*limit.*overflow = "refuse" in backends\.codex.*--allow-metered/,
  );
});

test("an active skill is refused, and an available one is a warning", () => {
  config(
    '[[skill_rules]]\nmodel = "m"\nkinds = ["implement"]\nactive = ["one"]\n',
  );
  only(problems("daily"), "failed", /skills: .*implement \(one\)/);
  config('[[skill_rules]]\nkinds = ["review"]\nactive = ["one"]\n');
  only(problems("daily"), "failed", /skills: .*review \(one\)/);
  config('[[skill_rules]]\navailable = ["two"]\n');
  only(problems("daily"), "warning", /skills: .*two/);
});

test("the tools and the programs of MCP servers must be in the jail", () => {
  const more = (tools: string[], command: string, env = "") =>
    config(
      `[sandbox.default]\ntools = ${JSON.stringify(tools)}\n[mcp.docs]\ncommand = "${command}"\n${env}\n[profiles.mcp]\nharness = "deepseek-harness"\nmodel = "m"\nbackend = "go"\nmcp = ["docs"]\n`,
    );
  more([join(home, "none")], "node");
  only(problems("mcp"), "failed", /tools: .*none does not exist/);
  // it is in PATH here, but not in the jail
  program("docs-server", "exit 0");
  more([], "docs-server");
  only(problems("mcp"), "failed", /mcp\.docs: .*docs-server.*tools/);
  more([], join(home, "bin/docs-server"));
  only(problems("mcp"), "failed", /mcp\.docs: .*tools/);
  for (const [tool, command] of [
    [join(home, "bin"), "docs-server"],
    [join(home, "bin"), join(home, "bin/docs-server")],
  ] as const) {
    more([tool], command);
    assert.deepEqual(problems("mcp"), [], command);
  }
  // also in the bin directory of a tool
  put("sdk/bin/sdk-server", "", 0o755);
  more([join(home, "sdk")], "sdk-server");
  assert.deepEqual(problems("mcp"), []);
  // a link that leads out of the tools is broken in the jail
  mkdirSync(join(home, "links"));
  symlinkSync(join(home, "bin/docs-server"), join(home, "links/linked"));
  more([join(home, "links")], "linked");
  only(problems("mcp"), "failed", /mcp\.docs: .*link/);
  // the command can hold a key, so only a program that exists is named
  for (const command of [`npx --key ${KEY}`, KEY, `./${KEY}`, `/x/${KEY}`]) {
    more([], command);
    const found = problems("mcp");
    assert.equal(found.length, 1);
    assert.equal(found[0]?.status, command[0] === "." ? "warning" : "failed");
  }
  more([], `npx --key ${KEY}`);
  only(problems("mcp"), "failed", /mcp\.docs: .*args/);
  // the jail closes the registries
  put("npm/npx", "", 0o755);
  more([join(home, "npm")], "npx");
  only(problems("mcp"), "warning", /mcp\.docs: .*registry\.npmjs\.org/);
  more([join(home, "npm")], "npx");
  put(
    ".config/estafeta/profiles.toml",
    readFileSync(join(home, ".config/estafeta/profiles.toml"), "utf8").replace(
      "[sandbox.default]\n",
      '[sandbox.default]\nallow_hosts = ["registry.npmjs.org"]\n',
    ),
  );
  assert.deepEqual(problems("mcp"), []);
  put("uv/uvx", "", 0o755);
  more([join(home, "uv")], "uvx");
  only(problems("mcp"), "warning", /pypi\.org.*files\.pythonhosted\.org/);
  // a .. after a link is the directory above its target
  mkdirSync(join(home, "other/dir"), { recursive: true });
  symlinkSync(join(home, "other/dir"), join(home, "away"));
  more([join(home, "bin")], `${home}/away/../bin/docs-server`);
  only(problems("mcp"), "failed", /is not a program here/);
  more([], `${home}//bin/docs-server`);
  only(problems("mcp"), "failed", /the jail does not have .*docs-server/);
  more([], "sh", 'env = ["DOCS_KEY"]');
  only(problems("mcp"), "failed", /DOCS_KEY: is not set/);
  assert.deepEqual(problems("mcp", { DOCS_KEY: KEY }), []);
});

test("only the sandbox policy of the profile counts", () => {
  config('[sandbox.other]\ntools = ["/none"]\n');
  assert.deepEqual(problems("daily"), []);
});

test("the jail has the system and the tools, under their own names", () => {
  put("real/bin/tool", "", 0o755);
  symlinkSync("tool", join(home, "real/bin/near"));
  symlinkSync(join(home, "real/bin/tool"), join(home, "real/bin/far"));
  symlinkSync(join(home, "real"), join(home, "link"));
  put("outside/tool", "", 0o755);
  symlinkSync("../outside", join(home, "real/out"));
  const link = join(home, "link");
  const real = join(home, "real");
  assert.equal(missingInJail("/opt/x/tool", []), undefined);
  assert.equal(missingInJail("/etc/alternatives/tool", []), undefined);
  assert.equal(missingInJail("/usr/bin/env", []), undefined);
  assert.equal(missingInJail("/etc/tool", []), "/etc/tool");
  assert.equal(missingInJail(`${link}/bin/near`, [link]), undefined);
  assert.equal(missingInJail(`${real}/bin/far`, [real]), undefined);
  // the target of the link has no place of its own there
  assert.equal(missingInJail(`${link}/bin/far`, [link]), `${real}/bin/tool`);
  assert.equal(missingInJail(`${real}/bin/tool`, [link]), `${real}/bin/tool`);
  // in another tool, it stays a link
  assert.equal(
    missingInJail(`${real}/out/tool`, [real, `${real}/out`]),
    join(home, "outside/tool"),
  );
  symlinkSync("loop", join(home, "real/bin/loop"));
  assert.ok(missingInJail(`${real}/bin/loop`, [real]));
});

test("a fallback is checked too, with its name", () => {
  put(
    ".config/estafeta/profiles.toml",
    CONFIG.replace(
      'backend = "go"\n[profiles',
      'backend = "go"\nfallbacks = ["own"]\n[profiles',
    ),
  );
  rmSync(join(home, "bin/codex-acp"));
  const found = problems("daily");
  only(found, "failed", /codex-acp: /);
  assert.equal(found[0]?.profile, "own");
});

test("a wrong use of doctor is a usage error", () => {
  for (const [args, message] of [
    [[], /doctor needs --profile/],
    [["--profile", "nobody"], /profile: nobody: does not exist; known/],
    [["x", "--profile", "daily"], /takes no argument/],
    [["--profile", "daily", "--since", "2026-01-01"], /only for history/],
  ] as const) {
    const run = doctor([...args]);
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, message);
  }
});

test("only Linux is supported", () => {
  assert.equal(checkPlatform("linux").status, "ok");
  const { status, message, fix } = checkPlatform("darwin");
  assert.equal(status, "failed");
  assert.match(`${message} ${fix}`, /darwin.*Linux/);
});

test("the README names the tested versions of the data file", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const versions = JSON.parse(
    readFileSync(join(root, "tested-versions.json"), "utf8"),
  );
  for (const entry of Object.values<{
    program: string;
    version: string;
    brings?: { package: string; version: string };
  }>(versions)) {
    const { program, version, brings } = entry;
    const more = brings ? `, with \`${brings.package}\` ${brings.version}` : "";
    assert.ok(
      readme.includes(`| \`${program}\` | ${version}${more} |`),
      program,
    );
  }
});
