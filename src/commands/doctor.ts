import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
} from "node:path";
import { loadConfig } from "../config/config.ts";
import { harnesses } from "../config/harnesses.ts";
import { type ResolvedSession, resolveProfile } from "../config/resolve.ts";
import type {
  Config,
  DoctorCheck,
  DoctorReport,
  Harness,
} from "../generated/schemas.ts";
import { configFile, openCodeLogins } from "../paths.ts";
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
        ...checkHarness(session.harness),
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
export const findInPath = (program: string) =>
  find(program, (process.env.PATH ?? "").split(":"));

/**
 * Runs a program of the host for a moment, without the keys of the user. It does
 * not start in the directory of the caller, whose files could change what it does.
 */
function run(file: string, args: string[], cwd = "/") {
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

function howToInstall({
  program,
  package: name,
  version,
  source,
}: Tested): string {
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
  if (!file) return [failed(program, "is not in PATH", howToInstall(entry))];
  if (!entry.package) {
    const { status, stdout } = run(file, ["--version"]);
    return [
      status === 0
        ? compare(program, file, findVersion(stdout), version)
        : failed(program, `does not run (${file})`, howToInstall(entry)),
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

/** Whether the program that estafeta starts for a harness is here. */
export const hasProgram = (harness: Harness) =>
  findInPath(tested[harness].program) !== undefined;
export const install = (harness: Harness) => howToInstall(tested[harness]);

export function checkHarness(harness: Harness): DoctorCheck[] {
  const checks = checkProgram(tested[harness]);
  return harness === "antigravity"
    ? [
        failed(
          harness,
          "estafeta does not run Antigravity yet, because the exact host of its models is not known (#102)",
          "use a profile with another harness",
        ),
        ...checks,
      ]
    : checks;
}

/** What ai-jail says about itself, and whether it starts with the options of a run. */
export function checkJail(): DoctorCheck[] {
  const entry = tested["ai-jail"];
  const { program, version } = entry;
  const file = findInPath(program);
  if (!file) return [failed(program, "is not in PATH", howToInstall(entry))];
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
        howToInstall(entry),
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
  let top: string;
  try {
    top = mkdtempSync(join(tmpdir(), "estafeta-doctor-"));
  } catch {
    return failed(
      "sandbox",
      `there can be no directory in ${tmpdir()} to try it`,
      "set TMPDIR to a directory that exists and that you can write to",
    );
  }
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
        "ai-jail cannot build a jail with bubblewrap (bwrap)",
        "install or repair bubblewrap with the package manager of the system",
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
  // an older systemd does not know all of them for a scope
  const limits = [
    "MemoryMax=64M",
    "MemorySwapMax=0",
    "TasksMax=16",
    "CPUQuota=100%",
    "OOMPolicy=kill",
  ].flatMap((limit) => ["-p", limit]);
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
  const message = "there is no systemd of the user that can limit a whole run";
  return sandbox.allow_without_cgroup
    ? warning("systemd", message, "the limits are per process only")
    : failed(
        "systemd",
        message,
        "use a session with a systemd of the user, version 253 or later, or set allow_without_cgroup in the sandbox policy to accept limits per process",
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

/** The program of the host that has the login of a harness. */
export const owner: Partial<Record<Harness, string>> = {
  codex: "codex",
  claude: "claude",
  antigravity: "agy",
};

/** The login of the harness, when the backend has none, and what it can cost. */
function checkLogin({
  harness,
  model,
  backend,
}: ResolvedSession): DoctorCheck[] {
  const { name } = backend;
  const cost = !backend.needsAuthorization
    ? []
    : backend.billing === "flat"
      ? [
          warning(
            "billing",
            `the plan of ${name} may charge after its limit`,
            `look at the setting of the account and write overflow = "refuse" in backends.${name}, or allow each run to cost money with --allow-metered`,
          ),
        ]
      : [
          warning(
            "billing",
            `${name} is ${backend.billing}, so a run costs money`,
            "allow each run with --allow-metered",
          ),
        ];
  const { login } = harnesses[harness];
  if (backend.endpoint || !login) return cost;
  if (harness === "opencode" && !/^opencode(-go)?\//.test(model))
    return [
      failed(
        "login",
        "the model belongs to a service whose login estafeta does not take",
        "use a model id that starts with opencode-go/ or opencode/",
      ),
      ...cost,
    ];
  const file =
    harness === "opencode"
      ? openCodeLogins()
      : join(homedir(), login.file ?? "");
  const start = `start ${owner[harness]} once on this computer`;
  const signIn =
    harness === "opencode"
      ? "sign in with: opencode auth login"
      : `${start} and sign in`;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [failed("login", `${file} cannot be read`, signIn)];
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
      failed(
        "login",
        `${file} has a format that estafeta does not know`,
        signIn,
      ),
    ];
  if (end === "never") return [ok("login", file), ...cost];
  if (end === "unknown")
    return [
      warning(
        "login",
        `${file} is there, but its end is not known`,
        `if a run is refused, ${start}`,
      ),
      ...cost,
    ];
  const at = new Date(end).toISOString();
  const left = end - Date.now();
  const renew = `${start}, which renews it`;
  if (left <= 0) return [failed("login", `ended at ${at}`, renew)];
  return [
    left < RUN
      ? warning(
          "login",
          `ends at ${at}, before the usual time limit of a run (30 minutes)`,
          renew,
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

/**
 * Where a path leads to a place that the jail does not have. The jail has a
 * tool only under the name in the configuration, not where that leads to.
 */
export function missingInJail(
  path: string,
  tools: string[],
): string | undefined {
  const roots = [...SYSTEM, ...tools];
  const rest = path.split("/").filter(Boolean).reverse();
  let at = "/";
  let links = 0;
  for (let part = rest.pop(); part !== undefined; part = rest.pop()) {
    if (part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    const holders = roots
      .filter((root) => inside(next, root))
      .sort((a, b) => b.length - a.length);
    if (!holders.length) {
      // a directory above a root is there, but only as the way to it
      if (!roots.some((root) => inside(root, next)))
        return join(next, ...rest.reverse());
      at = next;
      continue;
    }
    // a tool is mounted as a directory, but inside another one it stays what it is there
    const holder = holders.find((root) => root !== next);
    const target = holder
      ? readLink(join(real(holder), relative(holder, next)))
      : SYSTEM.includes(next)
        ? readLink(next)
        : undefined;
    if (target === undefined) at = next;
    else if (++links > 40) return next;
    else {
      if (isAbsolute(target)) at = "/";
      rest.push(...target.split("/").filter(Boolean).reverse());
    }
  }
  return roots.some((root) => inside(at, root)) ? undefined : at;
}
/** `/bin` can be a link itself, and the jail has it as one. */
function real(root: string): string {
  if (SYSTEM.includes(root)) return root;
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}
function readLink(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/** Programs that fetch what they run, and from where. */
const fetchers: Record<string, string[]> = {
  npx: ["registry.npmjs.org"],
  bunx: ["registry.npmjs.org"],
  uvx: ["pypi.org", "files.pythonhosted.org"],
};

function checkServers({ mcp, sandbox }: ResolvedSession): DoctorCheck[] {
  const { tools } = sandbox;
  const directories = [
    ...tools.flatMap((tool) => [tool, join(tool, "bin")]),
    ...["/usr/local/bin", "/usr/bin", "/bin"],
  ];
  return Object.entries(mcp).flatMap(
    // the configuration checks the host of a server with a url
    ([server, { command }]) =>
      command === undefined
        ? []
        : [checkCommand(`mcp.${server}`, command, directories, sandbox)],
  );
}

/** The command can hold a key by mistake, so only a program that exists is named. */
function checkCommand(
  name: string,
  command: string,
  directories: string[],
  { tools, allow_hosts }: ResolvedSession["sandbox"],
): DoctorCheck {
  // the jail always has the Node of estafeta
  if (command === "node") return ok(name, command);
  const add = "add its directory to tools of the sandbox policy";
  const file = isAbsolute(command)
    ? [command].find(isProgram)
    : command.includes("/")
      ? undefined
      : find(command, directories);
  if (!file) {
    if (/\s/.test(command))
      return failed(
        name,
        "its command has a space and is not a program",
        "put only the program in command, and the rest in args",
      );
    if (command.includes("/") && !isAbsolute(command))
      return warning(
        name,
        "its command depends on the directory of the run, so it was not checked",
        "use an absolute path or the name of a program",
      );
    const host = isAbsolute(command) ? undefined : findInPath(command);
    return host
      ? failed(name, `the jail does not have ${host}`, add)
      : failed(
          name,
          "its command is not a program here",
          `install it, and ${add}`,
        );
  }
  const missing = missingInJail(file, tools);
  if (missing !== undefined)
    return failed(
      name,
      missing === normalize(file)
        ? `the jail does not have ${file}`
        : `${file} is a link to ${missing}, which the jail does not have`,
      add,
    );
  const hosts = (fetchers[basename(file)] ?? []).filter(
    (host) => !allow_hosts.includes(host),
  );
  return hosts.length
    ? warning(
        name,
        `${file} gets its package from ${hosts.join(" and ")}, which the jail does not reach`,
        "install the server and name its program, or add what is missing to allow_hosts of the sandbox policy",
      )
    : ok(name, file);
}
