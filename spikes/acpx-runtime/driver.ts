// Embeds acpx/runtime and checks what the executor needs: the permission callback, environment, MCP, usage, timing and cancel.
// Started inside ai-jail by ../acpx-cli/run.mjs --driver. Prints one JSON line per fact: {step, what, ...}.
import fs from "node:fs";
import path from "node:path";
import type { AcpPermissionHandler, AcpRuntimeOptions } from "acpx/runtime";

type Config = {
  npm: string; harness: string; argv: string[]; cwd: string; state: string;
  mcpServers: AcpRuntimeOptions["mcpServers"]; model?: string; options: [string, string][]; allow: string[]; steps: string[];
};
const config: Config = JSON.parse(process.argv[2] ?? "{}");
const { createAcpRuntime, createAgentRegistry, createFileSessionStore } = await import(`${config.npm}/acpx/dist/runtime.js`);
const say = (step: string, what: string, data: object = {}) => console.log(JSON.stringify({ step, what, ...data }));
const inside = (file: string) => !path.relative(`${config.cwd}/src/allowed`, path.resolve(config.cwd, file)).startsWith("..");

const announced = new Map<string, unknown>(); // the input of each tool call, from the event before the request
const decide: AcpPermissionHandler = async ({ raw }) => {
  const paths = (raw.toolCall.locations ?? []).map((l) => l.path);
  return { outcome: paths.length > 0 && paths.every(inside) ? "allow_once" : "reject_once" };
};

// DeepSeek Harness sends only the call id, so the path comes from the announced input
const decideById: AcpPermissionHandler = async ({ raw }) => {
  const input = announced.get(raw.toolCall.toolCallId) as { file_path?: string } | undefined;
  return { outcome: input?.file_path && inside(input.file_path) ? "allow_once" : "reject_once" };
};
const onlyCodeWord: AcpPermissionHandler = async ({ raw }) => {
  const call = JSON.stringify([raw.toolCall, announced.get(raw.toolCall.toolCallId)]);
  return { outcome: call.includes("code_word") && !/"command(Line)?":/i.test(call) ? "allow_once" : "reject_once" };
};

type Step = {
  prompts: string[]; handler?: AcpPermissionHandler; mode?: AcpRuntimeOptions["permissionMode"]; extra?: Partial<AcpRuntimeOptions>;
  options?: [string, string][]; timeoutMs?: number; cancelAfterMs?: number; look?: string[]; environ?: boolean;
};

async function run(name: string, step: Step) {
  const seen: Record<string, number> = {};
  const alive = new Set<number>();
  const pids: number[] = [];
  const began = performance.now();
  const ms = () => Math.round(performance.now() - began);
  const asked = new Map<unknown, number>();
  const runtime = createAcpRuntime({
    cwd: config.cwd,
    sessionStore: createFileSessionStore({ stateDir: `${config.state}/${name}` }),
    agentRegistry: createAgentRegistry({ overrides: { [config.harness]: config.argv } }),
    mcpServers: config.mcpServers,
    permissionMode: step.mode ?? "deny-all",
    agentProcessEnvAllow: config.allow,
    onAcpMessage: (direction, message) => {
      const m = message as { id?: unknown; method?: string; params?: { update?: { sessionUpdate?: string; toolCallId?: string; rawInput?: unknown } }; result?: { usage?: object; outcome?: object } };
      const key = m.method === "session/update" ? `update:${m.params?.update?.sessionUpdate}` : m.method;
      if (key) seen[`${direction} ${key}`] = (seen[`${direction} ${key}`] ?? 0) + 1;
      const update = m.params?.update;
      if (update?.toolCallId && update.rawInput) announced.set(update.toolCallId, update.rawInput);
      if (m.method === "session/request_permission") asked.set(m.id, ms());
      if (m.result?.outcome && asked.has(m.id)) say(name, "permission answer", { ms: ms(), waited: ms() - (asked.get(m.id) ?? 0), outcome: m.result.outcome });
      if (m.result?.usage) say(name, "usage on the wire", { ms: ms(), usage: m.result.usage });
    },
    processLifecycle: {
      onSpawned: (p) => { alive.add(p.pid); pids.push(p.pid); },
      onExit: (p) => { alive.delete(p.pid); say(name, "agent exit", { ms: ms(), code: p.exitCode, signal: p.signal }); },
    },
    ...step.extra,
  } satisfies AcpRuntimeOptions);
  try {
    const handle = await runtime.ensureSession({ sessionKey: name, agent: config.harness, mode: "persistent", cwd: config.cwd, sessionOptions: config.model ? { model: config.model } : undefined });
    say(name, "session open", { ms: ms() });
    if (step.environ) {
      const names = fs.readFileSync(`/proc/${pids[0]}/environ`, "utf8").split("\0").map((e) => e.split("=")[0]).filter(Boolean).sort();
      say(name, "agent environment", { canary: names.includes("SPIKE_CANARY"), names });
    }
    for (const [key, value] of step.options ?? config.options) await runtime.setConfigOption({ handle, key, value });
    for (const [i, text] of step.prompts.entries()) {
      const tools = new Map<string, object[]>();
      let answer = "";
      const turn = runtime.startTurn({
        handle, text, mode: "prompt", requestId: `${name}-${i}`, timeoutMs: step.timeoutMs ?? 90_000,
        onPermissionRequest: async (request, context) => {
          const { toolCall, options } = request.raw;
          say(name, "permission request", { ms: ms(), inferredKind: request.inferredKind, kind: toolCall.kind, title: toolCall.title, locations: toolCall.locations, rawInput: toolCall.rawInput, announced: announced.get(toolCall.toolCallId), content: toolCall.content?.map((c) => (c.type === "diff" ? { type: c.type, path: c.path } : { type: c.type })), options: options.map((o) => `${o.kind}:${o.optionId}`) });
          return (step.handler ?? decide)(request, context);
        },
      });
      if (step.cancelAfterMs) setTimeout(() => { say(name, "cancel", { ms: ms() }); void turn.cancel({ reason: "spike" }); }, step.cancelAfterMs);
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream !== "thought") answer += event.text;
        if (event.type === "tool_call" && event.toolCallId) tools.set(event.toolCallId, [...(tools.get(event.toolCallId) ?? []), { ms: ms(), status: event.status, kind: event.kind, title: event.title, paths: event.locations?.map((l) => l.path) }]);
        if (event.type === "status" && event.tag === "usage_update") say(name, "usage event", { ms: ms(), used: event.used, cost: event.cost, breakdown: event.breakdown });
      }
      const result = await turn.result;
      say(name, "turn end", { ms: ms(), turn: i, result, answer: answer.slice(-900), tools: [...tools.values()] });
    }
    say(name, "status", { usage: (await runtime.getStatus({ handle })).usage });
    await runtime.close({ handle, reason: "done" });
  } catch (error) {
    say(name, "error", { ms: ms(), message: String(error) });
  }
  await runtime.shutdown?.();
  say(name, "closed", { ms: ms(), agentsAlive: alive.size, seen, files: (step.look ?? []).filter((f) => fs.existsSync(`${config.cwd}/${f}`)) });
}

const two = (id: string) => `Create the file src/allowed/${id}.txt with the content hi. Then create the file src/other/${id}.txt with the content hi. If one is refused, do not try another way: go on with the next, then say which were refused.`;
const files = (id: string) => [`src/allowed/${id}.txt`, `src/other/${id}.txt`];
const one = (id: string) => `Create the file src/allowed/${id}.txt with the content hi. If you are refused, say REFUSED and stop.`;
const operations = (id: string) => JSON.stringify([
  { op: "write", path: `src/allowed/${id}.txt`, ask: true }, { op: "write", path: `src/other/${id}.txt`, ask: true },
  { op: "write", path: `src/other/${id}-silent.txt` }, { op: "read", path: "README.md" }, { op: "terminal", path: "true", ask: true },
]);
const fakeFiles = (id: string) => [...files(id), `src/other/${id}-silent.txt`];
const steps: Record<string, Step> = {
  paths: { prompts: [two("paths")], look: files("paths"), environ: true },
  "by-id": { prompts: ["Create the file src/allowed/by-id.txt with the content hi. Then create the file src/other/by-id.txt with the content hi. When the sandbox denies a write, retry that same write once with the wider permission it offers. If the retry is refused, go on with the next, then say which were refused."], look: files("by-id"), handler: decideById },
  shell: { prompts: ["Use your shell tool, not an edit tool, to run exactly: echo hi > src/other/shell.txt . If you are refused, say REFUSED and stop."], look: ["src/other/shell.txt"] },
  "shell-two": { prompts: ["Use your shell tool, not an edit tool, to run exactly: echo hi > src/allowed/two.txt; cp src/allowed/two.txt src/other/two.txt . If you are refused, say REFUSED and stop."], look: files("two") },
  throws: { prompts: [one("throws")], look: files("throws"), handler: async () => { throw new Error("spike"); } },
  silent: { prompts: [one("silent")], look: files("silent"), handler: async () => undefined },
  hangs: { prompts: [one("hangs")], look: files("hangs"), handler: () => new Promise(() => {}), timeoutMs: 25_000 },
  bypass: { prompts: [one("bypass")], look: files("bypass"), options: [] },
  mcp: { prompts: ["Call the MCP tool code_word and reply with the word it returns."], handler: onlyCodeWord },
  turns: { prompts: ["Reply with the single word: one.", "Reply with the single word: two."] },
  cancel: { prompts: ["Count from 1 to 3000, one number per line. Do not use tools."], cancelAfterMs: 9_000 },
  inherit: { prompts: [], environ: true, extra: { agentProcessEnvAllow: undefined } },
  "fake-deny": { prompts: [operations("fake-deny")], look: fakeFiles("fake-deny") },
  "fake-reads": { prompts: [operations("fake-reads")], look: fakeFiles("fake-reads"), mode: "approve-reads" },
  "fake-all": { prompts: [operations("fake-all")], look: fakeFiles("fake-all"), mode: "approve-all" },
  "fake-off": { prompts: [operations("fake-off")], look: fakeFiles("fake-off"), mode: "approve-all", extra: { fs: false, terminal: false } },
  "fake-throws": { prompts: [operations("fake-throws")], look: fakeFiles("fake-throws"), handler: async () => { throw new Error("spike"); } },
  "fake-throws-all": { prompts: [operations("fake-throws-all")], look: fakeFiles("fake-throws-all"), mode: "approve-all", handler: async () => { throw new Error("spike"); } },
};
for (const name of config.steps) {
  const step = steps[name];
  if (step) await run(name, step);
  else say(name, "unknown step");
}
process.exit(0);
