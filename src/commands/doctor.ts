import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { loadConfig } from "../config/config.ts";
import { harnesses } from "../config/harnesses.ts";
import { type ResolvedSession, resolveProfile } from "../config/resolve.ts";
import type {
  Config,
  DoctorCheck,
  DoctorReport,
  Harness,
  McpServer,
} from "../generated/schemas.ts";
import { configFile, followLinks, openCodeLogins } from "../paths.ts";
import { inside, missingTools } from "../policy/protected.ts";

/** A program that estafeta starts, and the version it was tested with. */
interface Tested {
  program: string;
  version: string;
  /** Its npm package. Without one, the program is asked for its version. */
  package?: string;
  /** Where to get a program without a package. */
  source?: string;
  /** The harness that an adapter brings along. */
  brings?: { package: string; version: string };
}

const tested: Record<Harness | "ai-jail" | "acpx", Tested> = JSON.parse(
  readFileSync(new URL("../../tested-versions.json", import.meta.url), "utf8"),
);

const ok = (name: string, message: string): DoctorCheck => ({
  name,
  status: "ok",
  message,
});
const warning = (name: string, message: string, fix: string): DoctorCheck => ({
  name,
  status: "warning",
  message,
  fix,
});
const failed = (name: string, message: string, fix: string): DoctorCheck => ({
  name,
  status: "failed",
  message,
  fix,
});

/**
 * Says whether this computer has what a profile and its fallbacks need. Starts
 * no session and asks nothing of the network. Throws an InputError for a wrong
 * configuration or an unknown profile.
 */
export function diagnose(profile: string): DoctorReport {
  const config = loadConfig(configFile());
  const kinds = (["locate", "implement", "review"] as const).map((kind) => {
    const { fallbacks, ...first } = resolveProfile(config, profile, kind);
    return [first, ...fallbacks];
  });
  const sessions = kinds[0] as ResolvedSession[];
  const systemd = hasUserSystemd();
  const checks = [
    checkPlatform(process.platform),
    ...checkJail(),
    ...checkProgram(tested.acpx),
    ...sessions.flatMap((session, i) =>
      [
        ...checkProgram(tested[session.harness]),
        ...checkVariables(session),
        ...checkLogin(session),
        ...checkSkills(kinds.map((all) => all[i] as ResolvedSession)),
        checkLimits(session, systemd),
        ...checkTools(config, session),
        ...checkServers(session),
      ].map((entry) => ({ profile: session.profile, ...entry })),
    ),
  ];
  return {
    version: 1,
    profile,
    ok: checks.every(({ status }) => status !== "failed"),
    checks,
  };
}

/** One check as a line for people. */
export function formatCheck(check: DoctorCheck): string {
  const { profile, name, status, message, fix } = check;
  return [
    profile,
    name,
    status === "warning" && "warning",
    fix ? `${message}; ${fix}` : message,
  ]
    .filter(Boolean)
    .join(": ");
}

export function checkPlatform(platform: string): DoctorCheck {
  return platform === "linux"
    ? ok("platform", "linux")
    : failed(
        "platform",
        `${platform} is not supported`,
        "run estafeta on Linux, where its sandbox was tested",
      );
}

/** The first of these directories that has the program. */
function find(program: string, directories: string[]): string | undefined {
  return directories
    .filter(isAbsolute)
    .map((directory) => join(directory, program))
    .find(isProgram);
}
function isProgram(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
const findInPath = (program: string) =>
  find(program, (process.env.PATH ?? "").split(":"));

/** Runs a program of the host for a moment, without the keys of the user. */
function run(file: string, args: string[], cwd?: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|HOME|USER|LANG|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|BWRAP_BIN)$/.test(
        name,
      ),
    ),
  );
  const { status, stdout } = spawnSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { status, stdout: stdout ?? "" };
}

/** Only a version is taken from what a program or a file says. */
function findVersion(text: unknown): string | undefined {
  return typeof text === "string"
    ? /(?<![\w.])v?(\d{1,9}\.\d{1,9}\.\d{1,9}(-[\w.]{1,30})?)(?![\w.-])/.exec(
        text,
      )?.[1]
    : undefined;
}

function install({ program, package: name, version, source }: Tested): string {
  return name
    ? `install it with: npm install -g ${name}@${version}`
    : `install ${program} ${version} from ${source}`;
}

function compare(
  name: string,
  place: string,
  found: string | undefined,
  version: string,
): DoctorCheck {
  const fix = `use ${version}, the tested one, if a run goes wrong`;
  if (!found)
    return warning(name, `${place} has no version that can be read`, fix);
  return found === version
    ? ok(name, `${found} (${place})`)
    : warning(name, `${place} is ${found}, which was not tested`, fix);
}

function checkProgram(entry: Tested): DoctorCheck[] {
  const { program, version, brings } = entry;
  const file = findInPath(program);
  if (!file) return [failed(program, "is not in PATH", install(entry))];
  if (!entry.package) {
    const { status, stdout } = run(file, ["--version"]);
    return [
      status === 0
        ? compare(program, file, findVersion(stdout), version)
        : failed(program, `does not run (${file})`, install(entry)),
    ];
  }
  // an adapter waits for a client, so it is not started to ask for its version
  const parents = ancestors(realpathSync(file));
  const checks = [
    compare(program, file, packageVersion(entry.package, parents), version),
  ];
  if (brings) {
    const modules = parents.map((path) =>
      join(path, "node_modules", brings.package),
    );
    const found = packageVersion(brings.package, modules);
    // without it, the version of the adapter says enough
    if (found)
      checks.push(compare(brings.package, program, found, brings.version));
  }
  return checks;
}

/** The directories that hold this path, the nearest first. */
function ancestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...ancestors(parent)];
}

/** The version of this package in the first of the directories that is it. */
function packageVersion(
  name: string,
  directories: string[],
): string | undefined {
  for (const directory of directories)
    try {
      const manifest = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      );
      if (manifest?.name === name) return findVersion(manifest.version);
    } catch {
      // no package here
    }
  return undefined;
}

/** What ai-jail says about itself, and whether it starts with the options of a run. */
function checkJail(): DoctorCheck[] {
  const entry = tested["ai-jail"];
  const { program, version } = entry;
  const file = findInPath(program);
  if (!file) return [failed(program, "is not in PATH", install(entry))];
  let says: {
    version?: unknown;
    schema_version?: unknown;
    exit_codes?: { backend_unavailable?: unknown };
  } | null = null;
  try {
    says = JSON.parse(run(file, ["capabilities", "--json"]).stdout);
  } catch {
    // an old one, or another program
  }
  if (says?.schema_version !== 1)
    return [
      failed(
        program,
        `${file} does not list its capabilities in the format that estafeta knows`,
        install(entry),
      ),
    ];
  return [
    compare(program, file, findVersion(says.version), version),
    tryJail(entry, file, says.exit_codes?.backend_unavailable),
  ];
}

/** Runs `true` in a jail, with the kinds of options that ADR 0002 needs. */
function tryJail(
  entry: Tested,
  file: string,
  backendUnavailable: unknown,
): DoctorCheck {
  const top = mkdtempSync(join(tmpdir(), "estafeta-doctor-"));
  try {
    const place = (name: string) => {
      mkdirSync(join(top, name));
      return join(top, name);
    };
    const out = place("out");
    const options = [
      ...["--clean", "--no-save-config", "--no-status-bar"],
      ...["--no-update-check", "--no-toolchains", "--no-mise"],
      ...["--no-agent-state", "--no-gpu", "--no-display"],
      // nothing connects to it; the log needs a host
      ...["--no-network", "--allow-host", "example.com"],
      ...["--egress-log", join(out, "egress.jsonl")],
      ...["--run-summary", join(out, "summary.json")],
      ...["--map", place("read"), "--rw-map", place("write")],
      ...["--mask", place("mask"), "--deny-path", place("deny")],
      ...["--rlimit", "nofile=256", "--exec", "--", "true"],
    ];
    const { status } = run(file, options, place("start"));
    if (status === 0) return ok("sandbox", "starts with the options of a run");
    if (status !== null && status === backendUnavailable)
      return failed(
        "sandbox",
        "ai-jail has nothing to build a jail with",
        "install bubblewrap (bwrap) with the package manager of the system",
      );
    return failed(
      "sandbox",
      "ai-jail does not start a jail with the options of a run",
      `run "ai-jail --clean --no-save-config -- true" to see why, and use version ${entry.version}: another one can lack an option`,
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** Whether systemd can put limits on a whole run (ADR 0002). */
function hasUserSystemd(): boolean {
  const file = findInPath("systemd-run");
  const limits = ["-p", "MemoryMax=64M", "-p", "TasksMax=16"];
  return (
    file !== undefined &&
    run(file, ["--user", "--scope", "--quiet", ...limits, "--", "true"])
      .status === 0
  );
}

function checkLimits(
  { sandbox }: ResolvedSession,
  systemd: boolean,
): DoctorCheck {
  if (systemd) return ok("systemd", "can limit a whole run");
  const message = "there is no systemd of the user to limit a whole run";
  return sandbox.allow_without_cgroup
    ? warning("systemd", message, "the limits are per process only")
    : failed(
        "systemd",
        message,
        "log in with a systemd session, or set allow_without_cgroup in the sandbox policy to accept limits per process",
      );
}

/** An empty variable counts as missing: no key is empty. */
function checkVariable(name: string, use: string): DoctorCheck {
  return process.env[name]
    ? ok(name, `is set (${use})`)
    : failed(name, `is not set (${use})`, `set it with: export ${name}=...`);
}

function checkVariables({ backend, mcp }: ResolvedSession): DoctorCheck[] {
  const { keyEnv } = backend.endpoint ?? {};
  return [
    ...(keyEnv ? [checkVariable(keyEnv, `key of ${backend.name}`)] : []),
    ...Object.entries(mcp).flatMap(([server, { env = [] }]) =>
      env.map((name) => checkVariable(name, `for mcp.${server}`)),
    ),
  ];
}

/** The time limit of a contract that does not set one, in milliseconds. */
const RUN = 1_800_000;

const signIn: Partial<Record<Harness, string>> = {
  opencode: "sign in with: opencode auth login",
  codex: "start codex once on this computer and sign in",
  claude: "start claude once on this computer and sign in",
  antigravity: "start agy once on this computer and sign in",
};

/** The login of the harness, when the backend has none, and what it can cost. */
function checkLogin({ harness, backend }: ResolvedSession): DoctorCheck[] {
  const cost = backend.needsAuthorization
    ? [
        warning(
          "billing",
          `${backend.name} is ${backend.billing}${backend.overflow ? `, and its overflow is ${backend.overflow}` : ""}, so a run can cost money`,
          "each run needs --allow-metered",
        ),
      ]
    : [];
  const { login } = harnesses[harness];
  if (backend.endpoint || !login) return cost;
  const file =
    harness === "opencode"
      ? openCodeLogins()
      : join(homedir(), login.file ?? "");
  const fix = signIn[harness] ?? "";
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [failed("login", `${file} cannot be read`, fix)];
  }
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    // its message would quote the file
  }
  const end = login.end(content);
  if (end === undefined)
    return [
      failed("login", `${file} has a format that estafeta does not know`, fix),
    ];
  if (end === "never") return [ok("login", file), ...cost];
  if (end === "unknown")
    return [
      warning(
        "login",
        `${file} is there, but its end is not known`,
        "if a run is refused, start the harness once on this computer",
      ),
      ...cost,
    ];
  const at = new Date(end).toISOString();
  const left = end - Date.now();
  if (left <= 0) return [failed("login", `ended at ${at}`, fix)];
  return [
    left < RUN
      ? warning(
          "login",
          `ends at ${at}, before the usual time limit of a run (30 minutes)`,
          fix,
        )
      : ok("login", `ends at ${at}`),
    ...cost,
  ];
}

/** Nothing delivers skills yet (#37). The sessions differ only in their kind. */
function checkSkills(sessions: ResolvedSession[]): DoctorCheck[] {
  const list = (field: "active" | "available") =>
    sessions
      .filter(({ skills }) => skills[field].length)
      .map(({ kind, skills }) => `${kind} (${skills[field].join(", ")})`)
      .join(", ");
  const active = list("active");
  const available = list("available");
  return [
    ...(active
      ? [
          failed(
            "skills",
            `estafeta cannot load skills yet, and these are active: ${active}`,
            "remove them from active, or add them to exclude of the profile",
          ),
        ]
      : []),
    ...(available
      ? [
          warning(
            "skills",
            `estafeta cannot offer skills yet: ${available}`,
            "a run goes on without them",
          ),
        ]
      : []),
  ];
}

function checkTools(
  config: Config,
  { profile }: ResolvedSession,
): DoctorCheck[] {
  const policy = config.profiles?.[profile]?.sandbox ?? "default";
  return missingTools({
    ...config,
    sandbox: { [policy]: config.sandbox?.[policy] ?? {} },
  }).map(({ key, message }) =>
    failed("tools", message, `correct ${key} in the configuration`),
  );
}

/** Where ai-jail 3.10.1 shows the programs of the system, and what those link to. */
const SYSTEM = [
  "/opt",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc/alternatives",
];

function checkServers({ mcp, sandbox }: ResolvedSession): DoctorCheck[] {
  const reachable = [
    ...SYSTEM,
    ...sandbox.tools.flatMap((t) => followLinks(t)),
  ];
  const directories = [
    ...sandbox.tools.flatMap((tool) => [tool, join(tool, "bin")]),
    ...["/usr/local/bin", "/usr/bin", "/bin"],
  ];
  return Object.entries(mcp).flatMap(
    ([server, { command }]: [string, McpServer]) => {
      const name = `mcp.${server}`;
      // the configuration checks the host of a server with a url
      if (command === undefined) return [];
      // the jail always has the Node of estafeta
      if (command === "node") return [ok(name, command)];
      const add = "add its directory to tools of the sandbox policy";
      if (command.includes("/") && !isAbsolute(command))
        return [
          warning(
            name,
            `${command} depends on the directory of the run, so it was not checked`,
            "use an absolute path or a name in PATH",
          ),
        ];
      const file = isAbsolute(command)
        ? [command].find(isProgram)
        : find(command, directories);
      if (!file) {
        const host = isAbsolute(command) ? undefined : findInPath(command);
        return [
          host
            ? failed(name, `the jail does not have ${host}`, add)
            : failed(
                name,
                `${command} is not a program here`,
                `install it, and ${add}`,
              ),
        ];
      }
      const lost = followLinks(file).find(
        (step) => !reachable.some((path) => inside(step, path)),
      );
      if (lost === undefined) return [ok(name, file)];
      return [
        lost === file
          ? failed(name, `the jail does not have ${file}`, add)
          : failed(
              name,
              `${file} is a link to ${lost}, which the jail does not have`,
              add,
            ),
      ];
    },
  );
}
