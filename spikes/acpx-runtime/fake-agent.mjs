// A scripted ACP agent. It asks for the client operations that real agents may use, so their permission checks can be seen without a model.
// The prompt is a JSON list of operations: {"op":"write|read|terminal","path":"...","ask":true}. It answers with one JSON line per operation.
import path from "node:path";
import { createInterface } from "node:readline";

const waiting = new Map();
let next = 1;
let cwd = process.cwd();
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

async function operation(sessionId, { op, path: file, ask: first }) {
  const target = path.join(cwd, file ?? ".");
  const report = { op, file };
  if (first) {
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `call-${next}`, title: `${op} ${file}`, kind: op === "read" ? "read" : op === "terminal" ? "execute" : "edit", locations: [{ path: target }], rawInput: { path: target } },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
    });
    report.permission = answer.result?.outcome ?? answer.error?.message;
  }
  const reply =
    op === "write" ? await ask("fs/write_text_file", { sessionId, path: target, content: "hi" })
    : op === "read" ? await ask("fs/read_text_file", { sessionId, path: target })
    : await ask("terminal/create", { sessionId, command: "true", args: [], cwd });
  report.client = reply.error ? `refused: ${reply.error.message}` : "done";
  return report;
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (!message.method) {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  } else if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "0" }, authMethods: [] } });
  } else if (message.method === "session/new") {
    cwd = message.params.cwd;
    send({ id: message.id, result: { sessionId: "fake-1" } });
  } else if (message.method === "session/prompt") {
    const { sessionId, prompt } = message.params;
    void (async () => {
      for (const step of JSON.parse(prompt[0].text)) {
        const report = await operation(sessionId, step);
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${JSON.stringify(report)}\n` } } } });
      }
      send({ id: message.id, result: { stopReason: "end_turn" } });
    })();
  } else if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}
