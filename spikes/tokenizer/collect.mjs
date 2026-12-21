// Turns recorded runs into samples. Usage: node collect.mjs <model name> <prompt name>=<run dir>/out ... >> samples.jsonl
import fs from "node:fs";

const [model, ...runs] = process.argv.slice(2);
for (const pair of runs) {
  const [prompt, dir] = pair.split("=");
  const events = fs.readFileSync(`${dir}/events.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(JSON.parse(l).line));
  const usage = events.findLast((e) => e.result?.usage).result.usage;
  const answer = events.filter((e) => e.params?.update?.sessionUpdate === "agent_message_chunk").map((e) => e.params.update.content?.text ?? "").join("");
  console.log(JSON.stringify({ model, prompt, input: usage.inputTokens, cacheRead: usage.cachedReadTokens ?? 0, cacheWrite: usage.cachedWriteTokens ?? 0, output: usage.outputTokens, reasoning: usage.thoughtTokens ?? null, answer }));
}
