// Compares offline token estimators with the usage the harnesses reported. Usage: node estimate.mjs <dir with node_modules and tokenizer.json>
// Input: the reported tokens of a prompt with a known text, minus the same prompt without it. That removes the hidden system prompt.
// Output: the reported tokens without reasoning, against the answer text.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dir = path.resolve(process.argv[2]);
const load = (name) => import(pathToFileURL(createRequire(`${dir}/`).resolve(name)).href);
const here = `${import.meta.dirname}/`;
const prompt = (name) => fs.readFileSync(`${here}prompts/${name}.txt`, "utf8");
const samples = fs.readFileSync(`${here}samples.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const timed = async (make) => {
  const rss = process.memoryUsage().rss;
  const start = performance.now();
  const count = await make();
  count("warm up");
  const loaded = performance.now();
  for (let i = 0; i < 20; i += 1) count(prompt("in-code"));
  return { count, loadMs: Math.round(loaded - start), msPer7kB: +((performance.now() - loaded) / 20).toFixed(1), rssMB: Math.round((process.memoryUsage().rss - rss) / 1e6) };
};
const counters = {
  characters: await timed(() => (text) => [...text].length),
  "characters / 3": await timed(() => (text) => [...text].length / 3),
  "gpt-tokenizer o200k_base": await timed(async () => (await load("gpt-tokenizer/encoding/o200k_base")).countTokens),
  "js-tiktoken o200k_base": await timed(async () => {
    const { Tiktoken } = await load("js-tiktoken/lite");
    const encoder = new Tiktoken((await load("js-tiktoken/ranks/o200k_base")).default);
    return (text) => encoder.encode(text).length;
  }),
  "DeepSeek tokenizer.json": await timed(async () => {
    const library = await load("@huggingface/tokenizers");
    const Tokenizer = library.Tokenizer ?? library.default.Tokenizer;
    const tokenizer = new Tokenizer(JSON.parse(fs.readFileSync(`${dir}/tokenizer.json`, "utf8")), JSON.parse(fs.readFileSync(`${dir}/tokenizer_config.json`, "utf8")));
    return (text) => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
  }),
};
for (const [name, { loadMs, msPer7kB, rssMB }] of Object.entries(counters)) console.log(`load ${name}: ${loadMs} ms, ${rssMB} MB, ${msPer7kB} ms per 7 kB`);

const total = (s) => s.input + s.cacheRead + s.cacheWrite;
const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
const percent = (x) => `${(x * 100).toFixed(1)}%`;
const outputHasReasoning = (model) => !model.startsWith("deepseek"); // OpenCode reports it apart

for (const model of new Set(samples.map((s) => s.model))) {
  const own = samples.filter((s) => s.model === model);
  const bases = own.filter((s) => s.prompt === "in-base").map(total);
  const base = mean(bases);
  console.log(`\n## ${model}: hidden input ${bases.join(" and ")}`);
  const sets = {
    input: own.filter((s) => s.prompt.startsWith("in-") && s.prompt !== "in-base").map((s) => ({ name: s.prompt, real: total(s) - base, text: prompt(s.prompt).slice(prompt("in-base").length) })),
    output: own.filter((s) => s.prompt.startsWith("out-")).map((s) => ({ name: s.prompt, real: s.output - (outputHasReasoning(model) ? (s.reasoning ?? 0) : 0), text: s.answer })),
  };
  for (const [side, items] of Object.entries(sets)) {
    console.log(`${side}: ${items.map((i) => `${i.name.replace(/^(in|out)-/, "")} ${i.real} (${[...i.text].length} chars)`).join(", ")}`);
    if (side === "output") {
      const hidden = own.filter((s) => s.prompt.startsWith("out-") && s.reasoning !== null).map((s) => s.reasoning / (s.output + (outputHasReasoning(model) ? 0 : s.reasoning)));
      console.log(`  reasoning, share of the whole output: ${hidden.length ? hidden.map(percent).join(" ") : "not reported"}`);
    }
    for (const [name, { count }] of Object.entries(counters)) {
      const ratios = items.map((i) => i.real / count(i.text));
      const errors = (factor) => items.map((_, n) => factor(n) / ratios[n] - 1);
      const show = (list) => `mean ${percent(mean(list.map(Math.abs)))}, worst ${percent(list.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a)))}`;
      const raw = name === "characters" ? "" : `as is: ${show(errors(() => 1))}; `;
      // the factor for each text comes from the other texts only
      const scaled = show(errors((n) => mean(ratios.filter((_, i) => i !== n))));
      console.log(`  ${name}: ${raw}factor ${name === "characters" ? `1/${(1 / mean(ratios)).toFixed(2)}` : mean(ratios).toFixed(3)}: ${scaled} [${ratios.map((r) => (name === "characters" ? (1 / r).toFixed(2) : r.toFixed(3))).join(" ")}]`);
    }
  }
}
