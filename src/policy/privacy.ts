import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import type { Config } from "../generated/schemas.ts";
import { configFile } from "../paths.ts";

/** What privacy rules match on. */
export interface Repository {
  /** Real paths: the workspace, the root of its worktree and the main repository. */
  paths: string[];
  /** Remotes as `host/path`. */
  remotes: string[];
}

/** Why a provider may not receive the code of a repository. */
export interface Refusal {
  provider: string;
  /** The name of the rule in the configuration. */
  rule: string;
  message: string;
}

/** Finds out which repository a workspace belongs to. Throws when git cannot tell. */
export function findRepository(workspace: string): Repository {
  const cwd = realpathSync(workspace);
  const paths = new Set([cwd]);
  const root = git(cwd, "rev-parse", "--path-format=absolute", "--git-dir");
  if (root.status !== 0) {
    if (/not a git repository/.test(root.stderr) && !hasGit(cwd))
      return { paths: [cwd], remotes: [] };
    throw new Error(`git cannot read ${cwd}: ${root.stderr.trim()}`);
  }
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (top.status === 0) paths.add(realpathSync(line(top.stdout)));
  // the .git of the main repository, also from a linked worktree
  const common = realpathSync(
    line(
      must(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")),
    ),
  );
  paths.add(common.endsWith("/.git") ? dirname(common) : common);

  const remotes = new Set<string>();
  for (const name of must(git(cwd, "remote")).split("\n").filter(Boolean)) {
    // with the rewrites of the user's git configuration, and without the network
    remotes.add(
      normalizeRemote(line(must(git(cwd, "ls-remote", "--get-url", name)))),
    );
    for (const key of ["url", "pushurl"]) {
      const { stdout } = git(
        cwd,
        "config",
        "--get-all",
        `remote.${name}.${key}`,
      );
      for (const url of stdout.split("\n").filter(Boolean))
        remotes.add(normalizeRemote(url));
    }
  }
  return { paths: [...paths], remotes: [...remotes] };
}

/**
 * Whether the rules let this session run on the repository; undefined when
 * they do. Ask before every session: first, fallback and review.
 */
export function refuseSession(
  config: Config,
  repository: Repository,
  { profile, backend }: Pick<ResolvedSession, "profile" | "backend">,
  file = configFile(),
): Refusal | undefined {
  const { provider } = backend;
  const { default: fallback, ...named } = config.privacy ?? {};
  let rules = Object.entries(named).filter(([, rule]) =>
    applies(rule, repository),
  );
  if (!rules.length && fallback) rules = [["default", fallback]];
  for (const [rule, { allow, deny }] of rules) {
    const reason =
      provider === "unknown"
        ? "nobody can tell who receives the code"
        : deny?.includes(provider)
          ? `it denies ${provider}`
          : allow && !allow.includes(provider)
            ? `it allows only: ${allow.join(", ") || "nobody"}`
            : undefined;
    if (reason)
      return {
        provider,
        rule,
        message: `profile ${profile} sends code to ${provider}, and privacy.${rule} in ${file} forbids it here: ${reason}`,
      };
  }
  return undefined;
}

type Rule = NonNullable<Config["privacy"]>[string];

function applies(rule: Rule, { paths, remotes }: Repository): boolean {
  return (
    (rule.paths ?? []).some((glob) =>
      canonical(glob).some(
        (known) =>
          paths.some((path) => covers(known, path)) ||
          // the workspace holds the directory that the rule is about
          paths.some((path) => inside(beforeGlob(known), path)),
      ),
    ) ||
    (rule.remotes ?? []).some((glob) =>
      remotes.some((remote) => covers(glob.toLowerCase(), remote)),
    )
  );
}

/** A path glob as written and with the symlinks of its fixed part resolved. */
function canonical(glob: string): string[] {
  const full = glob.startsWith("~/") ? join(homedir(), glob.slice(2)) : glob;
  const clean = full.length > 1 ? full.replace(/\/+$/, "") : full;
  const start = beforeGlob(clean);
  if (!existsSync(start)) return [clean];
  return [clean, join(realpathSync(start), clean.slice(start.length))];
}

/** The directories of a glob before its first wildcard. */
function beforeGlob(glob: string): string {
  const parts = glob.split("/");
  const wild = parts.findIndex((part) => /[*?]/.test(part));
  return wild < 0 ? glob : parts.slice(0, wild).join("/") || "/";
}

function inside(path: string, parent: string): boolean {
  const way = relative(parent, path);
  return way !== ".." && !way.startsWith("../");
}

/**
 * Whether the glob matches the text or a directory above it. `*` and `?` stay
 * within one part of the path, `**` does not.
 */
function covers(glob: string, text: string): boolean {
  // the places in the text that the glob can have reached so far; not a
  // regular expression, because many wildcards would make one very slow
  let places = new Set([0]);
  for (const part of glob.split(/(\*\*\/|\*\*|\*|\?)/).filter(Boolean)) {
    if (part === "*" || part === "**") {
      // a set also visits what is added on the way
      for (const at of places)
        if (at < text.length && (part === "**" || text[at] !== "/"))
          places.add(at + 1);
      continue;
    }
    const next = new Set<number>();
    if (part === "**/") {
      for (const at of places) next.add(at);
      for (let at = Math.min(...places) + 1; at <= text.length; at++)
        if (text[at - 1] === "/") next.add(at);
    } else
      for (const at of places)
        if (
          part === "?"
            ? text[at] && text[at] !== "/"
            : text.startsWith(part, at)
        )
          next.add(at + part.length);
    places = next;
  }
  return [...places].some(
    (at) => at === text.length || text[at] === "/" || text[at - 1] === "/",
  );
}

/** `git@Host:Acme/x.git` and `https://user@host/acme/x` become `host/acme/x`. */
export function normalizeRemote(url: string): string {
  const scheme =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:]*)(?::\d*)?(\/.*)?$/i;
  const short = /^(?:[^/@]*@)?([^/:]+):(.*)$/;
  const found = scheme.exec(url) ?? short.exec(url);
  const text = found ? `${found[1]}/${found[2] ?? ""}` : url;
  return text
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function hasGit(directory: string): boolean {
  const parent = dirname(directory);
  return (
    existsSync(join(directory, ".git")) ||
    (parent !== directory && hasGit(parent))
  );
}

function git(cwd: string, ...args: string[]) {
  // GIT_DIR and its relatives would point git at another repository
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const run = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, LC_ALL: "C" },
  });
  if (run.error) throw run.error;
  return run;
}

function must({ status, stdout, stderr }: ReturnType<typeof git>): string {
  if (status !== 0) throw new Error(`git failed: ${stderr.trim()}`);
  return stdout;
}

const line = (text: string) => text.replace(/\n$/, "");
