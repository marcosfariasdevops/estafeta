import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import type {
  ImplementContract,
  LocateContract,
} from "../contracts/contract.ts";
import type { Config } from "../generated/schemas.ts";
import {
  findRepository,
  git,
  type Refusal,
  type Repository,
  refuseSession,
} from "./privacy.ts";
import { inside } from "./protected.ts";

/** What a contract says about the files that a session sees. */
export type Scope = Pick<LocateContract, "cwd" | "history" | "read" | "deny"> &
  Partial<Pick<ImplementContract, "write" | "scratch">>;

/** A repository whose code a session sees, and where it is. */
export interface Part {
  path: string;
  repository: Repository;
}

/**
 * The repository of the workspace, first, and each submodule and nested clone
 * that the contract shows to a session: they can have a rule of their own. What
 * the jail leaves out is not judged: denied paths, and paths that git ignores
 * and the contract does not name (ADR 0002). Throws when git or the system
 * cannot tell. Ask once, before the run changes anything.
 */
export function findRepositories(scope: Scope): Part[] {
  const { cwd, history, read = ["."], deny = [], write, scratch } = scope;
  const parts = new Map<string, Part>();
  const ignored = new Set<string>();
  /** `name` is the path as the user wrote it: a rule can be about a link in it. */
  const judge = (path: string, name: string, history = false) => {
    if (parts.has(path)) return;
    parts.set(path, { path, repository: findRepository(name, { history }) });
    for (const entry of listIgnored(path)) ignored.add(join(path, entry));
  };
  const workspace = realpathSync.native(cwd);
  judge(workspace, cwd, history);
  const nameOf = (path: string) =>
    // not join(), which reads "link/.." as text
    inside(path, workspace) ? `${cwd}/${relative(workspace, path)}` : path;

  const denied = new Set(deny.map((path) => resolve(workspace, path)));
  const seen = new Set<string>();
  const walk = (top: string) => {
    const left = [top];
    for (let path = left.pop(); path !== undefined; path = left.pop()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const entries = list(path);
      if (hasRepository(entries)) judge(path, nameOf(path));
      for (const entry of entries) {
        const next = join(path, entry.name);
        // a link leads only to what the jail has, and .git is not in it
        if (!entry.isDirectory() || entry.name === ".git") continue;
        if (!denied.has(next) && !ignored.has(next)) left.push(next);
      }
    }
  };

  const passed = new Set([workspace]);
  for (const path of [...read, ...(write ?? []), ...(scratch ?? [])]) {
    const full = resolve(workspace, path);
    if ([...denied].some((place) => inside(full, place))) continue;
    const above: string[] = [];
    for (let at = dirname(full); inside(at, workspace); at = dirname(at)) {
      if (passed.has(at)) break;
      passed.add(at);
      above.push(at);
    }
    for (const at of above.reverse())
      if (exists(join(at, ".git"))) judge(realpathSync.native(at), nameOf(at));
    if (!exists(full)) continue;
    const real = realpathSync.native(full);
    const isDirectory = lstatSync(real).isDirectory();
    if (real !== full) {
      // the mounts refuse such a path, but nothing here depends on that
      const name = nameOf(full);
      if (isDirectory) judge(real, name);
      else judge(dirname(real), dirname(real));
    }
    if (isDirectory) walk(real);
  }
  if (history)
    for (const path of storedModules(workspace)) judge(path, path, true);
  return [...parts.values()];
}

/** The first rule that keeps this session from one of the repositories. */
export function refuseParts(
  config: Config,
  parts: Part[],
  session: Pick<ResolvedSession, "profile" | "backend">,
  file?: string,
): Refusal | undefined {
  for (const [i, { path, repository }] of parts.entries()) {
    const refusal = refuseSession(config, repository, session, file);
    if (refusal)
      return i === 0
        ? refusal
        : { ...refusal, message: `${refusal.message} (in ${path})` };
  }
  return undefined;
}

/** The paths that git ignores below this directory; none outside a repository. */
function listIgnored(path: string): string[] {
  const { status, stdout } = git(
    path,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  );
  if (status !== 0) return [];
  return (
    stdout
      .split("\0")
      // two names that are not UTF-8 can look the same here
      .filter((entry) => entry && !entry.includes("\ufffd"))
      .map((entry) => entry.replace(/\/$/, ""))
  );
}

/** Whether a directory with these entries is a working tree or a bare repository. */
function hasRepository(entries: Dirent[]): boolean {
  const names = new Set(entries.map(({ name }) => name));
  return (
    names.has(".git") || ["HEAD", "objects", "refs"].every((n) => names.has(n))
  );
}

/**
 * The submodules whose history is in the .git of this workspace, also those that
 * are not checked out.
 */
function storedModules(workspace: string): string[] {
  const { status, stdout } = git(
    workspace,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  if (status !== 0) return [];
  const found: string[] = [];
  const inGitDir = (path: string) =>
    ["modules", "worktrees"].map((name) => join(path, name)).filter(exists);
  // the name of a submodule can have more than one part
  const left = inGitDir(stdout.replace(/\n$/, ""));
  for (let path = left.pop(); path !== undefined; path = left.pop()) {
    const entries = list(path);
    if (hasRepository(entries)) {
      found.push(path);
      left.push(...inGitDir(path));
    } else
      for (const entry of entries)
        if (entry.isDirectory()) left.push(join(path, entry.name));
  }
  return found;
}

function list(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw new Error(
      `cannot look for repositories in ${path} (${code}); add it to deny, or make it readable`,
    );
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}
