// Records the session logs of DeepSeek Harness against a fake model on this machine: no login and no network.
// Usage: node record.mjs <directory with node_modules/@deepseek-ai/dsh> [<scenario>...]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import zlib from "node:zlib";

const bin = path.resolve(process.argv[2] ?? ".", "node_modules/@deepseek-ai/dsh/lib/bin.js");
const samples = path.join(import.meta.dirname, "samples");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const usage = (input, output, cached, reasoning) => ({
  prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
  prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: reasoning },
});

/** Each scenario: how the fake model answers request number n, and what the client does. */
const scenarios = {
  cancel: {
    answer: (n) =>
      n === 0 ? { tool: ["bash", { command: "cat README.md", description: "read" }], usage: usage(1000, 50, 300, 20) }
      : n === 3 ? { text: "partial ", hang: true }
      : { text: "ready", usage: usage(1100 + n, 10, 1000, 4) },
    client: async ({ prompt, cancel }) => {
      await prompt("read README.md");
      await prompt("again");
      setTimeout(cancel, 1500);
      await prompt("third");
      await prompt("fourth");
    },
  },
  subagent: {
    answer: (n) =>
      n === 0 ? { tool: ["subagent", { description: "sub", prompt: "say ok" }], usage: usage(1000, 50, 300, 20) }
      : n === 2 ? { text: "ok", wait: 900, usage: usage(500, 7, 0, 0) } // the subagent: its start takes longer than the next step of its parent
      : { text: "ready", usage: usage(1100 + n, 10, 1000, 4) },
    client: async ({ prompt }) => {
      await prompt("delegate");
      await prompt("again");
    },
  },
  retry: {
    answer: (n) =>
      n === 0 ? { tool: ["bash", "{broken"], usage: usage(1000, 50, 300, 20) } // the harness asks again
      : { text: "ready", usage: usage(1100, 10, 1000, 4) },
    client: ({ prompt }) => prompt("say ready"),
  },
};

const chosen = process.argv.slice(3);
for (const [name, { answer, client }] of Object.entries(scenarios)) {
  if (chosen.length && !chosen.includes(name)) continue;
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume().on("end", async () => {
      const n = requests++;
      const { tool, text, hang, wait = 0, usage } = answer(n);
      await sleep(wait);
      const send = (part) => response.write(`data: ${JSON.stringify({ id: `c${n}`, object: "chat.completion.chunk", created: 1, model: "deepseek-v4.1-flash", ...part })}\n\n`);
      const delta = (delta, finish_reason = null) => send({ choices: [{ index: 0, delta, finish_reason }] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      delta({ role: "assistant", reasoning_content: "thinking" });
      if (tool) delta({ tool_calls: [{ index: 0, id: `call${n}`, type: "function", function: { name: tool[0], arguments: typeof tool[1] === "string" ? tool[1] : JSON.stringify(tool[1]) } }] });
      else delta({ content: text });
      if (hang) return;
      delta({}, tool ? "tool_calls" : "stop");
      send({ choices: [], usage });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-log-"));
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "README.md"), "# hi\n");
  const profile = path.join(root, ".dsh/profiles/acp");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      fake:
        apiKeyEnv: FAKE_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${server.address().port}/v1
        models:
          - id: deepseek-v4.1-flash
            compat:
              thinkingFormat: deepseek
`);

  const agent = spawn(process.execPath, [bin, "--profile", "acp"], {
    cwd, env: { PATH: process.env.PATH, HOME: root, FAKE_KEY: "none" }, stdio: ["pipe", "pipe", "ignore"],
  });
  const waiting = new Map();
  const write = (message) => agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  createInterface({ input: agent.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method && message.id !== undefined) write({ id: message.id, result: { outcome: { outcome: "selected", optionId: message.params.options?.[0]?.optionId } } });
    else waiting.get(message.id)?.(message.result);
  });
  let id = 0;
  const call = (method, params) => new Promise((done) => {
    waiting.set(++id, done);
    write({ id, method, params });
  });
  await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await call("session/new", { cwd, mcpServers: [] });
  await call("session/set_config_option", { sessionId, configId: "model", value: JSON.stringify(["fake", "deepseek-v4.1-flash"]) });
  await client({
    prompt: (text) => call("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    cancel: () => write({ method: "session/cancel", params: { sessionId } }),
  });
  agent.stdin.end();
  await sleep(1000);
  agent.kill();
  server.closeAllConnections();
  server.close();

  for (const file of fs.globSync(`${root}/.dsh/sessions/*/*/session.v4.jsonl.zstd`)) {
    // each write is a frame of its own, and Node 22 reads only the first one of a buffer
    let rest = fs.readFileSync(file);
    let text = "";
    while (rest.length) {
      const { buffer, engine } = zlib.zstdDecompressSync(rest, { info: true });
      text += buffer;
      rest = rest.subarray(engine.bytesWritten);
    }
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    // the built-in prompt and the tools of the harness are long, and not ours to copy
    for (const { type, data } of lines) {
      if (type === "system/message") data.message.content = [];
      if (type === "request/header") data.header.tools = [];
      if (type === "user/message" && data.source?.kind !== "user") data.content = [];
      if (type === "user/message" || type === "system/message") for (const place of [data, data.message]) if (place?.source?.sections) place.source.sections = [];
    }
    const child = lines[0].parentSession ? "-child" : "";
    fs.writeFileSync(path.join(samples, `${name}${child}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n").replaceAll(root, "")}\n`);
  }
  fs.rmSync(root, { recursive: true, force: true });
}
