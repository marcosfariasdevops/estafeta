// A stdio MCP server with one tool, to see whether an agent lists and calls it.
import { createInterface } from "node:readline";

const send = (id, result) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "spike", version: "0.0.0" },
    });
  else if (method === "tools/list")
    send(id, {
      tools: [
        {
          name: "code_word",
          description: "Returns today's code word.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  else if (method === "tools/call")
    send(id, { content: [{ type: "text", text: "plover" }] });
  else if (id !== undefined) send(id, {});
}
