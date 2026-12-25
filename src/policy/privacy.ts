import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import type { Config } from "../generated/schemas.ts";
import { configFile, expandHome, followLinks } from "../paths.ts";
import type { Problem } from "../validation.ts";

// the other one resolves "link/.." as text, and the kernel does not
const realpath = realpathSync.native;

/** What privacy rules match on. */
export interface Repository {
  /** Real paths: the workspace, the root of its worktree and the main repository. */
  paths: string[];
  /**
   * The real paths that rules must cover, each of them, to replace the default:
   * the workspace, and the main repository of a linked worktree.
   */
  places: string[];
  /** Other paths of the workspace and the root, through each symlink on the way. */
  aliases: string[];
  /** The addresses that git uses for the named remotes, as `host/path`. */
  remotes: string[];
  /** Addresses that are only written somewhere: before a rewrite, or in a branch. */
  mentions: string[];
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

/**
 * Finds out which repository a workspace belongs to. Throws when git cannot tell.
 * With `history`, a session sees every directory of the repository in its .git,
 * so a rule for the workspace alone does not replace the default. With
 * `workTree`, git takes that directory instead of the one in its configuration.
 */
export function findRepository(
  workspace: string,
  { history = false, workTree }: { history?: boolean; workTree?: string } = {},
): Repository {
  const cwd = realpath(workspace);
  if (!statSync(cwd).isDirectory()) throw new Error("is not a directory");
  const run: Git = workTree
    ? (at, ...args) => git(at, `--work-tree=${workTree}`, ...args)
    : git;
  checkNearest(cwd);
  const paths = new Set([cwd]);
  // process.cwd() has lost its symlinks, but the shell keeps them in PWD
  const aliases = new Set(
    [workspace, process.env.PWD ?? cwd]
      .flatMap((path) => followLinks(path))
      .filter(
        (path) => path !== cwd && existsSync(path) && realpath(path) === cwd,
      ),
  );
  const root = run(cwd, "rev-parse", "--path-format=absolute", "--git-dir");
  if (root.status !== 0) {
    if (/not a git repository/.test(root.stderr) && !hasGit(cwd))
      return {
        paths: [cwd],
        places: [cwd],
        aliases: [...aliases],
        remotes: [],
        mentions: [],
        detached: false,
      };
    throw new Error(`git cannot read ${cwd}: ${root.stderr.trim()}`);
  }
  let place = cwd;
  const top = run(cwd, "rev-parse", "--show-toplevel");
  if (top.status === 0) {
    const path = realpath(line(top.stdout));
    if (history) {
      paths.delete(cwd);
      place = path;
    }
    paths.add(path);
    const below = `/${relative(path, cwd)}`;
    for (const alias of [...aliases])
      if (alias.endsWith(below)) aliases.add(alias.slice(0, -below.length));
  }
  const main = findMain(cwd, run);
  for (const path of main.paths) paths.add(path);
  return {
    paths: [...paths],
    places: [place, ...main.places],
    aliases: [...aliases],
    ...findRemotes(cwd, run),
    detached: main.detached,
  };
}

/**
 * Where the main repository is, also from a linked worktree. `places` holds
 * where its files are when that is not here.
 */
function findMain(
  cwd: string,
  run: Git = git,
): Pick<Repository, "paths" | "places" | "detached"> {
  const askIn = (from: string, ...args: string[]) =>
    line(must(run(from, "rev-parse", "--path-format=absolute", ...args)));
  const ask = (...args: string[]) => askIn(cwd, ...args);
  const gitDir = realpath(ask("--git-dir"));
  const common = realpath(ask("--git-common-dir"));
  const setting = (...args: string[]) =>
    ["config", "config.worktree"]
      .map((name) => join(common, name))
      .filter((file) => existsSync(file))
      .map((file) => line(run(cwd, "config", "--file", file, ...args).stdout))
      .findLast(Boolean);

  const bare = () => setting("--type=bool", "--get", "core.bare") === "true";
  // core.worktree can be out of date, or name any directory
  const isMain = (path: string) => {
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return false;
    const { status, stdout } = git(path, "rev-parse", "--absolute-git-dir");
    return status === 0 && realpath(line(stdout)) === common;
  };

  const usual = common.endsWith("/.git");
  const paths = [usual ? dirname(common) : common];
  const linked = gitDir !== common;
  let files = paths;
  // a submodule keeps its .git elsewhere and says here where its files are
  const worktree = setting("--get", "core.worktree");
  if (worktree) {
    const path = resolve(common, worktree);
    files = [existsSync(path) ? realpath(path) : path];
    paths.push(...files);
  }
  const places = linked ? [...files] : [];
  let detached = linked && !usual && !worktree && !bare();
  // a submodule in a linked worktree of its superproject has a place in the main
  // one, and so has a linked worktree made from that submodule
  const main = linked && worktree ? files.filter(isMain) : [];
  for (const from of [cwd, ...main]) {
    const above = askIn(from, "--show-superproject-working-tree");
    if (!above) continue;
    const parent = findMain(above);
    const place = relative(
      realpath(above),
      realpath(askIn(from, "--show-toplevel")),
    );
    paths.push(...parent.paths.map((path) => join(path, place)));
    places.push(...parent.places.map((path) => join(path, place)));
    detached ||= parent.detached;
  }
  return { paths, places, detached };
}

/** The addresses for fetching and pushing, and others that the configuration names. */
function findRemotes(
  cwd: string,
  git: Git,
): Pick<Repository, "remotes" | "mentions"> {
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const remotes: string[] = [];
  const mentions: string[] = [];
  const names = lines(must(git(cwd, "remote")));
  for (const name of names) {
    const written = ["url", "pushurl"].flatMap((key) =>
      lines(git(cwd, "config", "--get-all", `remote.${name}.${key}`).stdout),
    );
    if (!written.length) continue;
    mentions.push(...written);
    remotes.push(
      ...lines(must(git(cwd, "remote", "get-url", "--all", name))),
      ...lines(must(git(cwd, "remote", "get-url", "--push", "--all", name))),
    );
  }
  // a branch can name an address instead of a remote
  const direct = git(
    cwd,
    "config",
    "--null",
    "--get-regexp",
    "^(branch\\..*\\.(remote|pushremote)|remote\\.pushdefault)$",
  );
  for (const entry of direct.stdout.split("\0")) {
    const url = entry.split("\n")[1];
    if (!url || url === "." || names.includes(url)) continue;
    mentions.push(
      url,
      line(must(git(cwd, "ls-remote", "--get-url", "--", url))),
    );
  }
  const unique = (urls: string[]) => [...new Set(urls.map(normalizeRemote))];
  return { remotes: unique(remotes), mentions: unique(mentions) };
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
  const rules = Object.entries(named).filter(([, rule]) =>
    applies(rule, repository),
  );
  if (
    fallback &&
    !replaceDefault(
      rules.map(([, rule]) => rule),
      repository,
    )
  )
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

/** Whether the rule is about the workspace, or may be about a part of it. */
function applies(
  rule: Rule,
  { paths, aliases, remotes, mentions, detached }: Repository,
): boolean {
  const known = globs(rule);
  const all = [...paths, ...aliases];
  return (
    (detached && known.length > 0) ||
    known.some((glob) =>
      all.some((path) => covers(glob, path) || reachesInto(glob, path)),
    ) ||
    [...remotes, ...mentions].some((remote) => coversRemote(rule, remote))
  );
}

/**
 * Whether these rules say enough to leave the default out: together they cover
 * the whole workspace and its main repository by their real paths, or they know
 * every remote. A link, a linked worktree, a branch or one public remote must
 * not open a private repository.
 */
function replaceDefault(
  rules: Rule[],
  { places, remotes, detached }: Repository,
): boolean {
  const known = rules.flatMap(globs);
  return (
    (!detached &&
      places.every((path) => known.some((glob) => covers(glob, path)))) ||
    (remotes.length > 0 &&
      remotes.every((remote) =>
        rules.some((rule) => coversRemote(rule, remote)),
      ))
  );
}

const coversRemote = (rule: Rule, remote: string) =>
  (rule.remotes ?? []).some((glob) => covers(normalizeRemote(glob), remote));

const globs = (rule: Rule) => (rule.paths ?? []).flatMap(canonical);

/** The rule paths that do not exist up to their first wildcard: probably typing errors. */
export function missingPaths({ privacy = {} }: Config): Problem[] {
  return Object.entries(privacy).flatMap(([name, { paths = [] }]) =>
    paths.flatMap((glob, i) => {
      const start = beforeGlob(expandHome(glob));
      return existsSync(start)
        ? []
        : [
            {
              key: `privacy.${name}.paths[${i}]`,
              message: `${start} does not exist, so the rule protects nothing there`,
            },
          ];
    }),
  );
}

/** A path glob as written and with the symlinks of its fixed part resolved. */
function canonical(glob: string): string[] {
  const full = expandHome(glob);
  const clean = full.length > 1 ? full.replace(/\/+$/, "") : full;
  const start = beforeGlob(clean);
  if (!existsSync(start)) return [clean];
  return [clean, join(realpath(start), clean.slice(start.length))];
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
export function normalizeRemote(address: string): string {
  // `git::https://...` names the helper that git uses for the address
  const url = address.replace(/^(?:[a-z0-9][a-z0-9+.-]*::)+/i, "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]*)(?::\d*)?(\/.*)?$/i;
  const short = /^(?:[^/@]*@)?([^/:]+):(.*)$/;
  // the short form with a port: [git@host:22]:path
  const port = /^\[(?:[^/\]]*@)?([^/:\]]+)(?::\d+)?\]:(.*)$/;
  const found = scheme.exec(url) ?? port.exec(url) ?? short.exec(url);
  const text = found ? `${found[1]}/${found[2] ?? ""}` : url;
  return (
    text
      .replace(/\/{2,}/g, "/")
      // a host can end with the dot of the DNS root
      .replace(/^([^/]*[^/.])\.(?=\/|$)/, "$1")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .toLowerCase()
  );
}

type Git = typeof git;

/**
 * Throws when git does not accept the nearest repository. It would go on to the
 * one above, and answer for that.
 */
function checkNearest(cwd: string): void {
  for (let at = cwd; ; at = dirname(at)) {
    if (isRepository(at)) {
      const { status, stderr } = git(
        at,
        "rev-parse",
        "--resolve-git-dir",
        ownGit(at) ?? at,
      );
      if (status === 0) return;
      throw new Error(`git cannot read ${at}: ${stderr.trim()}`);
    }
    if (dirname(at) === at) return;
  }
}

/**
 * Whether a directory is the top of a working tree or a bare repository. One
 * without HEAD has its objects still, and git then says that it is broken.
 * Source code can have directories with the names `objects` and `refs` too.
 */
export function isRepository(path: string): boolean {
  const has = (...names: string[]) => exists(join(path, ...names));
  return (
    ownGit(path) !== undefined ||
    (has("objects") &&
      has("refs") &&
      (has("HEAD") || has("objects", "info") || has("objects", "pack")))
  );
}

/** Whether something is there, also a link to nowhere. Nothing is below a file. */
export function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The .git of a directory. For git, an empty one is not there. */
function ownGit(path: string): string | undefined {
  const own = join(path, ".git");
  if (!exists(own)) return undefined;
  return lstatSync(own).isDirectory() && isEmpty(own) ? undefined : own;
}

/** One that cannot be read is for git to judge. */
function isEmpty(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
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

/** Runs git without what the environment or the workspace could make it do. */
export function git(cwd: string, ...args: string[]) {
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
    env: {
      ...env,
      LC_ALL: "C",
      // an object that is missing would be fetched, with what the repository
      // itself says about the server and the programs for that
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1",
    },
    // a list of ignored files can be long
    maxBuffer: 2 ** 28,
  });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    throw new Error("git was not found; install it or add it to PATH");
  if (run.error)
    throw new Error(`git cannot run in ${cwd}: ${run.error.message}`);
  return run;
}

function must({ status, stdout, stderr }: ReturnType<typeof git>): string {
  if (status !== 0) throw new Error(`git failed: ${stderr.trim()}`);
  return stdout;
}

const line = (text: string) => text.replace(/\n$/, "");
