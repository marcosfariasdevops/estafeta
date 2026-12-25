import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import type { Config } from "../src/generated/schemas.ts";

const bin = fileURLToPath(new URL("../bin/estafeta.js", import.meta.url));
let top: string;
let home: string;
let file: string;
let count = 0;

before(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-init-")));
});
after(() => rmSync(top, { recursive: true }));

const KEY = "the-value-of-the-key";
const keys = { OPENCODE_API_KEY: KEY, DEEPSEEK_API_KEY: KEY };

function put(path: string, content: string, mode = 0o644): string {
  const target = join(home, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  chmodSync(target, mode);
  return target;
}
const program = (name: string, script: string) =>
  put(
    `bin/${name}`,
    `#!/bin/sh\necho "$0 $*" >> ${home}/calls\n${script}\n`,
    0o755,
  );
function npm(name: string, command: string, version: string) {
  const at = `lib/node_modules/${name}`;
  put(`${at}/package.json`, JSON.stringify({ name, version }));
  symlinkSync(put(`${at}/main.js`, "", 0o755), join(home, "bin", command));
}

/** A computer with Codex on a plan and DeepSeek Harness, and no configuration. */
beforeEach(() => {
  home = join(top, String(++count));
  file = join(home, ".config/estafeta/profiles.toml");
  program(
    "ai-jail",
    `[ "$1" = capabilities ] && echo '{"version":"3.10.1","schema_version":1}'\nexit 0`,
  );
  program("systemd-run", "exit 0");
  npm("acpx", "acpx", "0.27.1");
  npm("@deepseek-ai/dsh", "dsh", "0.3.0-rc.4");
  npm("@agentclientprotocol/codex-acp", "codex-acp", "2.16.1");
  const claims = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 360_000 }),
  ).toString("base64url");
  put(
    ".codex/auth.json",
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: `e30.${claims}.x` },
    }),
  );
});

interface Options {
  env?: Record<string, string>;
  /** Runs it in a terminal, where these lines are typed. */
  typed?: string;
  /** What comes from a pipe instead, while the output stays in the terminal. */
  piped?: string;
}
function estafeta(args: string[], { env = keys, typed, piped }: Options = {}) {
  const program = [process.execPath, bin, ...args];
  const command =
    piped === undefined
      ? program
      : ["/bin/sh", "-c", 'printf "$0" | "$@"', piped, ...program];
  const terminal = [
    "/usr/bin/env",
    "python3",
    "-c",
    "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
  ];
  const [first = "", ...rest] =
    typed === undefined ? command : [...terminal, ...command];
  const run = spawnSync(first, rest, {
    cwd: home,
    encoding: "utf8",
    input: typed ?? "",
    timeout: 30_000,
    env: {
      PATH: `${home}/bin${typed === undefined ? "" : `:${process.env.PATH}`}`,
      HOME: home,
      ...env,
    },
  });
  const all = `${run.stdout}${run.stderr}`;
  assert.ok(!all.includes(KEY), all);
  return { ...run, all };
}
const written = () => parse(readFileSync(file, "utf8")) as unknown as Config;

test("--yes writes profiles that validate, for what is installed", () => {
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 0, run.all);
  assert.equal(estafeta(["validate"]).status, 0);
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes(KEY));
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const { profiles, backends, privacy } = written();
  assert.deepEqual(Object.keys(profiles ?? {}), [
    "codex",
    "deepseek-go",
    "deepseek-api",
  ]);
  // nobody said what happens at the limit of a plan
  assert.equal(backends?.codex?.overflow, "unknown");
  assert.equal(backends?.go?.overflow, "unknown");
  assert.equal(privacy, undefined);
  // the metered one is marked, and only that one
  assert.match(
    text,
    /# Metered: [^\n]*--allow-metered[^\n]*\n\[profiles\.deepseek-api\]/,
  );
  assert.equal(text.match(/# Metered:/g)?.length, 1);

  // it ends with what doctor says about each profile, once
  for (const name of ["codex", "deepseek-go", "deepseek-api"])
    assert.match(run.stderr, new RegExp(`^${name}: `, "m"));
  assert.equal(run.stderr.match(/^platform: /gm)?.length, 1);
  assert.doesNotMatch(run.stderr, /^problem: /m);
  assert.match(run.stderr, /codex mcp add estafeta -- estafeta mcp/);
  // no harness was started
  assert.doesNotMatch(
    readFileSync(join(home, "calls"), "utf8"),
    /acpx|dsh|codex/,
  );
});

test("a key that is not set gives no profile", () => {
  const run = estafeta(["init", "--yes"], { env: { OPENCODE_API_KEY: "" } });
  assert.equal(run.status, 0, run.all);
  assert.deepEqual(Object.keys(written().profiles ?? {}), ["codex"]);
  assert.match(
    run.stderr,
    /deepseek-harness: .*OPENCODE_API_KEY or DEEPSEEK_API_KEY/,
  );
});

test("a login that costs money is marked as metered", () => {
  rmSync(join(home, ".codex/auth.json"));
  estafeta(["init", "--yes"], { env: {} });
  assert.match(
    readFileSync(file, "utf8"),
    /# Counts as metered, [^\n]*\n\[profiles\.codex\]/,
  );
  // overflow says what a plan does, and this is none
  assert.equal(written().backends, undefined);
});

test("what keeps a profile from running is marked, and the file stays", () => {
  rmSync(join(home, "bin/systemd-run"));
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stderr, /^problem: codex: systemd: /m);
  assert.match(run.stderr, /estafeta doctor --profile/);
  assert.ok(existsSync(file));
});

test("OpenCode uses the key when there is one, and else its login", () => {
  program("opencode", "echo 2.5.1");
  estafeta(["init", "--yes"]);
  assert.equal(written().profiles?.opencode?.backend, "go");
  rmSync(file);
  estafeta(["init", "--yes"], { env: {} });
  assert.equal(written().profiles?.opencode?.backend, undefined);
  assert.equal(written().backends?.opencode?.overflow, "unknown");
  assert.equal(estafeta(["validate"]).status, 0);
});

test("--dry-run prints the file and writes nothing", () => {
  for (const args of [["--dry-run"], ["--dry-run", "--yes"]]) {
    const run = estafeta(["init", ...args]);
    assert.equal(run.status, 0, run.all);
    assert.ok(!existsSync(join(home, ".config")));
    assert.ok((parse(run.stdout) as unknown as Config).profiles?.codex);
    const other = put("other.toml", run.stdout);
    const env = { ...keys, ESTAFETA_CONFIG: other };
    assert.equal(estafeta(["validate"], { env }).status, 0);
  }
});

test("without a terminal, only --yes writes", () => {
  const run = estafeta(["init"]);
  assert.equal(run.status, 1);
  assert.ok(!existsSync(join(home, ".config")));
  assert.ok(parse(run.stdout).profiles);
  assert.match(run.stderr, /nothing was written.*--yes/);
  assert.doesNotMatch(run.stderr, /\?/);

  // text from a pipe is not the answer of a person
  const pipe = estafeta(["init"], { typed: "", piped: "\n\n\ny\n" });
  assert.equal(pipe.status, 1, pipe.all);
  assert.match(pipe.all, /nothing was written.*--yes/);
  assert.ok(!existsSync(join(home, ".config")));
});

test("in a terminal, it asks about each plan, the privacy rules and the file", () => {
  for (const name of ["work", "other"]) mkdirSync(join(home, name));
  const typed = [
    ...["maybe", "refuse"], // codex
    "m", // go
    ...["~/work", "gogle", "~/work", "google, openai"],
    // a wrong place is refused before the providers are asked for
    "./work",
    ...[
      "github.com/acme/*, ~/other,github.com/foo/* gitlab.com/x/*",
      "deepseek",
    ],
    ...["", "y"],
  ];
  const run = estafeta(["init"], { typed: `${typed.join("\n")}\n` });
  assert.equal(run.status, 0, run.all);
  assert.match(run.all, /"gogle" is not a provider/);
  const { backends, privacy } = written();
  assert.equal(backends?.codex?.overflow, "refuse");
  assert.equal(backends?.go?.overflow, "metered");
  // the parser gives objects without a prototype
  assert.deepEqual(JSON.parse(JSON.stringify(privacy)), {
    "repos-1": { paths: ["~/work"], deny: ["google", "openai"] },
    "repos-2": {
      paths: ["~/other"],
      remotes: ["github.com/acme/*", "github.com/foo/*", "gitlab.com/x/*"],
      deny: ["deepseek"],
    },
  });
  assert.equal(estafeta(["validate"]).status, 0);
});

test("a directory of a rule that does not exist is a warning", () => {
  const typed = "\n\n~/wrok\ngoogle\n\ny\n";
  const run = estafeta(["init"], { typed });
  assert.equal(run.status, 0, run.all);
  assert.match(run.all, /wrok does not exist/);
});

test("a no to the privacy rules is no rule", () => {
  for (const no of ["no", "none"]) {
    const run = estafeta(["init"], { typed: `\n\n${no}\ny\n` });
    assert.equal(run.status, 0, run.all);
    assert.equal(written().privacy, undefined);
    rmSync(file);
  }
});

test("a no, an empty answer or the end of the input writes nothing", () => {
  for (const typed of ["\n\n\nn\n", "\n\n\n\n", "\n\x04", "\x04"]) {
    const run = estafeta(["init"], { typed });
    assert.equal(run.status, 1, run.all);
    assert.match(run.all, /nothing was written/);
    assert.ok(!existsSync(join(home, ".config")));
  }
});

test("an existing configuration stays as it is, and the rest is shown", () => {
  const own = `version = 1 # mine
[backends.zen]
provider = "opencode"
base_url = "https://opencode.ai/inference/go"
key_env = "MY_KEY"
billing = "flat"
protocols = { openai-chat = "/openai/v1" }
[profiles.mine]
harness = "codex"
model = "m"
[profiles.deepseek-api]
harness = "codex"
model = "m"
[tiers]
deepseek-go = "mine"
`;
  put(".config/estafeta/profiles.toml", own);
  for (const [args, typed] of [
    [["init"]],
    [["init", "--yes"]],
    [["init", "--dry-run"]],
    [["init"], "y\ny\ny\n"],
  ] as [string[], string?][]) {
    const run = estafeta(args, typed === undefined ? {} : { typed });
    assert.equal(run.status, 0, run.all);
    assert.equal(readFileSync(file, "utf8"), own);
    if (typed !== undefined) continue;
    // Codex is there, its service has another name, and two names are taken
    const { profiles, backends } = parse(run.stdout) as unknown as Config;
    assert.deepEqual(Object.keys(profiles ?? {}), [
      "deepseek-go-2",
      "deepseek-api-2",
    ]);
    assert.equal(profiles?.["deepseek-go-2"]?.backend, "zen");
    assert.deepEqual(Object.keys(backends ?? {}), ["deepseek"]);
    // it can be added at the end
    const other = put("other.toml", `${own}\n${run.stdout}`);
    const env = { ...keys, ESTAFETA_CONFIG: other };
    const check = estafeta(["validate"], { env });
    assert.equal(check.status, 0, check.all);
  }
});

/** What init proposes for this configuration, which it must not change. */
function proposal(own: string, name = "profiles.toml") {
  const target = put(name, own);
  const run = estafeta(["init"], { env: { ...keys, ESTAFETA_CONFIG: target } });
  assert.equal(run.status, 0, run.all);
  assert.equal(readFileSync(target, "utf8"), own);
  return { ...run, config: parse(run.stdout) as unknown as Config };
}
function assertFits(own: string, added: string) {
  const env = {
    ...keys,
    ESTAFETA_CONFIG: put("both.toml", `${own}\n${added}`),
  };
  const run = estafeta(["validate"], { env });
  assert.equal(run.status, 0, run.all);
}

test("a service that a harness cannot use is not proposed for it", () => {
  program("opencode", "echo 2.5.1");
  const go = (provider: string, protocol: string) => `version = 1
[backends.go]
provider = "${provider}"
base_url = "https://opencode.ai/inference/go"
key_env = "MY_KEY"
billing = "flat"
protocols = { ${protocol} = "/openai/v1" }
`;
  for (const [own, opencode, deepseek] of [
    [go("opencode", "openai-responses"), "go", "go-2"],
    [go("opencode-go", "openai-chat"), "go-2", "go"],
  ] as const) {
    const { stdout, stderr, config } = proposal(own);
    assert.equal(config.profiles?.opencode?.backend, opencode);
    assert.equal(config.profiles?.["deepseek-go"]?.backend, deepseek);
    assert.match(stderr, /could be added at its end/);
    assertFits(own, stdout);
  }
  // the same service under another provider is still the same
  const own = `${go("opencode-go", "openai-chat")}
[profiles.mine]
harness = "deepseek-harness"
model = "m"
backend = "go"
`;
  assert.equal(proposal(own).config.profiles?.["deepseek-go"], undefined);
});

test("it says when the proposal cannot go at the end of the file", () => {
  for (const [own, name] of [
    ['{ "version": 1 }', "profiles.json"],
    ["version = 1\nprofiles = {}\n", "profiles.toml"],
  ] as const) {
    const { stderr } = proposal(own, name);
    assert.doesNotMatch(stderr, /at its end/);
    assert.match(stderr, /by hand/);
  }
});

test("a file that appears in the meantime is not replaced", () => {
  program(
    "ai-jail",
    `/bin/mkdir -p ${dirname(file)}; echo '# mine' > ${file}; exit 0`,
  );
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 2, run.all);
  assert.match(run.stderr, /EEXIST/);
  assert.equal(readFileSync(file, "utf8"), "# mine\n");
});

test("Claude Code gets a profile too", () => {
  npm("@agentclientprotocol/claude-agent-acp", "claude-agent-acp", "0.119.0");
  put(
    ".claude/.credentials.json",
    JSON.stringify({ claudeAiOauth: { subscriptionType: "max" } }),
  );
  estafeta(["init", "--yes"]);
  assert.equal(written().profiles?.claude?.harness, "claude");
  assert.equal(written().backends?.claude?.overflow, "unknown");
});

test("a configuration that has it all needs nothing", () => {
  estafeta(["init", "--yes"]);
  const before = readFileSync(file, "utf8");
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 0, run.all);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /nothing to add/);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a wrong configuration, or a link to nothing, is not replaced", () => {
  put(".config/estafeta/profiles.toml", "version = 2\n");
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /profiles\.toml: version: must be 1/);
  assert.equal(readFileSync(file, "utf8"), "version = 2\n");

  rmSync(file);
  symlinkSync(join(home, "gone.toml"), file);
  assert.equal(estafeta(["init", "--yes"]).status, 2);
  assert.ok(!existsSync(join(home, "gone.toml")));
});

test("it writes TOML, so the path must say so", () => {
  const path = join(home, "profiles.json");
  const env = { ...keys, ESTAFETA_CONFIG: path };
  const run = estafeta(["init", "--yes"], { env });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /\.toml/);
  assert.ok(!existsSync(path));
});

test("without a harness that can run, it says what to install", () => {
  for (const name of ["codex-acp", "dsh"]) rmSync(join(home, "bin", name));
  program("claude", "");
  program("agy", "echo 1.6.1");
  const run = estafeta(["init", "--yes"]);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.ok(!existsSync(join(home, ".config")));
  assert.match(
    run.stderr,
    /claude: .*npm install -g @agentclientprotocol\/claude-agent-acp@/,
  );
  assert.match(run.stderr, /antigravity: .*#102/);
  assert.match(run.stderr, /nothing was written/);
});

test("its options are its own, and it takes no argument", () => {
  for (const args of [
    ["init", "x"],
    ["init", "--json"],
    ["validate", "--yes"],
    ["profiles", "--dry-run"],
  ]) {
    const run = estafeta(args);
    assert.equal(run.status, 2, args.join(" "));
    assert.match(run.stderr, /^estafeta: /);
  }
});
