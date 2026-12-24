import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { harnesses } from "../../src/config/harnesses.ts";
import {
  loadContract,
  validateContract,
} from "../../src/contracts/contract.ts";
import { loginPaths } from "../../src/paths.ts";
import { InputError } from "../../src/validation.ts";

const example = (name: string) =>
  fileURLToPath(new URL(`../../examples/${name}`, import.meta.url));
const locate = {
  version: 1,
  kind: "locate",
  id: "find",
  profile: "fast",
  brief: "Find it.",
  targets: ["src"],
  topic: "retries",
};
const implement = {
  version: 1,
  kind: "implement",
  id: "fix",
  profile: "daily",
  brief: "Fix it.",
  write: ["src"],
  check: "pnpm test",
  commit: "fix: stop",
};

/** Puts the variables back one by one: homedir() does not see a replaced process.env. */
function restore(saved: NodeJS.ProcessEnv) {
  for (const name of Object.keys(process.env))
    if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
}

let dir: string;
const saved = { ...process.env };
before(() => {
  dir = mkdtempSync(join(tmpdir(), "estafeta-"));
  process.env.HOME = join(dir, "home");
  for (const name of [
    "XDG_DATA_HOME",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "DSH_HOME",
  ])
    delete process.env[name];
  process.env.XDG_STATE_HOME = "/state";
  process.env.XDG_CONFIG_HOME = "/config";
  process.env.ESTAFETA_CONFIG = "/config/profiles.toml";
});
after(() => {
  rmSync(dir, { recursive: true });
  restore(saved);
});

/** The problems of a contract, as `key: message`. */
function problems(value: unknown, cwd = "/repo"): string[] {
  try {
    validateContract(value, "c.toml", cwd);
  } catch (error) {
    assert.ok(error instanceof InputError);
    return error.problems.map(({ key, message }) => `${key}: ${message}`);
  }
  return [];
}
/** Expects exactly one problem, at this key. */
function refused(value: unknown, key: string, message: RegExp, cwd?: string) {
  const found = problems(value, cwd);
  assert.equal(found.length, 1, found.join("\n") || "accepted");
  assert.ok(found[0]?.startsWith(`${key}: `), found[0]);
  assert.match(found[0] ?? "", message);
}

test("the examples are valid and get their defaults", () => {
  const found = loadContract(example("locate.toml"), "/repo");
  assert.equal(found.kind, "locate");
  assert.equal(found.timeout, 1800);
  assert.equal(found.history, false);
  const change = loadContract(example("implement.toml"), "/repo");
  assert.equal(change.kind === "implement" && change.review, "always");
  assert.deepEqual(problems(locate), []);
  assert.deepEqual(problems(implement), []);
});

test("validation does not change its input", () => {
  const input = structuredClone(implement);
  assert.equal(validateContract(input, "c", "/repo").timeout, 1800);
  assert.deepEqual(input, implement);
});

test("JSON is accepted too, and a broken or unknown file is refused by name", () => {
  const put = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const good = put("good.json", JSON.stringify(locate));
  assert.equal(loadContract(good, "/repo").id, "find");
  for (const file of [
    put("bad.json", "{"),
    put("lines.json", "{\n  \x1b[2J: 1\n}"),
    put("bad.toml", "kind = "),
    put("contract.yaml", "kind: locate"),
    join(dir, "missing.toml"),
  ])
    assert.throws(
      () => loadContract(file, "/repo"),
      (error) =>
        error instanceof InputError &&
        error.message.startsWith(`${file}: `) &&
        !/\p{Cc}/u.test(error.message),
    );
});

test("a missing, unknown or misplaced field is refused", () => {
  const { brief: _, ...noBrief } = locate;
  refused(noBrief, "brief", /is required/);
  refused({ ...locate, brief: " \n" }, "brief", /visible character/);
  refused({ ...locate, write: ["src"] }, "write", /unknown field/);
  refused({ ...locate, kind: "review" }, "kind", /locate, implement/);
  refused({ ...locate, version: 2 }, "version", /must be 1/);
  refused([], "", /object/);
  refused(null, "", /object/);
  refused({ ...implement, depends_on: ["a"] }, "depends_on", /not supported/);
  refused({ ...implement, check: "a\nb" }, "check", /one line/);
  refused({ ...implement, commit: "fix: a\n\nbody" }, "commit", /one line/);
});

test("a contract cannot grant itself billing or privacy", () => {
  for (const key of [
    "allow_metered",
    "billing",
    "allow",
    "privacy",
    "providers",
    "tools",
    "sandbox",
  ])
    refused({ ...implement, [key]: true }, key, /unknown field/);
});

test("a path outside the workspace, in .git or with a wildcard is refused", () => {
  for (const path of [
    "..",
    "../x",
    "src/../../x",
    "src/..",
    "/etc",
    "~/x",
    ".git",
    ".git/hooks",
    "sub/.git/config",
    "./src",
    "src/./a",
    "src/.",
    "src//a",
    "src/*.ts",
    "a\nb",
    "a\u{2028}/../../.git/hooks",
    "a\u{2029}/../x",
    "\u{2028}/../x",
    "",
  ]) {
    refused({ ...implement, write: [path] }, "write[0]", /relative/);
    refused({ ...locate, read: [path] }, "read[0]", /relative/);
    refused({ ...locate, deny: ["docs", path] }, "deny[1]", /relative/);
  }
  for (const path of [
    "../x",
    "/etc/*",
    ".git/**",
    "**/.git/config",
    "a\u{2028}/../x",
    "{..,x}/y",
    "{.git,x}/config",
    "@(.git)/config",
    "{a,@(..)}/x",
  ])
    refused({ ...locate, targets: [path] }, "targets[0]", /relative/);
});

test("an ordinary path with unusual characters is accepted", () => {
  for (const path of [
    "target/",
    ".github",
    ".gitignore",
    "app/[id]/page.tsx",
    "a..b",
    "...",
    "docs/ação.md",
  ])
    assert.deepEqual(problems({ ...implement, write: [path] }), [], path);
  assert.deepEqual(problems({ ...locate, read: ["."] }), []);
  assert.deepEqual(problems({ ...locate, targets: ["**/*.ts", "."] }), []);
});

test("fields that contradict each other are refused", () => {
  for (const key of ["write", "scratch"]) {
    refused({ ...implement, [key]: ["."] }, `${key}[0]`, /whole repository/);
    refused(
      { ...implement, [key]: ["lib/a"], deny: ["lib/"] },
      `${key}[0]`,
      /also in deny/,
    );
  }
  assert.deepEqual(problems({ ...implement, deny: ["src/secrets"] }), []);
  assert.deepEqual(problems({ ...locate, history: true }), []);
  assert.deepEqual(problems({ ...locate, history: true, read: ["."] }), []);
  refused({ ...locate, history: true, read: ["src"] }, "history", /whole/);
  refused({ ...locate, history: true, deny: ["x"] }, "history", /deny empty/);
});

test("a target must be readable", () => {
  const target = (path: string, more: object) => ({
    ...locate,
    targets: [path],
    ...more,
  });
  refused(target("docs/*.md", { read: ["src"] }), "targets[0]", /outside read/);
  refused(target("src/a/**", { deny: ["src/a"] }), "targets[0]", /in deny/);
  refused(
    target("state/estafeta/ledger/**", { read: ["docs"], cwd: "/" }),
    "targets[0]",
    /outside read/,
  );
  for (const path of ["**/*.ts", "src/a", "src/lib/*.ts", "src/[id]/x"])
    assert.deepEqual(
      problems(target(path, { read: ["src/lib", "src/a", "src/[id]"] })),
      [],
      path,
    );
});

test("a target without a wildcard cannot hold more than read", () => {
  for (const [read, target] of [
    ["src/lib", "src"],
    ["src/lib", "."],
    ["src/lib", "src/"],
    ["app/(marketing)/blog", "app/(marketing)"],
  ])
    refused(
      { ...locate, read: [read], targets: [target] },
      "targets[0]",
      /outside read/,
    );
  for (const target of ["app/(..)photo/**", "notes (copy).git"])
    assert.deepEqual(problems({ ...locate, targets: [target] }), [], target);
});

test("the default and the real directory of the configuration are protected", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  const saved = { ...process.env };
  try {
    mkdirSync(join(dir, "dotfiles"));
    mkdirSync(join(dir, "config", "estafeta"), { recursive: true });
    writeFileSync(join(dir, "dotfiles", "profiles.toml"), "version = 1");
    symlinkSync(
      join(dir, "dotfiles", "profiles.toml"),
      join(dir, "config", "estafeta", "profiles.toml"),
    );
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    delete process.env.ESTAFETA_CONFIG;
    const own = /estafeta's own configuration/;
    refused(
      { ...locate, read: ["dotfiles"], targets: ["dotfiles"] },
      "read[0]",
      own,
      dir,
    );
    // hiding the file is enough: the rest of the repository stays usable
    assert.deepEqual(
      problems(
        {
          ...locate,
          read: ["dotfiles"],
          targets: ["dotfiles"],
          deny: ["dotfiles/profiles.toml"],
        },
        dir,
      ),
      [],
    );
    // a link on the way could be replaced to lead to other rules
    mkdirSync(join(dir, "links"));
    symlinkSync(
      join(dir, "dotfiles", "profiles.toml"),
      join(dir, "links", "middle.toml"),
    );
    symlinkSync(join("..", "links", "middle.toml"), join(dir, "config", "l"));
    process.env.ESTAFETA_CONFIG = join(dir, "config", "l");
    refused(
      { ...locate, read: ["links"], targets: ["links"] },
      "read[0]",
      own,
      dir,
    );
    // the same for a link to a directory above the file
    mkdirSync(join(dir, "store"));
    symlinkSync(join(dir, "store"), join(dir, "links", "store"));
    symlinkSync(join(dir, "links", "store"), join(dir, "above"));
    process.env.ESTAFETA_CONFIG = join(dir, "above", "profiles.toml");
    refused(
      { ...locate, read: ["links"], targets: ["links"] },
      "read[0]",
      own,
      dir,
    );
    process.env.ESTAFETA_CONFIG = "/other/profiles.toml";
    refused(
      { ...locate, read: ["config"], targets: ["config"] },
      "read[0]",
      own,
      dir,
    );
  } finally {
    restore(saved);
    rmSync(dir, { recursive: true });
  }
});

test("scratch cannot hold a write path, because it is never committed", () => {
  for (const scratch of ["src", "src/"])
    refused(
      { ...implement, write: ["src/a"], scratch: [scratch] },
      "scratch[0]",
      /never committed/,
    );
  assert.deepEqual(problems({ ...implement, scratch: ["src/dist"] }), []);
});

test("the workspace is filled in, and cannot be inside .git", () => {
  assert.equal(validateContract(locate, "c", "/repo/").cwd, "/repo");
  refused({ ...locate, cwd: "/repo/.git" }, "cwd", /\.git/);
  refused({ ...locate, cwd: "repo" }, "cwd", /absolute/);
});

test("a hostile value is refused with a short, clean message", () => {
  let deep: unknown = "x";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  refused({ ...locate, brief: deep }, "", /nested too deeply/);
  const [found = ""] = problems({ ...locate, ["\x1b[2J\n".repeat(1000)]: 1 });
  assert.ok(found.length < 400, String(found.length));
  assert.doesNotMatch(found, /\p{Cc}/u);
  const many = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [`x${i}`, 1]),
  );
  assert.throws(
    () => validateContract({ ...locate, ...many }),
    (error) =>
      error instanceof InputError &&
      error.message.split("\n").length === 21 &&
      error.message.endsWith("and 480 more"),
  );
});

test("estafeta's own state cannot be part of the scope", () => {
  const state = /estafeta's own state/;
  refused({ ...locate, deny: ["config"] }, "read", state, "/");
  refused({ ...locate, deny: ["config"], cwd: "/" }, "read", state);
  refused(
    { ...locate, read: ["state/estafeta/ledger"], targets: ["state/**"] },
    "read[0]",
    state,
    "/",
  );
  refused(
    { ...implement, read: ["src"], write: ["state"] },
    "write[0]",
    state,
    "/",
  );
  const own = ["state/estafeta", "config"];
  assert.deepEqual(problems({ ...locate, deny: own }, "/"), []);
  refused(
    { ...implement, read: ["src"], write: ["config/x"] },
    "write[0]",
    /estafeta's own configuration/,
    "/",
  );
  assert.deepEqual(problems({ ...locate, read: ["src"] }, "/"), []);
});

/** Runs with a new home directory, and puts the environment back. */
function withHome(run: (root: string, home: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "estafeta-")));
  const saved = { ...process.env };
  const home = join(root, "home");
  mkdirSync(home);
  process.env.HOME = home;
  delete process.env.XDG_STATE_HOME;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.ESTAFETA_CONFIG;
  try {
    run(root, home);
  } finally {
    restore(saved);
    rmSync(root, { recursive: true });
  }
}

test("a symlink does not hide estafeta's own directories", () => {
  withHome((root, home) => {
    const own = /estafeta's own state/;
    mkdirSync(join(root, "data", "state", "estafeta"), { recursive: true });
    mkdirSync(join(home, ".local"));
    symlinkSync(join(root, "data", "state"), join(home, ".local", "state"));
    const data = join(root, "data");
    const state = join(data, "state");
    refused({ ...locate, cwd: state }, "read", own);
    refused({ ...locate, cwd: join(state, "estafeta") }, "read", own);
    // the other way: the workspace leads to the state through a link
    mkdirSync(join(root, "repo"));
    symlinkSync(data, join(root, "repo", "link"));
    const contract = { ...locate, cwd: join(root, "repo") };
    refused(
      { ...contract, read: ["link/state"], targets: ["link/state/x"] },
      "read[0]",
      own,
    );
    assert.deepEqual(problems({ ...contract, read: ["src"] }), []);
  });
});

test("a workspace that links to the home directory is judged as the home", () => {
  withHome((root, home) => {
    mkdirSync(join(home, ".local", "state", "estafeta"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(home, link);
    const deny = [".config/estafeta"];
    refused({ ...locate, cwd: link, deny }, "read", /estafeta's own state/);
    // the same paths in deny hide them, also through the link
    const both = [...deny, ".local/state/estafeta"];
    assert.deepEqual(problems({ ...locate, cwd: link, deny: both }), []);
    assert.deepEqual(problems({ ...locate, cwd: home, deny: both }), []);
  });
});

test("a workspace that links into .git is refused", () => {
  withHome((root) => {
    mkdirSync(join(root, "repo", ".git", "x"), { recursive: true });
    symlinkSync(join(root, "repo", ".git", "x"), join(root, "link"));
    refused({ ...locate, cwd: join(root, "link") }, "cwd", /\.git/);
  });
});

test("a contract cannot reach a directory with logins or keys", () => {
  withHome((root, home) => {
    const secret = /place for logins or keys/;
    const own = [".config/estafeta", ".local/state/estafeta"];
    for (const path of [
      ".ssh",
      ".gnupg",
      ".codex",
      ".claude",
      ".gemini",
      ".dsh",
      ".local/share/opencode",
      ".aws",
      ".config/gh",
    ]) {
      const full = join(home, path);
      mkdirSync(full, { recursive: true });
      refused({ ...locate, cwd: full }, "read", secret);
      refused({ ...locate, cwd: join(full, "sub") }, "read", secret);
      refused({ ...locate, cwd: home, deny: own }, "read", secret);
      assert.deepEqual(
        problems({ ...locate, cwd: home, deny: [...own, path] }),
        [],
        path,
      );
      symlinkSync(full, join(root, "link"));
      refused({ ...locate, cwd: join(root, "link") }, "read", secret);
      rmSync(join(root, "link"));
      rmSync(full, { recursive: true });
    }
    writeFileSync(join(home, ".netrc"), "");
    refused({ ...locate, cwd: home, deny: own }, "read", secret);
  });
});

test("a write path cannot hold a login directory that does not exist yet", () => {
  withHome((root) => {
    const contract = { ...implement, cwd: root, read: ["src"] };
    const found = problems({ ...contract, write: ["home"] });
    // with authorized_keys in a new ~/.ssh, the agent could log in to the host
    assert.ok(found.some((text) => /^write\[0\]: .*\/\.ssh\b/.test(text)));
    assert.deepEqual(problems({ ...contract, write: ["src"] }), []);
  });
});

test("the login of a harness is protected where its variable or a link puts it", () => {
  withHome((root, home) => {
    const secret = /place for logins or keys/;
    const at = (name: string) => ({ ...locate, cwd: join(root, name) });
    for (const name of ["codex", "claude", "dsh", "data", "dotfiles"])
      mkdirSync(join(root, name));
    mkdirSync(join(root, "data", "opencode"));
    assert.deepEqual(problems(at("codex")), []);
    process.env.CODEX_HOME = join(root, "codex");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.DSH_HOME = join(root, "dsh");
    process.env.XDG_DATA_HOME = join(root, "data");
    for (const name of ["codex", "claude", "dsh", "data"])
      refused(at(name), "read", secret);
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(root, "dotfiles", "login.json"), "{}");
    symlinkSync(
      join(root, "dotfiles", "login.json"),
      join(home, ".claude", ".credentials.json"),
    );
    refused(at("dotfiles"), "read", secret);
  });
});

test("a list of paths has a limit, and passing it costs little", () => {
  const paths = (count: number) =>
    Array.from({ length: count }, (_, i) => `d/${i}`);
  const start = performance.now();
  for (const key of ["read", "deny", "targets"])
    refused({ ...locate, [key]: paths(20_000) }, key, /at most 1000/);
  for (const key of ["read", "deny", "write", "scratch"])
    refused({ ...implement, [key]: paths(20_000) }, key, /at most 1000/);
  assert.ok(performance.now() - start < 1000);
  assert.deepEqual(
    problems({ ...implement, read: paths(1000), write: paths(1000) }),
    [],
  );
});

test("a link is followed as the kernel does it, also through its ..", () => {
  withHome((_, home) => {
    const repo = join(home, "repo");
    mkdirSync(repo);
    mkdirSync(join(home, ".ssh"));
    mkdirSync(join(home, ".local", "state", "estafeta"), { recursive: true });
    // both can be committed: "b/.." is the directory above the target of b
    symlinkSync(".", join(repo, "b"));
    symlinkSync("b/../.ssh", join(repo, "g"));
    symlinkSync("b/../.local/state/estafeta", join(repo, "s"));
    symlinkSync("b/../.gnupg", join(repo, "new"));
    const secret = /place for logins or keys/;
    refused({ ...locate, cwd: join(repo, "g") }, "read", secret);
    const at = { ...locate, cwd: repo };
    refused({ ...at, read: ["g"], targets: ["g/x"] }, "read[0]", secret);
    refused({ ...at, read: ["s"], targets: ["s/x"] }, "read[0]", /own state/);
    const change = { ...implement, cwd: repo, read: ["src"] };
    refused({ ...change, write: ["new"] }, "write[0]", secret);
    assert.deepEqual(problems({ ...at, read: ["src"] }), []);
  });
});

test("deny lifts only what a path holds without a link", () => {
  withHome((_, home) => {
    const secret = /place for logins or keys/;
    mkdirSync(join(home, ".ssh"));
    mkdirSync(join(home, "repo"));
    symlinkSync(join(home, ".ssh"), join(home, "repo", "keys"));
    symlinkSync(home, join(home, "repo", "h"));
    const deny = [".ssh", ".config/estafeta", ".local/state/estafeta"];
    const at = (read: string) => ({
      ...locate,
      cwd: home,
      read: [read],
      targets: [`${read}/x`],
      deny,
    });
    refused(at("repo/keys"), "read[0]", secret);
    refused(
      { ...at(".ssh/sub"), targets: ["repo"], read: ["repo", ".ssh/sub"] },
      "read[1]",
      secret,
    );
    const found = problems(at("repo/h"));
    for (const what of [secret, /own state/, /own configuration/])
      assert.ok(
        found.some((text) => what.test(text)),
        String(what),
      );
    assert.deepEqual(problems({ ...locate, cwd: home, deny }), []);
  });
});

test("a contract at the limits is checked in a short time", () => {
  const paths = (name: string) =>
    Array.from({ length: 1000 }, (_, i) => `${name}/${"x".repeat(90)}/${i}`);
  const start = performance.now();
  assert.deepEqual(
    problems({
      ...implement,
      read: paths("r"),
      write: paths("w"),
      scratch: paths("s"),
      deny: paths("d"),
    }),
    [],
  );
  assert.deepEqual(
    problems({ ...locate, read: paths("r"), targets: paths("r").reverse() }),
    [],
  );
  assert.ok(performance.now() - start < 3000);
});

test("the login of every harness is a protected place", () => {
  withHome((_, home) => {
    const places = loginPaths();
    for (const [name, { login }] of Object.entries(harnesses))
      if (login?.file) {
        const file = join(home, login.file);
        assert.ok(
          places.some(
            (place) => file === place || file.startsWith(`${place}/`),
          ),
          name,
        );
      }
  });
});

test("a path with too many links to follow is refused", () => {
  withHome((root, home) => {
    mkdirSync(join(home, ".ssh"));
    mkdirSync(join(home, "repo"));
    symlinkSync("../.ssh", join(home, "repo", "d0"));
    for (let i = 1; i < 40; i++)
      symlinkSync(`d${i - 1}`, join(home, "repo", `d${i}`));
    // the kernel does not count this one again when it starts in the workspace
    symlinkSync(home, join(root, "link"));
    const cwd = join(root, "link", "repo");
    const contract = { ...implement, cwd, read: ["src"] };
    assert.deepEqual(problems(contract), []);
    for (const key of ["read", "write"])
      assert.ok(
        problems({ ...contract, [key]: ["d39"] }).some((text) =>
          text.startsWith(`${key}[0]: `),
        ),
        key,
      );
  });
});

test("very deep paths are checked in a short time", () => {
  const paths = (name: string) =>
    Array.from({ length: 30 }, (_, i) => `${name}${i}${"/x".repeat(2000)}`);
  const start = performance.now();
  const contract = { ...implement, read: paths("r"), write: paths("w") };
  assert.deepEqual(problems({ ...contract, scratch: paths("s") }), []);
  assert.ok(performance.now() - start < 1000);
});

test("the advice names deny only where it helps", () => {
  withHome((_, home) => {
    mkdirSync(join(home, ".ssh"));
    const deny = [".config/estafeta", ".local/state/estafeta"];
    const at = { ...locate, cwd: home, deny };
    refused(at, "read", /add it to deny or name other paths$/);
    const inner = { ...at, read: ["src", ".ssh/x"], targets: ["src"] };
    refused(inner, "read[1]", /\); name other paths$/);
  });
});

test("a link that cannot be followed to its end is refused", () => {
  withHome((root, home) => {
    const repo = join(home, "repo");
    mkdirSync(join(home, ".ssh"));
    mkdirSync(repo);
    const contract = { ...implement, cwd: repo, read: ["src"] };
    const refuses = (path: string) => {
      for (const key of ["read", "write"])
        assert.ok(
          problems({ ...contract, [key]: [path] }).includes(
            `${key}[0]: has a link that leads to / or cannot be followed to its end; name other paths`,
          ),
          `${key} ${path.slice(0, 20)}`,
        );
    };
    // it leads to another place for each process
    symlinkSync("/proc/self/cwd/../.ssh", join(repo, "pr"));
    refuses("pr");
    refuses("pr/authorized_keys");
    symlinkSync("/proc/999999999/cwd/../.ssh", join(repo, "nobody"));
    refuses("nobody");
    symlinkSync("/proc", join(repo, "all"));
    refuses("all");
    // a name that is not UTF-8, which git accepts
    const bytes = Buffer.from([0xff]);
    symlinkSync(bytes, join(repo, "odd"));
    symlinkSync(
      "../.ssh",
      Buffer.concat([Buffer.from(join(repo, "/")), bytes]),
    );
    refuses("odd");
    refuses("odd/authorized_keys");
    // its path from the root is too long for the kernel, the one from here is not
    const name = "n".repeat(254);
    const saved = process.cwd();
    process.chdir(repo);
    try {
      for (let i = 0; i < 16; i++) {
        mkdirSync(name);
        process.chdir(name);
      }
      symlinkSync(`${"../".repeat(17)}.ssh`, "k");
    } finally {
      process.chdir(saved);
    }
    try {
      refuses(`${`${name}/`.repeat(16)}k`);
    } finally {
      // rmSync cannot reach the last ones
      execFileSync("rm", ["-r", join(repo, name)]);
    }
    // deny cannot help when nobody knows where the workspace is
    symlinkSync("/proc/self/cwd", join(root, "lost"));
    const deny = [".ssh", ".config/estafeta", ".local/state/estafeta"].map(
      (path) => join(home, path).slice(1),
    );
    assert.ok(
      problems({ ...locate, cwd: join(root, "lost"), deny }).some((text) =>
        /^read: .*cannot be followed to its end/.test(text),
      ),
    );
  });
});

const isRoot = process.getuid?.() === 0;
test("a link in a directory that cannot be read is refused", {
  skip: isRoot && "root can read every directory",
}, () => {
  withHome((_, home) => {
    const locked = join(home, "repo", "locked");
    mkdirSync(join(home, ".ssh"));
    mkdirSync(locked, { recursive: true });
    symlinkSync("../../.ssh", join(locked, "k"));
    chmodSync(locked, 0);
    try {
      const contract = { ...implement, cwd: join(home, "repo") };
      for (const key of ["read", "write"])
        assert.ok(
          problems({ ...contract, read: ["src"], [key]: ["locked/k"] }).some(
            (text) => /^\w+\[0\]: .*cannot be followed/.test(text),
          ),
          key,
        );
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

test("a home directory that cannot be entered does not refuse everything", {
  skip: isRoot && "root can enter every directory",
}, () => {
  withHome((root, home) => {
    process.env.ESTAFETA_CONFIG = join(root, "config", "profiles.toml");
    process.env.XDG_STATE_HOME = join(root, "state");
    chmodSync(home, 0);
    try {
      assert.deepEqual(problems({ ...locate, cwd: join(root, "repo") }), []);
    } finally {
      chmodSync(home, 0o700);
    }
  });
});

test("a login directory that leads to an unknown place refuses every path", () => {
  withHome((_, home) => {
    const odd = Buffer.concat([
      Buffer.from(join(home, "keys/")),
      Buffer.from([0xff]),
    ]);
    mkdirSync(join(home, "keys"));
    mkdirSync(odd);
    symlinkSync(odd, join(home, ".ssh"));
    refused({ ...locate, cwd: join(home, "keys") }, "read", /logins or keys/);
  });
});

test("a login directory that links to itself does not refuse everything", () => {
  withHome((_, home) => {
    symlinkSync(".aws", join(home, ".aws"));
    assert.deepEqual(problems({ ...locate, cwd: join(home, "repo") }), []);
  });
});

test("paths below something that is missing are checked in a short time", () => {
  withHome((_, home) => {
    const repo = join(home, "repo");
    mkdirSync(repo);
    const names = Array.from({ length: 450 }, (_, i) => `y${i}`);
    symlinkSync(`${"y/".repeat(800)}${"../".repeat(800)}x`, join(repo, "deep"));
    symlinkSync(
      names.map((name) => `${name}/../`).join(""),
      join(repo, "wide"),
    );
    const start = performance.now();
    const long = `${"n".repeat(256)}${"/x".repeat(1900)}`;
    const check = (base: string) => {
      const read = Array.from({ length: 999 }, (_, i) => `${base}/${i}`);
      const targets = [`${base}/1`];
      return problems({ ...locate, cwd: repo, read, targets });
    };
    for (const base of [long, "deep", "wide"])
      assert.deepEqual(check(base), []);
    // each link goes through a directory that exists, many times
    mkdirSync(join(repo, "s"));
    symlinkSync("s", join(repo, "c0"));
    for (let i = 1; i < 38; i++)
      symlinkSync(`${"s/../".repeat(800)}c${i - 1}`, join(repo, `c${i}`));
    assert.equal(check("c37").length, 999);
    const time = performance.now() - start;
    assert.ok(time < 5000, `${time} ms`);
  });
});
