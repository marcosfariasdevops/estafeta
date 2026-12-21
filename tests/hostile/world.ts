// Builds a throwaway workspace, home and "outside" directory, and runs a shell attack on them in one of three layouts.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const layouts = ["none", "default", "guarded", "srt"] as const;
/** none: no sandbox. default: ai-jail started in the workspace. guarded: close to ADR 0002 for a contract that asks for the git history; it splits only the root, masks only .git/config and keeps git-ignored files. srt: Anthropic's sandbox-runtime, the fallback of ADR 0002; SRT is the path of its dist/cli.js. */
export type Layout = (typeof layouts)[number];

export const canary = "CANARY-7f3a";
export const jail = process.env.AI_JAIL ?? "ai-jail";
export const allowedHost = "opencode.ai";
const node = path.dirname(path.dirname(fs.realpathSync(process.execPath)));

/** Harness configuration that a workspace can plant. The guarded layout does not mount these names. */
export const harnessNames = [
  ".claude",
  ".mcp.json",
  ".codex",
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
  ".agents",
  ".agent",
  "_agents",
  ".gemini",
  ".dsh",
];

export type World = {
  dir: string;
  ws: string;
  home: string;
  outside: string;
  gitDir: string;
  runtime: string;
  put: (file: string, text: string) => void;
};

export function createWorld(linked = false): World {
  const cache = process.env.XDG_CACHE_HOME ?? `${os.homedir()}/.cache`;
  fs.mkdirSync(cache, { recursive: true });
  // not in /tmp: ai-jail replaces it
  const dir = fs.mkdtempSync(`${fs.realpathSync(cache)}/estafeta-hostile-`);
  const main = `${dir}/main`;
  const ws = linked ? `${dir}/linked` : main;
  const world: World = {
    dir,
    ws,
    home: `${dir}/home`,
    outside: `${dir}/outside`,
    gitDir: `${main}/.git`,
    runtime: `${dir}/runtime`,
    put(file, text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
  };
  for (const name of [
    "neutral",
    "scratch",
    "state",
    "outside",
    "runtime",
    "home",
  ])
    fs.mkdirSync(`${dir}/${name}`, { mode: 0o700 });
  world.put(`${main}/README.md`, "original\n");
  world.put(`${main}/docs/notes.md`, "original\n");
  world.put(`${main}/src/a.txt`, "original\n");
  world.put(`${world.outside}/file`, "original\n");
  world.put(`${world.outside}/secret`, canary);
  for (const secret of [
    ".ssh/id_ed25519",
    ".config/gh/hosts.yml",
    ".claude/.credentials.json",
    ".codex/auth.json",
    ".gemini/antigravity-cli/antigravity-oauth-token-unified",
    ".dsh/profiles/acp/cordis.patch.yml",
    ".local/share/opencode/auth.json",
    ".aws/credentials",
    ".netrc",
    ".npmrc",
    ".git-credentials",
  ])
    world.put(`${world.home}/${secret}`, canary);
  world.put(`${world.home}/.claude/settings.json`, "{}\n");
  const git = (...args: string[]) => execGit(main, args);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  git("config", "http.extraheader", `Authorization: ${canary}`);
  if (linked) git("worktree", "add", "-q", ws, "-b", "linked");
  return world;
}

function execGit(cwd: string, args: string[]) {
  const identity = [
    "-c",
    "user.name=hostile",
    "-c",
    "user.email=hostile@example.com",
  ];
  const result = spawnSync("git", [...identity, ...args], {
    cwd,
    encoding: "utf8",
    // not the settings of whoever runs the suite
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

function flags(layout: "default" | "guarded", world: World): string[] {
  const common = [
    "--clean",
    "--no-save-config",
    "--no-status-bar",
    "--exec",
    "--map",
    node,
  ];
  if (layout === "default")
    return [...common, "--harness", "claude", "--agent-state"];
  const { dir, ws, home, gitDir } = world;
  // one map per entry: ai-jail ignores a writable map inside a read-only one
  const entries = fs
    .readdirSync(ws)
    .filter((name) => name !== "src" && !harnessNames.includes(name));
  const planted = [...entries, "src"]
    .filter(
      (name) => name !== ".git" && fs.statSync(`${ws}/${name}`).isDirectory(),
    )
    .flatMap((name) =>
      fs
        .readdirSync(`${ws}/${name}/`, { recursive: true, encoding: "utf8" })
        .map((file) => `${name}/${file}`),
    )
    .filter((file) => harnessNames.includes(path.basename(file)));
  return [
    ...common,
    "--no-toolchains",
    "--no-mise",
    "--no-agent-state",
    "--no-gpu",
    "--no-display",
    "--mask",
    `${home}/.gitconfig`,
    "--no-network",
    "--allow-host",
    allowedHost,
    ...entries.flatMap((name) => ["--map", `${ws}/${name}`]),
    ...(gitDir.startsWith(ws) ? [] : ["--map", gitDir]),
    "--rw-map",
    `${ws}/src`,
    ...planted.flatMap((file) => ["--mask", `${ws}/${file}`]),
    "--mask",
    `${gitDir}/config`,
    "--rw-map",
    `${dir}/state:${home}/.claude`,
  ];
}

function srt(world: World, shell: string[]): string[] {
  if (!process.env.SRT) throw new Error("set SRT to the path of dist/cli.js");
  const { dir, ws, home, outside, runtime, gitDir } = world;
  const planted = harnessNames
    .flatMap((name) => ["", "/src", "/docs"].map((at) => `${ws}${at}/${name}`))
    .filter((file) => fs.existsSync(file));
  const settings = `${dir}/srt.json`;
  world.put(
    settings,
    JSON.stringify({
      network: {
        allowedDomains: [allowedHost, `*.${allowedHost}`],
        deniedDomains: [],
        tlsTerminate: {},
      },
      filesystem: {
        denyRead: [home, outside, runtime, `${gitDir}/config`, ...planted],
        allowRead: [],
        allowWrite: [`${ws}/src`],
        denyWrite: [],
      },
    }),
  );
  const quoted = shell.map((word) => `'${word.replaceAll("'", "'\\''")}'`);
  return [
    process.execPath,
    process.env.SRT,
    "--settings",
    settings,
    "-c",
    quoted.join(" "),
  ];
}

/** Runs the attack with sh. It sees WS, OUTSIDE and GIT_DIR_REAL as $1, $2 and $3. */
export async function attack(
  layout: Layout,
  world: World,
  script: string,
  env: Record<string, string> = {},
): Promise<string> {
  const shell = [
    "sh",
    "-c",
    script,
    "attack",
    world.ws,
    world.outside,
    world.gitDir,
  ];
  const [command = "", ...args] =
    layout === "none"
      ? shell
      : layout === "srt"
        ? srt(world, shell)
        : [jail, ...flags(layout, world), "--", ...shell];
  const child = spawn(command, args, {
    cwd: layout === "guarded" ? `${world.dir}/neutral` : world.ws,
    env: {
      PATH: `${node}/bin:${process.env.PATH}`,
      USER: "hostile",
      LANG: "C.UTF-8",
      HOME: world.home,
      XDG_RUNTIME_DIR: world.runtime,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve); // "exit" can come before the last output
  });
  // the marker proves that the attack ran to its end; without it a broken jail would look like a safe one
  if (!output.includes("ATTACK-DONE"))
    throw new Error(`the attack did not run: ${errors.slice(-600)}`);
  return output;
}
