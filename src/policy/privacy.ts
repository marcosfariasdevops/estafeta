import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, relative, resolve } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import type { Config } from "../generated/schemas.ts";
import { configFile } from "../paths.ts";

/** What privacy rules match on. */
export interface Repository {
  /** Real paths: the workspace, the root of its worktree and the main repository. */
  paths: string[];
  /** The same workspace and root as the user wrote them, through symlinks. */
  aliases: string[];
  /** Remotes as `host/path`. */
  remotes: string[];
  /** Git no longer knows where the main repository of this linked worktree is. */
  detached: boolean;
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
  // process.cwd() has lost its symlinks, but the shell keeps them in PWD
  const aliases = new Set(
    [resolve(workspace), resolve(process.env.PWD ?? cwd)].filter(
      (path) => path !== cwd && existsSync(path) && realpathSync(path) === cwd,
    ),
  );
  const root = git(cwd, "rev-parse", "--path-format=absolute", "--git-dir");
  if (root.status !== 0) {
    if (/not a git repository/.test(root.stderr) && !hasGit(cwd))
      return {
        paths: [cwd],
        aliases: [...aliases],
        remotes: [],
        detached: false,
      };
    throw new Error(`git cannot read ${cwd}: ${root.stderr.trim()}`);
  }
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (top.status === 0) {
    const path = realpathSync(line(top.stdout));
    paths.add(path);
    const below = `/${relative(path, cwd)}`;
    for (const alias of [...aliases])
      if (alias.endsWith(below)) aliases.add(alias.slice(0, -below.length));
  }
  const main = findMain(cwd, realpathSync(line(root.stdout)));
  for (const path of main.paths) paths.add(path);
  return {
    paths: [...paths],
    aliases: [...aliases],
    remotes: findRemotes(cwd),
    detached: main.detached,
  };
}

/** Where the main repository is, also from a linked worktree. */
function findMain(cwd: string, gitDir: string) {
  const common = realpathSync(
    line(
      must(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")),
    ),
  );
  const setting = (...args: string[]) =>
    ["config", "config.worktree"]
      .map((name) => join(common, name))
      .filter((file) => existsSync(file))
      .map((file) => line(git(cwd, "config", "--file", file, ...args).stdout))
      .findLast(Boolean);

  const usual = common.endsWith("/.git");
  const paths = [usual ? dirname(common) : common];
  // a submodule keeps its .git elsewhere and says here where its files are
  const worktree = setting("--get", "core.worktree");
  if (worktree) {
    const path = resolve(common, worktree);
    paths.push(existsSync(path) ? realpathSync(path) : path);
  }
  const bare = setting("--type=bool", "--get", "core.bare") === "true";
  return {
    paths,
    detached: gitDir !== common && !usual && !worktree && !bare,
  };
}

/** Every address for fetching and pushing, as written and as git rewrites it. */
function findRemotes(cwd: string): string[] {
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const urls: string[] = [];
  const names = lines(must(git(cwd, "remote")));
  for (const name of names) {
    const written = ["url", "pushurl"].flatMap((key) =>
      lines(git(cwd, "config", "--get-all", `remote.${name}.${key}`).stdout),
    );
    if (!written.length) continue;
    urls.push(
      ...written,
      ...lines(must(git(cwd, "remote", "get-url", "--all", name))),
      ...lines(must(git(cwd, "remote", "get-url", "--push", "--all", name))),
    );
  }
  // a branch can name an address instead of a remote
  const direct = git(
    cwd,
    "config",
    "--get-regexp",
    "^(branch\\..*\\.(remote|pushremote)|remote\\.pushdefault)$",
  );
  for (const entry of lines(direct.stdout)) {
    const url = entry.slice(entry.lastIndexOf(" ") + 1);
    if (url === "." || names.includes(url)) continue;
    urls.push(url, line(must(git(cwd, "ls-remote", "--get-url", "--", url))));
  }
  return [...new Set(urls.map(normalizeRemote))];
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
  const same = (name: string) => name.toLowerCase() === provider.toLowerCase();
  const { default: fallback, ...named } = config.privacy ?? {};
  const rules = Object.entries(named).filter(
    ([, rule]) => covered(rule, repository) || touched(rule, repository),
  );
  // a rule about only a part of the workspace does not replace the default
  if (fallback && !rules.some(([, rule]) => covered(rule, repository)))
    rules.push(["default", fallback]);
  for (const [rule, { allow, deny }] of rules) {
    const reason = same("unknown")
      ? "nobody can tell who receives the code"
      : deny?.some(same)
        ? `it denies ${provider}`
        : allow && !allow.some(same)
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

/** Whether the rule is about the whole workspace. */
function covered(rule: Rule, { paths, remotes }: Repository): boolean {
  return (
    globs(rule).some((glob) => paths.some((path) => covers(glob, path))) ||
    (rule.remotes ?? []).some((glob) =>
      remotes.some((remote) => covers(normalizeRemote(glob), remote)),
    )
  );
}

/** Whether the rule may be about the workspace or a part of it. */
function touched(
  rule: Rule,
  { paths, aliases, detached }: Repository,
): boolean {
  const known = globs(rule);
  return (
    (detached && known.length > 0) ||
    known.some(
      (glob) =>
        aliases.some((path) => covers(glob, path)) ||
        [...paths, ...aliases].some((path) => reachesInto(glob, path)),
    )
  );
}

const globs = (rule: Rule) => (rule.paths ?? []).flatMap(canonical);

/** A path glob as written and with the symlinks of its fixed part resolved. */
function canonical(glob: string): string[] {
  const full = normalize(
    glob.startsWith("~/") ? join(homedir(), glob.slice(2)) : glob,
  );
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

/**
 * Whether the glob matches the text or a directory above it. `*` and `?` stay
 * within one part of the path, `**` does not.
 */
function covers(glob: string, text: string): boolean {
  return walk(glob, text).places.some(
    (at) => at === text.length || text[at] === "/" || text[at - 1] === "/",
  );
}

/** Whether the glob can match something below this directory. */
function reachesInto(glob: string, directory: string): boolean {
  return walk(glob, directory.replace(/\/*$/, "/")).beyond;
}

/**
 * The places in the text where the glob can end, and whether it can go on
 * beyond the text. Not a regular expression, because many wildcards would make
 * one very slow.
 */
function walk(glob: string, text: string) {
  let places = new Set([0]);
  let beyond = false;
  for (const part of glob.split(/(\*\*\/|\*\*|\*|\?)/).filter(Boolean)) {
    for (const at of places) beyond ||= part.startsWith(text.slice(at));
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
  return { places: [...places], beyond };
}

/** `git@Host:Acme/x.git` and `https://user@host/acme/x` become `host/acme/x`. */
export function normalizeRemote(url: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]*)(?::\d*)?(\/.*)?$/i;
  const short = /^(?:[^/@]*@)?([^/:]+):(.*)$/;
  // the short form with a port: [git@host:22]:path
  const port = /^\[(?:[^/\]]*@)?([^/:\]]+)(?::\d+)?\]:(.*)$/;
  const found = scheme.exec(url) ?? port.exec(url) ?? short.exec(url);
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
    // a link to nowhere counts: its repository may be on a disk that is missing
    lstatSync(join(directory, ".git"), { throwIfNoEntry: false }) !==
      undefined ||
    (parent !== directory && hasGit(parent))
  );
}

function git(cwd: string, ...args: string[]) {
  // GIT_DIR and its relatives would point git at another repository; the
  // user's configuration can live elsewhere and holds rewrites of addresses
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("GIT_") ||
        /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/.test(name),
    ),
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
