import { isUtf8 } from "node:buffer";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import type {
  ImplementContract,
  LocateContract,
} from "../contracts/contract.ts";
import type { Config } from "../generated/schemas.ts";
import {
  findRepository,
  git,
  isRepository,
  type Refusal,
  type Repository,
  refuseSession,
} from "./privacy.ts";
import { harnessFiles, inside, toolInWorkspace } from "./protected.ts";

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
 * the jail leaves out is not judged: denied paths, the configuration of a
 * harness, and paths that git ignores and the contract does not name (ADR 0002). Throws when git or the system
 * cannot tell. Ask once, before the run changes anything.
 */
export function findRepositories(scope: Scope): Part[] {
  const { cwd, history, read = ["."], deny = [], write, scratch } = scope;
  const parts = new Map<string, Part>();
  const ignored = new Set<string>();
  /** `name` is the path as the user wrote it: a rule can be about a link in it. */
  const judge = (path: string, name: string) => {
    if (parts.has(path)) return;
    let repository: Repository;
    try {
      repository = findRepository(name, { history: history && !parts.size });
    } catch (error) {
      throw parts.size ? withWayOut(error, history) : error;
    }
    parts.set(path, { path, repository });
    for (const entry of listIgnored(path)) ignored.add(join(path, entry));
  };
  const workspace = realpathSync.native(cwd);
  judge(workspace, cwd);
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
      const names = directories(path, history);
      if (isRepository(path)) judge(path, nameOf(path));
      for (const name of names) {
        const next = join(path, name);
        // a link leads only to what the jail has, and these are not in it
        if (name === ".git" || harnessFiles.has(name)) continue;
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
      if (exists(at) && isRepository(realpathSync.native(at)))
        judge(realpathSync.native(at), nameOf(at));
    if (!exists(full)) continue;
    const real = realpathSync.native(full);
    const isDirectory = lstatSync(real).isDirectory();
    if (real !== full) {
      // the mounts refuse such a path; this is for the rule about the link, and
      // what deny names behind it is left out here as well
      const name = nameOf(full);
      if (isDirectory) judge(real, name);
      else judge(dirname(real), dirname(real));
    }
    if (isDirectory) walk(real);
  }
  if (history)
    for (const path of storedRepositories(workspace))
      if (!parts.has(path))
        try {
          parts.set(path, { path, repository: findStored(path) });
        } catch (error) {
          throw withWayOut(error, history);
        }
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

/** The first tool of a session in or around one of the repositories, and which one. */
export function toolInParts(
  parts: Part[],
  session: Pick<ResolvedSession, "sandbox">,
): { tool: string; place: string } | undefined {
  for (const [i, { path, repository }] of parts.entries()) {
    const tool = toolInWorkspace(session, repository);
    if (tool) return { tool, place: i === 0 ? "the workspace" : path };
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

/** The repositories in the .git of this workspace, such as those of its submodules. */
function storedRepositories(workspace: string): string[] {
  const { status, stdout } = git(
    workspace,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  if (status !== 0) return [];
  const top = stdout.replace(/\n$/, "");
  const found: string[] = [];
  const left = [top];
  for (let path = left.pop(); path !== undefined; path = left.pop()) {
    // the .git of a clone is the clone itself
    if (path !== top && basename(path) !== ".git" && isRepository(path))
      found.push(path);
    left.push(...directories(path, true).map((name) => join(path, name)));
  }
  return found;
}

/** A repository in .git, also when the files that it knows of are gone. */
function findStored(path: string): Repository {
  try {
    return findRepository(path, { history: true });
  } catch {
    // a submodule that was removed leaves its history here, and git looks for
    // its files where they were
    return findRepository(path, { history: true, workTree: path });
  }
}

/** The names of the directories in this one, without links. */
function directories(path: string, history: boolean): string[] {
  try {
    const names = readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
    // two names that are not UTF-8 can look the same here
    if (names.some((name) => name.includes("\ufffd")))
      for (const entry of readdirSync(path, {
        withFileTypes: true,
        encoding: "buffer",
      }))
        if (entry.isDirectory() && !isUtf8(entry.name))
          throw new Error(
            `cannot look for repositories in ${path}: the name of a directory in it is not UTF-8; rename it`,
          );
    return names;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === undefined) throw error;
    // it was deleted in the meantime
    if (code === "ENOENT") return [];
    throw new Error(
      `cannot look for repositories in ${path} (${code}); ${wayOut(history)}`,
    );
  }
}

/** With the history, deny has to be empty. */
const wayOut = (history: boolean) =>
  history ? "repair or remove it" : "repair it, or name it in deny";

const withWayOut = (error: unknown, history: boolean) =>
  new Error(`${(error as Error).message}; ${wayOut(history)}`);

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
