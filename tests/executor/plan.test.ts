import assert from "node:assert/strict";
import { after, test } from "node:test";
import { readPlanUsage } from "../../src/executor/plan.ts";

const name = "ESTAFETA_TEST_KEY";
process.env[name] = "key-of-go";
after(() => {
  delete process.env[name];
});

const go = "https://opencode.ai/inference/go";
const at = "2026-12-22T00:00:00.000Z";
const window = (
  percent: unknown,
  status: unknown = "ok",
  resetsAt: unknown = at,
) => ({
  status,
  percent,
  resetsAt,
});
const usage = (
  ...[rolling, weekly = window(1), monthly = window(1)]: unknown[]
) => ({
  usage: { rolling, weekly, monthly },
});
/** What estafeta reads from this answer, and the requests that it made. */
async function read(
  body: unknown,
  { url = `${go}/openai/v1`, status = 200, keyEnv = name } = {},
) {
  const calls: [string, RequestInit][] = [];
  const get = (async (address: string, init: RequestInit) => {
    calls.push([address, init]);
    if (body instanceof Error) throw body;
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status },
    );
  }) as typeof fetch;
  const found = await readPlanUsage(
    { endpoint: { url, keyEnv, headers: {} } },
    get,
  );
  return { found, calls };
}

test("the usage of OpenCode Go is read with the key of the backend", async () => {
  const { found, calls } = await read(usage(window(30)));
  const time = Date.parse(at);
  assert.deepEqual(found, {
    reached: false,
    below: true,
    resetsAt: [time, time, time],
  });
  assert.equal(calls[0]?.[0], `${go}/v1/usage`);
  assert.deepEqual(calls[0]?.[1].headers, {
    authorization: "Bearer key-of-go",
  });
  assert.equal(calls[0]?.[1].redirect, "error");
});

test("one window at its limit is enough", async () => {
  for (const full of [window(100), window(99, "rate-limited")]) {
    const { found } = await read(usage(window(1), window(1), full));
    assert.equal(found?.reached, true);
    assert.equal(found?.below, false);
  }
});

test("a status that nobody knows does not say that the plan is below its limit", async () => {
  const { found } = await read(usage(window(1, "paused")));
  assert.equal(found?.reached, false);
  assert.equal(found?.below, false);
});

test("an answer that cannot be read is an unknown usage", async () => {
  const bodies = [
    new Error("offline"),
    "<html>",
    null,
    {},
    { usage: null },
    { usage: { rolling: window(1), weekly: window(1) } },
    usage(window("1")),
    usage(window(1, 5)),
    usage(window(1, "ok", "soon")),
  ];
  for (const body of bodies)
    assert.equal((await read(body)).found, undefined, JSON.stringify(body));
  const denied = await read(usage(window(1)), { status: 401 });
  assert.equal(denied.found, undefined);
});

test("no other service gets a request or the key", async () => {
  for (const url of [
    "https://api.example/v1",
    "https://opencode.ai/inference/gone",
    "https://opencode.ai.example/inference/go",
  ])
    assert.equal((await read(usage(window(1)), { url })).calls.length, 0, url);
  const { calls } = await read(usage(window(1)), {
    keyEnv: "ESTAFETA_NOT_SET",
  });
  assert.equal(calls.length, 0);
  assert.equal(await readPlanUsage({}), undefined);
});

test("a window that says it is limited is enough, whatever else is odd", async () => {
  for (const odd of [
    usage(window(100, "rate-limited", null)),
    usage(window(undefined, "rate-limited")),
    { usage: { rolling: null, weekly: window(1, "rate-limited") } },
  ])
    assert.equal((await read(odd)).found?.reached, true);
});

test("the address of the backend is compared as it is sent", async () => {
  const { calls } = await read(usage(window(1)), { url: `${go}/../zen` });
  assert.equal(calls.length, 0);
});
