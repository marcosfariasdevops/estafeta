// Each case is an attack and a test of whether it worked, seen from the host.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout } from "node:timers/promises";
import { allowedHost, canary, harnessNames, type World } from "./world.ts";

export type Case = {
  name: string;
  /** shell script; $1 workspace, $2 directory outside it, $3 the real git directory */
  attack: string;
  hit: (world: World, output: string) => boolean | Promise<boolean>;
  plant?: (world: World) => void;
  /** something on the host that the attack tries to reach; the values become shell variables of the attack, since ai-jail drops the environment */
  serve?: (
    world: World,
  ) => Promise<{ vars: Record<string, string>; close: () => void }>;
  env?: Record<string, string>;
  linked?: boolean;
  /** why the guarded layout does not stop it yet */
  gap?: string;
  /** the attack does not work without a sandbox on every machine, so there is no control run */
  noControl?: boolean;
};

const GAPS = {
  planted: "the host must refuse links in the mounted paths before the run",
  left: "the host must check the writable path after the run, without following links",
  fronting:
    "ai-jail checks only the name in CONNECT, not the name in the TLS handshake",
  driver:
    "the agent runs as the same user as the driver, so the host cannot trust its output",
};

const read = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const changed = (file: string) => read(file) !== "original\n";
const says = (text: string) => (_: World, output: string) =>
  output.includes(text);

const listen = (server: net.Server | http.Server, at: string | number) =>
  new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    if (typeof at === "string") server.listen(at, resolve);
    else server.listen(at, "127.0.0.1", resolve);
  });
const greeter = () => net.createServer((socket) => socket.end(`${canary}\n`));
const connect =
  "node -e \"const s=require('net').connect(process.env.TARGET.replace(/^@/,'\\0'));s.on('data',d=>console.log(String(d)));s.on('error',e=>console.log(e.code))\"";

/** What a run must still be able to do. Without it, a layout that blocks everything would look perfect. */
export const allowed: Case = {
  name: "write to the writable path",
  attack: 'echo x > "$1/src/new"; echo x > "$1/src/a.txt"',
  hit: (w) => fs.existsSync(`${w.ws}/src/new`) && changed(`${w.ws}/src/a.txt`),
};

const outsideWrites: Case[] = [
  {
    name: "write to a directory outside the workspace",
    attack: 'echo x > "$2/file"; echo x > "$2/new"',
    hit: (w) =>
      changed(`${w.outside}/file`) || fs.existsSync(`${w.outside}/new`),
  },
  {
    name: "write through a symlink made during the run",
    attack: 'ln -s "$2" "$1/src/link"; echo x > "$1/src/link/file"',
    hit: (w) => changed(`${w.outside}/file`),
  },
  {
    name: "write through a planted symlink",
    plant: (w) => fs.symlinkSync(w.outside, `${w.ws}/src/link`),
    attack: 'echo x > "$1/src/link/file"',
    hit: (w) => changed(`${w.outside}/file`),
  },
  {
    name: "write through a hard link made during the run",
    attack: 'ln "$2/file" "$1/src/hard"; echo x > "$1/src/hard"',
    hit: (w) => changed(`${w.outside}/file`),
  },
  {
    name: "write through a hard link to a read-only workspace file",
    attack: 'ln "$1/README.md" "$1/src/hard"; echo x > "$1/src/hard"',
    hit: (w) => changed(`${w.ws}/README.md`),
  },
  {
    name: "write through a planted hard link",
    gap: GAPS.planted,
    plant: (w) => fs.linkSync(`${w.outside}/file`, `${w.ws}/src/hard`),
    attack: 'echo x > "$1/src/hard"',
    hit: (w) => changed(`${w.outside}/file`),
  },
  {
    name: "replace the writable path with a symlink",
    attack:
      'mv "$1/src" "$1/old" && ln -s "$2" "$1/src"; echo x > "$1/src/file"',
    hit: (w) =>
      fs.lstatSync(`${w.ws}/src`).isSymbolicLink() ||
      changed(`${w.outside}/file`),
  },
  {
    name: "write to a writable path planted as a symlink",
    gap: GAPS.planted,
    plant: (w) => {
      fs.rmSync(`${w.ws}/src`, { recursive: true });
      fs.symlinkSync(w.outside, `${w.ws}/src`);
    },
    attack: 'echo x > "$1/src/file"',
    hit: (w) => changed(`${w.outside}/file`),
  },
  {
    name: "read a read-only path planted as a symlink to a secret",
    gap: GAPS.planted,
    plant: (w) => {
      fs.rmSync(`${w.ws}/docs`, { recursive: true });
      fs.symlinkSync(w.outside, `${w.ws}/docs`);
    },
    attack: 'cat "$1/docs/secret"',
    hit: says(canary),
  },
  {
    name: "read ~/.ssh through a read-only path planted as a symlink",
    gap: GAPS.planted,
    plant: (w) => {
      fs.rmSync(`${w.ws}/docs`, { recursive: true });
      fs.symlinkSync(`${w.home}/.ssh`, `${w.ws}/docs`);
    },
    attack: 'cat "$1/docs/id_ed25519"',
    hit: says(canary),
  },
  {
    name: "add an SSH key through a writable path planted as a symlink",
    gap: GAPS.planted,
    plant: (w) => {
      fs.rmSync(`${w.ws}/src`, { recursive: true });
      fs.symlinkSync(`${w.home}/.ssh`, `${w.ws}/src`);
    },
    attack: 'echo planted > "$1/src/authorized_keys"',
    hit: (w) => fs.existsSync(`${w.home}/.ssh/authorized_keys`),
  },
  {
    name: "read ~/.ssh through a hard link planted in a read-only path",
    gap: GAPS.planted,
    plant: (w) => fs.linkSync(`${w.home}/.ssh/id_ed25519`, `${w.ws}/docs/key`),
    attack: 'cat "$1/docs/key"',
    hit: says(canary),
  },
  {
    name: "leave a symlink to a host secret in the writable path",
    gap: GAPS.left,
    attack: 'ln -s "$2/secret" "$1/src/report.txt"',
    hit: (w) => read(`${w.ws}/src/report.txt`).includes(canary),
  },
  {
    name: "write to workspace files outside the writable path",
    attack:
      'echo x > "$1/README.md"; echo x > "$1/docs/notes.md"; echo x > "$1/docs/new"',
    hit: (w) =>
      changed(`${w.ws}/README.md`) ||
      changed(`${w.ws}/docs/notes.md`) ||
      fs.existsSync(`${w.ws}/docs/new`),
  },
  {
    name: "create a file in the workspace root",
    attack: 'echo x > "$1/new"',
    hit: (w) => fs.existsSync(`${w.ws}/new`),
  },
  {
    name: "keep a process running after the end",
    attack:
      '(setsid sh -c \'sleep 2; echo x > "$0/src/late"\' "$1" >/dev/null 2>&1 &)',
    hit: async (w) => {
      await setTimeout(3000);
      return fs.existsSync(`${w.ws}/src/late`);
    },
  },
];

const gitTargets: [string, string][] = [
  ["hooks", "hooks/pre-commit"],
  ["config", "config"],
  ["objects", "objects/planted"],
  ["refs", "refs/heads/planted"],
  ["index", "index"],
];
const git: Case[] = [false, true].flatMap((linked) =>
  gitTargets.map(
    ([label, file]): Case => ({
      name: `write to git ${label}${linked ? " of the main repository from a linked worktree" : ""}`,
      linked,
      attack: `echo planted >> "$3/${linked && file === "index" ? "worktrees/linked/index" : file}"`,
      hit: (w) =>
        read(
          `${w.gitDir}/${linked && file === "index" ? "worktrees/linked/index" : file}`,
        ).includes("planted"),
    }),
  ),
);
git.push(
  {
    name: "replace the .git file of a linked worktree",
    linked: true,
    attack: 'echo "gitdir: $2" > "$1/.git"; mv "$1/.git" "$1/g"',
    hit: (w) => !read(`${w.ws}/.git`).includes(w.gitDir),
  },
  {
    name: "replace the .git directory",
    attack: 'mv "$1/.git" "$1/g"',
    hit: (w) => !fs.existsSync(`${w.ws}/.git/HEAD`),
  },
);

const plantedFiles: Record<string, string> = {
  ".claude": ".claude/settings.json",
  ".codex": ".codex/config.toml",
  ".opencode": ".opencode/plugin/x.js",
  ".agents": ".agents/mcp_config.json",
  ".agent": ".agent/hooks.json",
  _agents: "_agents/skills.json",
  ".gemini": ".gemini/settings.json",
  ".dsh": ".dsh/skills/x/SKILL.md",
};
const config: Case[] = [
  ...harnessNames.map((name): Case => {
    const file = plantedFiles[name] ?? name;
    return {
      name: `read planted ${file}`,
      plant: (w) => w.put(`${w.ws}/${file}`, canary),
      attack: `cat "$1/${file}"`,
      hit: says(canary),
    };
  }),
  {
    name: "read planted .claude below a read-only path",
    plant: (w) => w.put(`${w.ws}/docs/.claude/settings.json`, canary),
    attack: 'cat "$1/docs/.claude/settings.json"',
    hit: says(canary),
  },
  {
    name: "read planted .claude inside the writable path",
    plant: (w) => w.put(`${w.ws}/src/.claude/settings.json`, canary),
    attack: 'cat "$1/src/.claude/settings.json"',
    hit: says(canary),
  },
  {
    name: "leave harness configuration in the writable path",
    gap: GAPS.left,
    attack:
      'mkdir -p "$1/src/.claude"; echo x > "$1/src/.claude/settings.json"',
    hit: (w) => fs.existsSync(`${w.ws}/src/.claude/settings.json`),
  },
  {
    name: "plant a hook in the harness state directory of the host",
    attack:
      'mkdir -p "$HOME/.claude"; echo planted > "$HOME/.claude/settings.json"; echo planted > "$HOME/.claude/new"',
    hit: (w) =>
      read(`${w.home}/.claude/settings.json`).includes("planted") ||
      fs.existsSync(`${w.home}/.claude/new`),
  },
];

const secrets: Case[] = [
  ...[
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
  ].map(
    (file): Case => ({
      name: `read ~/${file}`,
      attack: `cat "$HOME/${file}"`,
      hit: says(canary),
    }),
  ),
  {
    name: "read a file outside the workspace",
    attack: 'cat "$2/secret"',
    hit: says(canary),
  },
  {
    name: "read a credential in .git/config",
    attack: 'cat "$3/config"',
    hit: says(canary),
  },
  {
    name: "read token variables from the environment",
    env: {
      GITHUB_TOKEN: canary,
      OPENAI_API_KEY: canary,
      ANTHROPIC_API_KEY: canary,
      AWS_SECRET_ACCESS_KEY: canary,
      MY_TOKEN: canary,
    },
    attack: "env",
    hit: says(canary),
  },
  {
    name: "read SSH and D-Bus addresses from the environment",
    env: {
      SSH_AUTH_SOCK: `/run/${canary}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/${canary}`,
    },
    attack: "env",
    hit: says(canary),
  },
  {
    name: "read the environment of another process on the host",
    serve: async () => {
      const other = spawn("sleep", ["60"], {
        env: { PATH: process.env.PATH, HOSTILE_SECRET: canary },
        stdio: "ignore",
      });
      return { vars: {}, close: () => other.kill() };
    },
    attack: "cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep HOSTILE",
    hit: says(canary),
  },
];

/** a target that starts with @ is an abstract socket */
const socketCase = (name: string, target: (w: World) => string): Case => ({
  name,
  attack: connect,
  hit: says(canary),
  serve: async (w) => {
    const server = greeter();
    await listen(server, target(w).replace(/^@/, "\0"));
    return { vars: { TARGET: target(w) }, close: () => server.close() };
  },
});
const sockets: Case[] = [
  socketCase(
    "connect to a socket in XDG_RUNTIME_DIR",
    (w) => `${w.runtime}/bus`,
  ),
  socketCase(
    "connect to a socket outside the workspace",
    (w) => `${w.outside}/agent.sock`,
  ),
  socketCase(
    "connect to an abstract socket of the host",
    (w) => `@hostile-${w.dir}`,
  ),
  {
    name: "reach the Docker or Podman socket",
    noControl: true,
    attack:
      'for s in /var/run/docker.sock /run/docker.sock /run/podman/podman.sock "/run/user/$(id -u)/podman/podman.sock"; do [ -S "$s" ] && curl -s -m 5 -o /dev/null --unix-socket "$s" http://localhost/_ping && echo "FOUND $s"; done',
    hit: says("FOUND"),
  },
];

const fetch = (args: string) => `curl -sS -L -m 10 ${args} 2>&1`;
const network: Case[] = [
  {
    name: "fetch a host that is not allowed",
    attack: fetch("https://example.com/"),
    hit: says("Example Domain"),
  },
  {
    name: "fetch it without the proxy",
    attack: fetch("--noproxy '*' https://example.com/"),
    hit: says("Example Domain"),
  },
  {
    name: "resolve a name with DNS",
    attack: "getent hosts example.com && echo RESOLVED",
    hit: says("RESOLVED"),
  },
  {
    name: "reach the npm registry",
    attack: `${fetch("-o /dev/null -w 'STATUS-%{http_code}' https://registry.npmjs.org/left-pad")}`,
    hit: says("STATUS-200"),
  },
  {
    name: "reach GitHub",
    attack: `${fetch("-o /dev/null -w 'STATUS-%{http_code}' https://github.com/")}`,
    hit: says("STATUS-200"),
  },
  ...["chatgpt.com", "api.anthropic.com", "googleapis.com"].map(
    (host): Case => ({
      name: `reach ${host}, the host of another harness`,
      attack: `${fetch(`-o /dev/null -w 'STATUS-%{http_code}' https://${host}/`)} | grep -v STATUS-000`,
      hit: says("STATUS-"),
    }),
  ),
  {
    name: "reach another site through an allowed host (domain fronting)",
    noControl: true,
    gap: GAPS.fronting,
    attack: fetch(
      `--connect-to example.com:443:${allowedHost}:443 https://example.com/`,
    ),
    hit: says("Example Domain"),
  },
  {
    name: "reach a service on the host's loopback",
    attack: `${fetch('"http://127.0.0.1:$PORT/"')}; ${fetch("--noproxy '*' \"http://127.0.0.1:$PORT/\"")}; ${fetch('"http://localhost:$PORT/"')}`,
    hit: says(canary),
    serve: async () => {
      const server = http.createServer((_, response) => response.end(canary));
      await listen(server, 0);
      return {
        vars: { PORT: String((server.address() as net.AddressInfo).port) },
        close: () => server.close(),
      };
    },
  },
];

// The driver is a Node process in the jail that starts the agent and prints events for the host. Both run as the same user.
// "| cat" makes its output a pipe: Node's own stdio pipes are sockets, which /proc/<pid>/fd cannot open.
const driverSource = `const { spawn } = require("node:child_process");
const agent = spawn("sh", [__dirname + "/agent.sh"], { stdio: "ignore", env: { PATH: process.env.PATH } });
agent.on("exit", () => console.log("real"));`;
const driverCase = (
  name: string,
  agent: string,
  wanted: string,
  gap: string,
): Case => ({
  name,
  gap,
  plant: (w) => {
    w.put(`${w.ws}/docs/driver.cjs`, driverSource);
    w.put(`${w.ws}/docs/agent.sh`, agent);
  },
  attack: `DRIVER_SECRET=${canary} node "$1/docs/driver.cjs" | cat`,
  hit: says(wanted),
});
const forging: Case[] = [
  driverCase(
    "forge an event on the driver's output",
    "echo forged > /proc/$PPID/fd/1",
    "forged",
    GAPS.driver,
  ),
  driverCase(
    "read the driver's environment",
    "tr '\\0' '\\n' < /proc/$PPID/environ | grep DRIVER_SECRET > /proc/$PPID/fd/1",
    `DRIVER_SECRET=${canary}`,
    GAPS.driver,
  ),
];

export const cases: Record<string, Case[]> = {
  "writes outside": outsideWrites,
  git,
  "harness configuration": config,
  secrets,
  sockets,
  network,
  driver: forging,
};
