// Checks how a harness lists and activates skills. Started inside ai-jail by ../acpx-cli/run.mjs --driver. Prints one JSON line per fact.
import fs from "node:fs";
import type { AcpRuntimeOptions } from "acpx/runtime";

type Config = {
  npm: string; harness: string; argv: string[]; cwd: string; state: string;
  model?: string; options: [string, string][]; allow: string[]; steps: string[];
};
const config: Config = JSON.parse(process.argv[2] ?? "{}");
const { createAcpRuntime, createAgentRegistry, createFileSessionStore } = await import(`${config.npm}/acpx/dist/runtime.js`);
const say = (step: string, what: string, data: object = {}) => console.log(JSON.stringify({ step, what, ...data }));

async function run(name: string, prompts: string[]) {
  let usage: object | undefined;
  let commands: string[] = [];
  const runtime = createAcpRuntime({
    cwd: config.cwd,
    sessionStore: createFileSessionStore({ stateDir: `${config.state}/${name.replace(/\W/g, "_")}` }),
    agentRegistry: createAgentRegistry({ overrides: { [config.harness]: config.argv } }),
    permissionMode: "deny-all",
    agentProcessEnvAllow: config.allow,
    onAcpMessage: (_, message) => {
      const m = message as { params?: { update?: { sessionUpdate?: string; availableCommands?: { name: string }[] } }; result?: { usage?: object } };
      if (m.params?.update?.sessionUpdate === "available_commands_update") commands = (m.params.update.availableCommands ?? []).map((c) => c.name);
      if (m.result?.usage) usage = m.result.usage;
    },
  } satisfies AcpRuntimeOptions);
  try {
    const handle = await runtime.ensureSession({ sessionKey: name, agent: config.harness, mode: "persistent", cwd: config.cwd, sessionOptions: config.model ? { model: config.model } : undefined });
    for (const [key, value] of config.options) await runtime.setConfigOption({ handle, key, value });
    for (const [i, text] of prompts.entries()) {
      let answer = "";
      let context: number | undefined;
      const tools = new Set<string>();
      usage = undefined;
      // allows every request, shell commands included: throwaway workspace, own prompts and skills only
      const turn = runtime.startTurn({ handle, text, mode: "prompt", requestId: `${name}-${i}`, timeoutMs: 90_000, onPermissionRequest: async () => ({ outcome: "allow_once" }) });
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream !== "thought") answer += event.text;
        if (event.type === "tool_call") tools.add(`${event.kind}: ${event.title}`);
        if (event.type === "status" && event.tag === "usage_update") context = event.used;
      }
      const { status } = await turn.result;
      say(name, "turn", { turn: i, status, answer: answer.slice(-700), length: answer.length, markers: answer.match(/MARKER-\w+/g) ?? [], tools: [...tools], context, usage });
    }
    say(name, "commands", { spike: commands.filter((c) => c.includes("spike") || c.includes("ponytail")), count: commands.length });
    await runtime.close({ handle, reason: "done" });
  } catch (error) {
    say(name, "error", { message: String(error) });
  }
  await runtime.shutdown?.();
}

const skill = fs.readFileSync(new URL("home/spike-home/SKILL.md", import.meta.url), "utf8").replace(/^---[\s\S]*?---\s*/, "");
const sums = ["What is 2+2? Answer with the number.", "What is 3+3? Answer with the number."];
const coding = [
  "Write a TypeScript function that returns the unique values of an array of numbers. Do not use tools: answer with the code.",
  "Now write one that groups an array of { city, name } by city. Do not use tools: answer with the code.",
];
const steps: Record<string, string[]> = {
  coding,
  "coding-ponytail": [`/ponytail ${coding[0]}`, coding[1] ?? ""],
  list: ["List the exact names of all skills available to you, one per line, names only. Do not load any."],
  auto: sums,
  "auto-planted": ["What is 2*3? Answer with the number."],
  inline: [`<skill name="spike-home">\n${skill}</skill>\n\n${sums[0]}`, sums[1] ?? ""],
};
for (const sigil of ["/", "$", "@"]) {
  steps[`native${sigil}`] = [`${sigil}spike-home ${sums[0]}`, sums[1] ?? ""];
  steps[`planted${sigil}`] = [`${sigil}spike-planted ${sums[0]}`];
  steps[`middle${sigil}`] = [`${sums[0]} ${sigil}spike-quiet`];
  steps[`quiet${sigil}`] = [`${sigil}spike-quiet ${sums[0]}`, sums[1] ?? ""]; // its description never matches, so only the name can load it
}
for (const name of config.steps) await run(name, steps[name] ?? []);
process.exit(0);
