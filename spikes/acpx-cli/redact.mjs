// Turns recorded runs into samples that can be committed. Usage: node redact.mjs <run dir>/out <sample.jsonl>
// Keeps the arrival time in ms, usage, tool calls and the synthetic text. Drops account data, quotas and long catalogues.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [out, target] = process.argv.slice(2);
const run = path.dirname(path.resolve(out));
const drop = new Set(["_auth/status_update", "auth/status_update", "quota/status_update"]);
const ids = new Map();
const clean = (value, key) => {
  if (Array.isArray(value)) return value.map((v) => clean(v));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "_claude/rateLimit" && k !== "tier").map(([k, v]) => [k, clean(v, k)]));
  if (typeof value !== "string") return value;
  if (/^(sessionId|threadId|turnId|messageId|uuid)$/i.test(key ?? "")) {
    if (!ids.has(value)) ids.set(value, `id-${ids.size + 1}`);
    return ids.get(value);
  }
  return value.replaceAll(`${run}/ws`, "/workspace").replaceAll(run, "/run").replaceAll(os.homedir(), "/home/user").replaceAll(os.userInfo().username, "user");
};
const meta = JSON.parse(fs.readFileSync(`${out}/run.json`, "utf8"));
const lines = [{ harness: meta.harness, case: meta.case, model: meta.model, effort: meta.effort, option: meta.option, env: meta.env, backend: meta.backend, policy: meta.policy, prompt: meta.prompt, exit: meta.exit, ms: meta.ms }];
for (const raw of fs.readFileSync(`${out}/events.jsonl`, "utf8").split("\n").filter(Boolean)) {
  const { ms, line } = JSON.parse(raw);
  const event = JSON.parse(line);
  if (drop.has(event.method)) continue;
  const update = event.params?.update;
  if (update?.sessionUpdate === "available_commands_update") update.availableCommands = [];
  for (const o of [event.result, update]) if (o?.configOptions) o.configOptions = o.configOptions.map(({ id, category, currentValue }) => ({ id, category, currentValue }));
  if (event.result?.models) event.result.models = { currentModelId: event.result.models.currentModelId };
  lines.push({ ms, event: clean(event) });
}
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
