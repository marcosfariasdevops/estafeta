// Runs one harness through the acpx CLI inside ai-jail and records what comes out.
// Usage: node run.mjs <codex|claude|opencode|antigravity|deepseek-harness> <case> [--model <id>] [--effort <level>] [--keep-hosts <h,h>]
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
    timeout: { type: "string", default: "120" },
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
      const secret = execFileSync("opencode", ["auth", "export"], { stdio: ["ignore", "pipe", "ignore"] });
      execFileSync(real("opencode"), ["auth", "import", "--standalone"], { env, input: secret, stdio: ["pipe", "ignore", "pipe"] });
      fs.rmSync(fake, { recursive: true, force: true });
    },
    hosts: ["opencode.ai", "models.dev"],
  },
  antigravity: {
    argv: () => [real("agy"), "acp"],
    ro: () => [real("agy")],
    state: ".gemini",
    login: () => {},
    hosts: ["googleapis.com"],
  },
  "deepseek-harness": {
    argv: () => ["node", `${npm}/@deepseek-ai/dsh/lib/bin.js`, "--profile", "acp"],
    ro: () => [],
    state: ".dsh",
    login: () => {},
    hosts: ["api.deepseek.com"],
    env: ["DEEPSEEK_API_KEY"],
  },
};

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
const h = harnesses[harness];
const c = cases[name];
if (!h || !c) {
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
const git = (...args) => execFileSync("git", ["-C", at("ws"), "-c", "user.name=spike", "-c", "user.email=spike@example.com", ...args]).toString();
git("init", "-q");
git("add", ".");
git("commit", "-qm", "init");

const state = at(`state/${path.basename(h.state)}`);
fs.mkdirSync(state, { mode: 0o700 });
if (!c.noauth) h.login(state);
fs.mkdirSync(at("acpx"));
fs.writeFileSync(at("acpx/config.json"), JSON.stringify({ agents: { [harness]: { argv: h.argv() } } }));
fs.writeFileSync(at("mcp.json"), JSON.stringify({
  mcpServers: c.mcp ? [{ name: "spike", type: "stdio", command: "node", args: [at("mcp-server.mjs")] }] : [],
}));
fs.copyFileSync(new URL("mcp-server.mjs", import.meta.url), at("mcp-server.mjs"));

const node = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const hosts = opt.hosts?.split(",") ?? h.hosts;
const jail = [
  "--clean", "--no-save-config", "--no-status-bar", "--exec",
  "--no-toolchains", "--no-mise", "--no-agent-state", "--no-gpu", "--no-display",
  "--no-network", ...hosts.flatMap((host) => ["--allow-host", host]),
  "--egress-log", at("out/egress.jsonl"), "--run-summary", at("out/summary.json"),
  // every workspace entry on its own: ai-jail ignores a writable map inside a read-only one
  ...fs.readdirSync(at("ws")).filter((e) => e !== "src" && e !== "target").flatMap((e) => ["--map", at(`ws/${e}`)]),
  "--rw-map", at("ws/src"), "--rw-map", `${at("scratch")}:${at("ws/target")}`,
  "--rw-map", `${state}:${home}/${h.state}`, "--rw-map", `${at("acpx")}:${home}/.acpx`,
  "--map", at("mcp.json"), "--map", at("mcp-server.mjs"),
  "--map", node, "--map", `${spike}/npm`, ...h.ro().flatMap((p) => ["--map", p]),
  ...(h.env ?? []).flatMap((name) => ["--env", name]),
  "--env", "NO_BROWSER=1", ...opt.env.flatMap((pair) => ["--env", pair]),
];
const acpx = [
  `${node}/bin/node`, `${npm}/acpx/dist/cli.js`,
  "--cwd", at("ws"), "--format", "json", "--json-strict", "--non-interactive-permissions", "deny",
  "--permission-policy", c.policy ?? read, "--mcp-config", at("mcp.json"), "--timeout", c.timeout ?? opt.timeout,
  ...(opt.model ? ["--model", opt.model] : []),
  harness, "exec", ...(opt.effort ? ["--config-option", `${h.effort ?? "effort"}=${opt.effort}`] : []),
  ...opt.option.flatMap((pair) => ["--config-option", pair]), c.prompt,
];

const began = performance.now();
const child = spawn(`${spike}/bin/ai-jail`, [...jail, "--", ...acpx], {
  cwd: at("neutral"),
  env: { ...process.env, PATH: `${node}/bin:${process.env.PATH}` },
  stdio: ["ignore", "pipe", fs.openSync(at("out/stderr.txt"), "w")],
});
const lines = [];
for await (const line of createInterface({ input: child.stdout })) lines.push({ ms: Math.round(performance.now() - began), line });
const exit = child.exitCode ?? (await new Promise((done) => child.on("exit", done)));
const ms = Math.round(performance.now() - began);

// the login copy must not outlive the run
const after = fs.readdirSync(state, { recursive: true }).length;
fs.rmSync(at("state"), { recursive: true, force: true });
fs.writeFileSync(at("out/events.jsonl"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
fs.writeFileSync(at("out/run.json"), JSON.stringify({ harness, case: name, prompt: c.prompt, model: opt.model, effort: opt.effort, option: opt.option, env: opt.env, hosts, exit, ms, jail, stateFilesAfter: after }, null, 2));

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
  out: at("out"), exit, ms, lines: lines.length, notJson, kinds,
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
