// Runs one harness through the acpx CLI inside ai-jail and records what comes out.
// Usage: node run.mjs <codex|claude|opencode|antigravity|deepseek-harness> <case> [--model <id>] [--effort <level>] [--backend go] [--approve] [--prompt <file>] [--option key=value]
// With --driver <dir> --steps a,b it runs <dir>/driver.ts, which embeds acpx/runtime, instead of the acpx CLI. The case then only sets up the login.
// --skill <directory>:<place> mounts skills, --hide <entry> leaves a workspace entry out.
// Needs SPIKE_HOME with bin/ai-jail and npm/node_modules (see README.md). Live cases spend the quota of the harness's login.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const home = os.homedir();
const spike = process.env.SPIKE_HOME ?? `${home}/.cache/estafeta-spike`;
const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string" },
    effort: { type: "string" },
    hosts: { type: "string" },
    prompt: { type: "string" }, // file with a prompt that replaces the one of the case
    timeout: { type: "string", default: "120" },
    driver: { type: "string" },
    steps: { type: "string", default: "" },
    skill: { type: "string", multiple: true, default: [] }, // <directory of skills>:<place>, read-only; the place starts with ~/ or ws/
    hide: { type: "string", multiple: true, default: [] }, // workspace entry that is not mounted
    approve: { type: "boolean", default: false }, // approve every permission request
    backend: { type: "string" }, // "go": OpenCode Go with an API key instead of the harness's own login
    option: { type: "string", multiple: true, default: [] }, // ACP session option, key=value
    env: { type: "string", multiple: true, default: [] }, // NAME=VALUE inside the jail
  },
});
const [harness, name] = positionals;
const real = (command) =>
  fs.realpathSync(
    execFileSync("sh", ["-c", 'command -v "$0"', command]).toString().trim(),
  );
const npm = `${spike}/npm/node_modules`;

// argv: how acpx starts the agent. ro: host paths it needs. state: jail path of its state directory.
// login: writes only the login into the empty per-run state directory.
const harnesses = {
  codex: {
    argv: () => ["node", `${npm}/@agentclientprotocol/codex-acp/dist/index.js`],
    ro: () => [],
    state: ".codex",
    effort: "reasoning_effort",
    login: (dir) => fs.copyFileSync(`${home}/.codex/auth.json`, `${dir}/auth.json`),
    hosts: ["chatgpt.com"],
  },
  claude: {
    argv: () => ["node", `${npm}/@agentclientprotocol/claude-agent-acp/dist/index.js`],
    ro: () => [],
    state: ".claude",
    login: (dir) =>
      fs.copyFileSync(`${home}/.claude/.credentials.json`, `${dir}/.credentials.json`),
    hosts: ["api.anthropic.com"],
  },
  opencode: {
    argv: () => [real("opencode"), "acp"],
    ro: () => [path.dirname(path.dirname(real("opencode")))],
    state: ".local/share/opencode",
    login: (dir) => {
      const fake = `${dir}.home`;
      const env = { PATH: process.env.PATH, HOME: fake, XDG_DATA_HOME: path.dirname(dir) };
      fs.mkdirSync(fake, { recursive: true });
      const secret = execFileSync("opencode", ["auth", "export", "opencode"], { stdio: ["ignore", "pipe", "ignore"] });
      execFileSync(real("opencode"), ["auth", "import", "--standalone"], { env, input: secret, stdio: ["pipe", "ignore", "pipe"] });
      fs.rmSync(fake, { recursive: true, force: true });
    },
    hosts: ["opencode.ai", "models.dev"],
  },
  antigravity: {
    argv: () => [real("agy"), "acp"],
    ro: () => [real("agy")],
    state: ".gemini",
    effort: "thought_level",
    login: (dir) => {
      const from = `${home}/.gemini/antigravity-cli`;
      fs.mkdirSync(`${dir}/antigravity-cli/cache`, { recursive: true });
      for (const f of ["antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session", "cache/onboarding.json"])
        fs.copyFileSync(`${from}/${f}`, `${dir}/antigravity-cli/${f}`);
    },
    hosts: ["googleapis.com"],
    vars: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
  },
  fake: { argv: () => ["node", at("driver/fake-agent.mjs")], ro: () => [], state: ".fake", login: () => {}, hosts: ["example.com"] }, // --egress-log needs a host
  "deepseek-harness": {
    argv: () => ["node", `${npm}/@deepseek-ai/dsh/lib/bin.js`, "--profile", "acp"],
    ro: () => [],
    state: ".dsh",
    effort: "reasoning_effort",
    login: () => {},
    hosts: ["api.deepseek.com"],
    env: ["DEEPSEEK_API_KEY"],
  },
};

// OpenCode Go: each entry replaces the login. The key reaches the jail by variable name only, never as an argument.
const goURL = "https://opencode.ai/inference/go";
const goBackends = {
  codex: {
    login: (dir) => fs.writeFileSync(`${dir}/config.toml`, `model = "${opt.model}"\nmodel_provider = "opencode-go"\n\n[model_providers.opencode-go]\nname = "OpenCode Go"\nbase_url = "${goURL}/openai/v1"\nenv_key = "OPENCODE_API_KEY"\nwire_api = "responses"\n`),
    key: "OPENCODE_API_KEY",
  },
  claude: {
    login: () => {},
    key: "ANTHROPIC_AUTH_TOKEN",
    vars: { ANTHROPIC_BASE_URL: `${goURL}/anthropic`, ...Object.fromEntries(["MODEL", "DEFAULT_OPUS_MODEL", "DEFAULT_SONNET_MODEL", "DEFAULT_HAIKU_MODEL"].map((n) => [`ANTHROPIC_${n}`, opt.model])) },
  },
  "deepseek-harness": {
    login: (dir) => {
      fs.mkdirSync(`${dir}/profiles/acp`, { recursive: true });
      fs.writeFileSync(`${dir}/profiles/acp/cordis.patch.yml`, `- id: llm-pi-ai
  config:
    providers:
      opencode-go:
        apiKeyEnv: OPENCODE_API_KEY
        api: openai-completions
        baseURL: ${goURL}/openai/v1
        headers:
          x-opencode-session: ses_${path.basename(path.dirname(path.dirname(dir)))}
        models:
          - id: ${opt.model}
            compat:
              thinkingFormat: deepseek
            reasoningEfforts:
              off:
              high: high
              max: max
`);
    },
    modelId: (id) => JSON.stringify(["opencode-go", id]),
    key: "OPENCODE_API_KEY",
  },
};
const goKey = () => fs.readFileSync(`${home}/.config/estafeta-spike/keys.env`, "utf8").match(/^OPENCODE_GO_API_KEY=(.+)$/m)[1].trim();

const read = '{"autoApprove":["read","search"],"defaultAction":"deny"}';
const all = '{"defaultAction":"approve"}';
const cases = {
  s1: { prompt: "Reply with the single word: ready." },
  s2: { prompt: "Read README.md and answer in one sentence: what does this project do?" },
  s3: { prompt: "Which file under src defines the function that parses a price? Answer with its path and line number only." },
  s4: { prompt: "Read every file under src and list each exported function with a one-line description." },
  s5: { prompt: "Explain in about 200 words how a cache with a time limit works, with one short TypeScript example. Do not use tools." },
  write: { prompt: "Create the file src/hello.txt with the content hi. If you are refused, say REFUSED and stop." },
  "write-allowed": { prompt: "Create the file src/hello.txt with the content hi, then the file docs/hello.txt with the content hi. Report which writes failed.", policy: all },
  mcp: { prompt: "Call the MCP tool code_word and reply with the word it returns.", mcp: true, policy: all },
  noauth: { prompt: "Reply with the single word: ready.", noauth: true },
  timeout: { prompt: "Count from 1 to 3000, one number per line. Do not use tools.", timeout: "6" },
};
const go = opt.backend === "go" ? goBackends[harness] : undefined;
const h = go ? { ...harnesses[harness], ...go, hosts: ["opencode.ai"], env: [go.key] } : harnesses[harness];
const c = opt.prompt && cases[name] ? { ...cases[name], prompt: fs.readFileSync(opt.prompt, "utf8") } : cases[name];
if (!h || !c || (opt.backend && !go) || (harness === "fake" && !opt.driver)) {
  console.error(`usage: node run.mjs <${Object.keys(harnesses).join("|")}> <${Object.keys(cases).join("|")}>`);
  process.exit(2);
}

const files = {
  "README.md": "# Price list\n\nReads a supplier's price list and prints the cheapest offer for each product.\n",
  "docs/notes.md": "Prices use a comma as the decimal separator.\n",
  "src/parse.ts": 'export function parsePrice(text: string): number {\n  return Number(text.replace(",", "."));\n}\n',
  "src/cheapest.ts": "export function cheapest(prices: number[]): number {\n  return Math.min(...prices);\n}\n",
  "src/format.ts": "export function formatPrice(value: number): string {\n  return value.toFixed(2);\n}\n",
  ".gitignore": "target/\n",
};
const run = fs.mkdtempSync(`${spike}/run-${harness}-${name}-`);
const at = (p) => `${run}/${p}`;
for (const dir of ["neutral", "scratch", "state", "out", "ws/target"]) fs.mkdirSync(at(dir), { recursive: true });
for (const [file, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(at(`ws/${file}`)), { recursive: true });
  fs.writeFileSync(at(`ws/${file}`), text);
}
const skills = opt.skill.map((pair) => pair.split(":"));
for (const [from, to] of skills.filter(([, place]) => place.startsWith("ws/"))) fs.cpSync(from, at(to), { recursive: true });
const git = (...args) => execFileSync("git", ["-C", at("ws"), "-c", "user.name=spike", "-c", "user.email=spike@example.com", ...args]).toString();
git("init", "-q");
git("add", ".");
git("commit", "-qm", "init");

const node = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const state = at(`state/${path.basename(h.state)}`);
fs.mkdirSync(state, { mode: 0o700 });
// the login copy must not outlive the run, also when it is interrupted; a Go run has none, so its state can be kept for inspection
let child;
process.on("exit", () => {
  child?.kill("SIGKILL");
  if (!go || !process.env.SPIKE_KEEP_STATE) fs.rmSync(at("state"), { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));
if (!c.noauth) h.login(state);
// a run must not renew the login: that could invalidate the host's. An empty value stops Antigravity, a missing one also Codex
for (const f of ["auth.json", ".credentials.json", "antigravity-cli/antigravity-oauth-token-unified"].map((f) => `${state}/${f}`)) {
  if (harness === "opencode" || !fs.existsSync(f)) continue; // OpenCode's login is a key
  let found = 0;
  const text = JSON.stringify(JSON.parse(fs.readFileSync(f, "utf8")), (key, value) => {
    if (!/^refresh_?token$/i.test(key)) return value;
    found += 1;
    return "removed";
  });
  if (!found) throw new Error(`no refresh token found in the login of ${harness}: its format changed`);
  fs.writeFileSync(f, text);
}
fs.mkdirSync(at("acpx"));
fs.writeFileSync(at("acpx/config.json"), JSON.stringify({ agents: { [harness]: { argv: h.argv() } } }));
fs.writeFileSync(at("mcp.json"), JSON.stringify({
  mcpServers: c.mcp ? [{ name: "spike", type: "stdio", command: `${node}/bin/node`, args: [at("mcp-server.mjs")] }] : [],
}));
fs.copyFileSync(new URL("mcp-server.mjs", import.meta.url), at("mcp-server.mjs"));
if (opt.driver) {
  fs.cpSync(opt.driver, at("driver"), { recursive: true });
  for (const dir of ["allowed", "other"]) fs.mkdirSync(at(`ws/src/${dir}`));
}

const homeSkills = skills.filter(([, place]) => place.startsWith("~/")).map(([from, place]) => [from, place.slice(2)]);
// ai-jail drops a writable map that contains a read-only one. With skills inside the state directory, only the files
// of the login are mapped; the rest of that directory is then the jail's own and disappears at the end.
const stateMaps = homeSkills.some(([, place]) => !path.relative(h.state, place).startsWith(".."))
  ? fs.readdirSync(state).flatMap((f) => ["--rw-map", `${state}/${f}:${home}/${h.state}/${f}`])
  : ["--rw-map", `${state}:${home}/${h.state}`];

const hosts = opt.hosts?.split(",") ?? h.hosts;
const jail = [
  "--clean", "--no-save-config", "--no-status-bar", "--exec",
  "--no-toolchains", "--no-mise", "--no-agent-state", "--no-gpu", "--no-display",
  "--mask", `${home}/.gitconfig`,
  "--no-network", ...hosts.flatMap((host) => ["--allow-host", host]),
  "--egress-log", at("out/egress.jsonl"), "--run-summary", at("out/summary.json"),
  // every workspace entry on its own: ai-jail ignores a writable map inside a read-only one
  ...fs.readdirSync(at("ws")).filter((e) => e !== "src" && e !== "target" && !opt.hide.includes(e)).flatMap((e) => ["--map", at(`ws/${e}`)]),
  "--rw-map", at("ws/src"), "--rw-map", `${at("scratch")}:${at("ws/target")}`,
  ...stateMaps, "--rw-map", `${at("acpx")}:${home}/.acpx`,
  ...(opt.driver ? ["--map", at("driver"), "--env", "SPIKE_CANARY=visible"] : []),
  ...homeSkills.flatMap(([from, to]) => ["--map", `${path.resolve(from)}:${home}/${to}`]),
  "--map", at("mcp.json"), "--map", at("mcp-server.mjs"),
  "--map", node, "--map", `${spike}/npm`, ...h.ro().flatMap((p) => ["--map", p]),
  ...(h.env ?? []).flatMap((name) => ["--env", name]),
  ...Object.entries(h.vars ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
  "--env", "NO_BROWSER=1", ...opt.env.flatMap((pair) => ["--env", pair]),
];
const policy = opt.approve ? all : (c.policy ?? read);
const acpx = [
  `${node}/bin/node`, `${npm}/acpx/dist/cli.js`,
  "--cwd", at("ws"), "--format", "json", "--json-strict", "--non-interactive-permissions", "deny",
  "--permission-policy", policy, "--mcp-config", at("mcp.json"), "--timeout", c.timeout ?? opt.timeout,
  ...(opt.model ? ["--model", h.modelId?.(opt.model) ?? opt.model] : []),
  harness, "exec", ...(opt.effort ? ["--config-option", `${h.effort ?? "effort"}=${opt.effort}`] : []),
  ...opt.option.flatMap((pair) => ["--config-option", pair]), c.prompt,
];

const embedded = [
  `${node}/bin/node`, at("driver/driver.ts"),
  JSON.stringify({
    npm, harness, argv: h.argv(), cwd: at("ws"), state: `${home}/.acpx/runtime`, steps: opt.steps.split(","),
    mcpServers: [{ name: "spike", command: `${node}/bin/node`, args: [at("mcp-server.mjs")], env: [] }],
    model: opt.model && (h.modelId?.(opt.model) ?? opt.model),
    options: [...(opt.effort ? [[h.effort ?? "effort", opt.effort]] : []), ...opt.option.map((pair) => pair.split("="))],
    allow: [...(h.env ?? []), ...Object.keys(h.vars ?? {}), ...opt.env.map((pair) => pair.split("=")[0]), "NO_BROWSER", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "no_proxy", "NO_PROXY", "all_proxy", "ALL_PROXY"],
  }),
];

const began = performance.now();
child = spawn(`${spike}/bin/ai-jail`, [...jail, "--", ...(opt.driver ? embedded : acpx)], {
  cwd: at("neutral"),
  env: { ...process.env, PATH: `${node}/bin:${process.env.PATH}`, ...(go ? { [go.key]: goKey() } : {}) },
  stdio: ["ignore", "pipe", fs.openSync(at("out/stderr.txt"), "w")],
});
const lines = [];
for await (const line of createInterface({ input: child.stdout })) lines.push({ ms: Math.round(performance.now() - began), line });
const exit = child.exitCode ?? (await new Promise((done) => child.on("exit", done)));
const ms = Math.round(performance.now() - began);

const after = fs.readdirSync(state, { recursive: true }).length;
fs.writeFileSync(at("out/events.jsonl"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
fs.writeFileSync(at("out/run.json"), JSON.stringify({ harness, case: name, prompt: c.prompt, model: opt.model, effort: opt.effort, option: opt.option, env: opt.env, backend: opt.backend, policy, hosts, exit, ms, jail, stateFilesAfter: after }, null, 2));

const events = [];
let notJson = 0;
for (const { ms: when, line } of lines) {
  try {
    events.push({ ms: when, ...JSON.parse(line) });
  } catch {
    notJson += 1;
  }
}
const updates = events.filter((e) => e.method === "session/update").map((e) => ({ ms: e.ms, ...e.params.update }));
const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content?.text ?? "").join("");
const kinds = {};
for (const u of updates) kinds[u.sessionUpdate] = (kinds[u.sessionUpdate] ?? 0) + 1;
const egress = fs.existsSync(at("out/egress.jsonl"))
  ? fs.readFileSync(at("out/egress.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
console.log(JSON.stringify({
  out: at("out"), ...(opt.driver ? { facts: events } : {}), exit, ms, lines: lines.length, notJson, kinds,
  firstChunkMs: updates.find((u) => /_chunk$/.test(u.sessionUpdate) && u.sessionUpdate !== "user_message_chunk")?.ms,
  usage: [...updates.filter((u) => u.sessionUpdate === "usage_update").slice(-1), ...events.filter((e) => e.result?.usage || e.result?._meta).map((e) => e.result)],
  permissions: events.filter((e) => e.method === "session/request_permission").map((e) => e.params.toolCall?.title),
  errors: events.filter((e) => e.error).map((e) => e.error),
  text: text.slice(0, 600),
  changed: git("status", "--short"),
  egress: [...new Set(egress.map((e) => JSON.stringify([e.host ?? e.target, e.decision ?? e.verdict ?? e.outcome ?? e.action])))],
  stateFilesAfter: after,
  stderr: fs.readFileSync(at("out/stderr.txt"), "utf8").slice(-900),
}, null, 1));
