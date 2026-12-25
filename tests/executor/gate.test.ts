import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { validateConfig } from "../../src/config/config.ts";
import { resolveProfile } from "../../src/config/resolve.ts";
import { contextOf, Gate, type GateOptions } from "../../src/executor/gate.ts";
import type { PlanUsage } from "../../src/executor/plan.ts";
import type { SessionKind } from "../../src/generated/schemas.ts";
import { readTrace } from "../../src/telemetry/reader.ts";
import { Recorder } from "../../src/telemetry/recorder.ts";

let dir: string;
let app: string;
let runs = 0;
const saved = { ...process.env };

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  for (const name of Object.keys(process.env))
    if (name.startsWith("GIT_")) delete process.env[name];
  process.env.HOME = dir;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  app = join(dir, "app");
  mkdirSync(join(app, "vendor", "lib"), { recursive: true });
  for (const path of [app, join(app, "vendor", "lib")])
    execFileSync("git", ["init", "-q"], { cwd: path });
});
after(() => {
  for (const name of Object.keys(process.env))
    if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  rmSync(dir, { recursive: true, force: true });
});

const backend = (
  provider: string,
  billing: string,
  overflow?: string,
  key = "ESTAFETA_TEST_KEY",
) => ({
  provider,
  base_url: "https://a.example",
  billing,
  key_env: key,
  protocols: { "openai-responses": "" },
  ...(overflow && { overflow }),
});
const config = (privacy = {}) =>
  validateConfig({
    version: 1,
    backends: {
      free: backend("local", "free"),
      paid: backend("acme", "metered"),
      plan: backend("acme", "flat", "refuse"),
      other: backend("acme", "flat", "refuse", "ESTAFETA_OTHER_KEY"),
      // the same account as plan
      twin: backend("acme", "flat", "refuse"),
      open: backend("acme", "flat"),
      spends: backend("acme", "flat", "metered"),
    },
    profiles: Object.fromEntries(
      ["free", "paid", "plan", "other", "twin", "open", "spends"].map(
        (name) => [
          name,
          { harness: "codex", model: "m", backend: name, effort: "low" },
        ],
      ),
    ),
    privacy,
  });
const hour = 3_600_000;
const below = (resetsAt = hour): PlanUsage => ({
  reached: false,
  below: true,
  resetsAt: [resetsAt, 9 * hour],
});
const reached: PlanUsage = { reached: true, below: false, resetsAt: [hour] };

function start(options: Partial<GateOptions> = {}, privacy = {}) {
  const all = config(privacy);
  const recorder = new Recorder({
    runId: `run-${++runs}`,
    directory: join(dir, "traces"),
    context: {
      "estafeta.contract.id": "c",
      "estafeta.contract.kind": "locate",
      "estafeta.profile": "free",
      "gen_ai.agent.name": "codex",
      "estafeta.backend": "free",
      "estafeta.billing": "free",
      "gen_ai.request.model": "m",
      "estafeta.version.estafeta": "0.0.0",
    },
  });
  const gate = new Gate({
    config: all,
    contract: { cwd: app, history: false },
    allowMetered: false,
    recorder,
    readUsage: async () => undefined,
    now: () => 0,
    ...options,
  });
  const session = (name: string, kind: SessionKind = "locate") =>
    resolveProfile(all, name, kind);
  return { gate, recorder, session };
}
const roles = [
  ["first", "locate"],
  ["fallback", "implement"],
  ["review", "review"],
] as const;

test("a metered session needs the authorization of the caller in every role", async () => {
  for (const [role, kind] of roles)
    for (const name of ["paid", "open", "spends"]) {
      const { gate, recorder, session } = start();
      const round = recorder.run.child("round");
      const refusal = await gate.refuse(session(name, kind), role, round);
      assert.equal(refusal?.code, "metered_not_authorized", `${role} ${name}`);
      assert.match(refusal?.message ?? "", new RegExp(`profile ${name} `));
      const code = refusal?.code as string;
      const summary = recorder.finish({ status: "refused", errorCode: code });
      assert.equal(
        summary.reliability.fallbacks_refused,
        role === "fallback" ? 1 : 0,
      );
      const spans = readTrace(recorder.file).filter(
        (line) => line.type === "span" && line.name === "session_open",
      );
      assert.equal(spans.length, 1);
      const [span] = spans;
      assert.ok(span?.type === "span");
      assert.equal(span.status, "error");
      assert.equal(span.error_code, code);
      assert.equal(span.context?.["estafeta.profile"], name);
      assert.equal(span.context?.["estafeta.backend"], name);
    }
});

test("an authorized session, a free one and a plan that stops at its limit may open", async () => {
  const { gate, session, recorder } = start();
  for (const name of ["free", "plan"])
    assert.equal(await gate.refuse(session(name), "first"), undefined, name);
  const allowed = start({ allowMetered: true });
  for (const name of ["paid", "open", "spends"])
    assert.equal(await allowed.gate.refuse(session(name), "first"), undefined);
  // only true is an authorization
  const odd = start({ allowMetered: "false" as unknown as boolean });
  assert.ok(await odd.gate.refuse(session("paid"), "first"));
  recorder.finish({ status: "succeeded" });
  const lines = readTrace(recorder.file);
  assert.ok(
    !lines.some((line) => "name" in line && line.name === "session_open"),
  );
});

test("a provider that a rule forbids is refused in every role", async () => {
  const rules = {
    workspace: { paths: ["~/app"], deny: ["acme"] },
    // only the nested repository has this rule
    nested: { paths: ["~/app/vendor/lib"], allow: ["local"] },
  };
  for (const [rule, content] of Object.entries(rules))
    for (const [role, kind] of roles) {
      const { gate, session } = start(
        { allowMetered: true },
        { [rule]: content },
      );
      const refusal = await gate.refuse(session("paid", kind), role);
      assert.equal(refusal?.code, "provider_forbidden", `${rule} ${role}`);
      assert.match(refusal?.message ?? "", new RegExp(`privacy\\.${rule} `));
      assert.equal(await gate.refuse(session("free", kind), role), undefined);
    }
});

test("a rule for the remote of a nested repository alone is enough", async () => {
  const lib = join(app, "vendor", "lib");
  const remote = ["remote", "add", "origin", "https://github.com/acme/lib"];
  execFileSync("git", remote, { cwd: lib });
  const rules = { r: { remotes: ["github.com/acme/*"], deny: ["acme"] } };
  try {
    const { gate, session } = start({}, rules);
    const refusal = await gate.refuse(session("plan"), "first");
    assert.equal(refusal?.code, "provider_forbidden");
    assert.match(refusal?.message ?? "", /\(in .*vendor\/lib\)$/);
    const contract = { cwd: app, history: false, deny: ["vendor"] };
    const hidden = start({ contract }, rules);
    assert.equal(await hidden.gate.refuse(session("plan"), "first"), undefined);
  } finally {
    execFileSync("git", ["remote", "remove", "origin"], { cwd: lib });
  }
});

test("nothing opens when git cannot read a repository", async () => {
  const cwd = join(dir, "broken");
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".git"), "gitdir: /nowhere\n");
  const { gate, session } = start({ contract: { cwd, history: false } });
  const refusal = await gate.refuse(session("free"), "first");
  assert.equal(refusal?.code, "repository_unreadable");
});

test("a plan at its limit does not start, also with authorization", async () => {
  const asked: string[] = [];
  const { gate, session } = start({
    allowMetered: true,
    readUsage: async ({ name }) => {
      asked.push(name);
      return name === "plan" ? reached : undefined;
    },
  });
  const refusal = await gate.refuse(session("plan"), "first");
  assert.equal(refusal?.code, "limit_reached");
  // a limit that nobody can read does not stop the session
  assert.equal(await gate.refuse(session("open"), "fallback"), undefined);
  assert.equal(await gate.refuse(session("paid"), "review"), undefined);
  assert.deepEqual(asked, ["plan", "open"]);
});

test("a refused session asks nobody for its usage", async () => {
  const { gate, session } = start({
    readUsage: () => assert.fail("asked"),
  });
  assert.ok(await gate.refuse(session("open"), "first"));
});

/** The answer after these readings of each plan, in the order of the sessions. */
async function stayed(
  readings: Record<string, (PlanUsage | undefined)[]>,
  names = Object.keys(readings),
  now = 0,
) {
  const { gate, session } = start({
    allowMetered: true,
    now: () => now,
    readUsage: async ({ name }) => readings[name]?.shift(),
  });
  for (const name of names) await gate.refuse(session(name), "first");
  return gate.planStayedBelowLimit();
}

test("a plan stayed below its limit only when both readings say so", async () => {
  assert.equal(await stayed({ plan: [below(), below()] }), true);
  assert.equal(await stayed({ plan: [below(), reached] }), false);
  assert.equal(await stayed({ plan: [below(), undefined] }), false);
  assert.equal(await stayed({ plan: [undefined, below()] }), false);
  const odd = { ...below(), below: false };
  assert.equal(await stayed({ plan: [odd, below()] }), false);
  assert.equal(await stayed({ plan: [below(), odd] }), false);
});

test("a plan that the gate once saw at its limit did not stay below it", async () => {
  const twice = ["plan", "plan"];
  const odd = { ...below(), below: false };
  assert.equal(
    await stayed({ plan: [below(), below(), below()] }, twice),
    true,
  );
  for (const middle of [reached, undefined, odd])
    assert.equal(
      await stayed({ plan: [below(), middle, below()] }, twice),
      false,
    );
});

test("a reading before the last session is not forgotten", async () => {
  const names = ["plan", "plan", "plan"];
  const readings = [below(), undefined, below(), below()];
  assert.equal(await stayed({ plan: readings }, names), false);
});

test("two backends with the same key are one plan", async () => {
  const names = ["plan", "twin"];
  const good = () => [below(), below()];
  assert.equal(await stayed({ plan: good(), twin: good() }, names), true);
  assert.equal(await stayed({ plan: good(), twin: [reached] }, names), false);
});

test("a tool in one of the repositories is refused", async () => {
  // a linked worktree in another repository, whose main one has the tool
  const main = join(dir, "main");
  mkdirSync(main);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd });
  git(main, "init", "-q");
  const user = ["-c", "user.name=t", "-c", "user.email=t@e"];
  git(main, ...user, "commit", "-q", "--allow-empty", "-m", "x");
  git(main, "worktree", "add", "-q", join(app, "vendor", "tree"));
  try {
    const { gate, session } = start();
    const open = session("free");
    for (const tool of [join(app, "vendor", "lib"), main]) {
      const sandbox = { ...open.sandbox, tools: [tool] };
      const refusal = await gate.refuse({ ...open, sandbox }, "first");
      assert.equal(refusal?.code, "tool_in_repository", tool);
    }
  } finally {
    git(main, "worktree", "remove", join(app, "vendor", "tree"));
  }
});

test("a window that was reset during the run hides what happened before", async () => {
  const reset = () => ({ plan: [below(), below(6 * hour)] });
  assert.equal(await stayed(reset(), ["plan"], hour - 1), true);
  assert.equal(await stayed(reset(), ["plan"], hour), false);
  // the first reading counts, not the one of a later session
  const twice = { plan: [below(), below(6 * hour), below(6 * hour)] };
  assert.equal(await stayed(twice, ["plan", "plan"], 2 * hour), false);
});

test("every flat plan of the run counts, and no other session does", async () => {
  const good = () => [below(), below()];
  assert.equal(await stayed({ plan: good(), other: good() }), true);
  assert.equal(await stayed({ plan: good(), other: [below()] }), false);
  assert.equal(await stayed({ plan: good() }, ["plan", "paid", "free"]), true);
  assert.equal(await stayed({}, ["paid"]), false);
  // a plan that was refused did no work in this run
  assert.equal(await stayed({ plan: good(), other: [reached] }), true);
});

test("the context of a session has what a trace groups by", () => {
  const { session } = start();
  assert.deepEqual(contextOf(session("plan")), {
    "estafeta.profile": "plan",
    "gen_ai.agent.name": "codex",
    "estafeta.backend": "plan",
    "estafeta.billing": "flat",
    "gen_ai.provider.name": "acme",
    "gen_ai.request.model": "m",
    "gen_ai.request.reasoning.level": "low",
  });
});
