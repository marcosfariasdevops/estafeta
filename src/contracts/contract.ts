import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ImplementContract as ImplementInput,
  LocateContract as LocateInput,
} from "../generated/schemas.ts";
import { readInput } from "../input.ts";
import { configPaths, followLinks, loginPaths, stateDir } from "../paths.ts";
import { check, InputError, oneLine, type Problem } from "../validation.ts";

type WithDefaults<T, K extends keyof T> = T & Required<Pick<T, K>>;
type Common = "cwd" | "timeout" | "history";

/** A `locate` contract that passed validation, with its defaults filled in. */
export type LocateContract = WithDefaults<LocateInput, Common | "max_results">;
/** An `implement` contract that passed validation, with its defaults filled in. */
export type ImplementContract = WithDefaults<
  ImplementInput,
  Common | "max_attempts" | "on_fail" | "review"
>;
export type Contract = LocateContract | ImplementContract;

const kinds = ["locate", "implement"];
/** The `maxItems` of the lists in the schemas. */
const maxItems = 1000;

/** Reads a contract from a `.toml` or `.json` file. Throws an InputError. */
export function loadContract(file: string, cwd?: string): Contract {
  return validateContract(readInput(file), file, cwd);
}

/**
 * Checks a contract and returns a copy with its defaults. Throws an InputError.
 * `source` names it in errors; `cwd` becomes the workspace when the contract has none.
 */
export function validateContract(
  value: unknown,
  source = "contract",
  cwd = process.cwd(),
): Contract {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new InputError(source, [
      { key: "", message: "a contract is an object with named fields" },
    ]);
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(value) as Record<string, unknown>;
  } catch {
    throw new InputError(source, [
      {
        key: "",
        message: "is nested too deeply, or holds more than plain data",
      },
    ]);
  }
  const kind = copy.kind;
  if (typeof kind !== "string" || !kinds.includes(kind))
    throw new InputError(source, [
      { key: "kind", message: `must be one of: ${kinds.join(", ")}` },
    ]);
  // the schema says the same, but compares the items of a huge list first
  const huge = Object.keys(copy).filter(
    (key) => Array.isArray(copy[key]) && copy[key].length > maxItems,
  );
  if (huge.length)
    throw new InputError(
      source,
      huge.map((key) => ({
        key: oneLine(key).slice(0, 64),
        message: `must have at most ${maxItems} entries`,
      })),
    );
  const problems = check(`contract-${kind}`, copy, { trusted: true }).map(
    (problem) =>
      problem.key === "depends_on"
        ? {
            key: "depends_on",
            message: "is not supported yet; run the contracts in order",
          }
        : problem,
  );
  if (problems.length) throw new InputError(source, problems);
  const contract = copy as unknown as Contract;
  contract.cwd = resolve(contract.cwd ?? cwd);
  const conflicts = findConflicts(contract);
  if (conflicts.length) throw new InputError(source, conflicts);
  return contract;
}

/** Whether `path` is `parent` or lies below it. Both are absolute and normalized. */
function inside(path: string, parent: string): boolean {
  return (
    path === parent || path.startsWith(parent === "/" ? parent : `${parent}/`)
  );
}

/** The directories of a glob before its first wildcard. */
function beforeGlob(target: string): string {
  const parts = target.split("/");
  const wild = parts.findIndex((part) => /[*?[{]|[@+!]\(/.test(part));
  return wild < 0 ? target : parts.slice(0, wild).join("/") || ".";
}

/** Finds fields that are valid alone but not together. */
function findConflicts(contract: Contract): Problem[] {
  const problems: Problem[] = [];
  const { cwd } = contract;
  if (followLinks(cwd).some((path) => path.split("/").includes(".git")))
    problems.push({ key: "cwd", message: "must not be inside .git" });
  const read = contract.read ?? ["."];
  // each list once: a pair of long lists has a million combinations
  const full = (paths: string[] = []) =>
    paths.map((path) => resolve(cwd, path));
  const deny = full(contract.deny);
  const denied = (path: string) => deny.some((entry) => inside(path, entry));

  if (contract.history && (deny.length || !read.includes(".")))
    problems.push({
      key: "history",
      message:
        "shows every file of the repository, so read must be the whole repository and deny empty",
    });

  const writable: [string, string[]][] =
    contract.kind === "implement"
      ? [
          ["write", contract.write],
          ["scratch", contract.scratch ?? []],
        ]
      : [];
  for (const [key, paths] of writable)
    for (const [i, path] of paths.entries()) {
      if (path === ".")
        problems.push({
          key: `${key}[${i}]`,
          message: "cannot be the whole repository; name its directories",
        });
      if (denied(resolve(cwd, path)))
        problems.push({ key: `${key}[${i}]`, message: "is also in deny" });
    }

  if (contract.kind === "locate") {
    const readable = full(read);
    for (const [i, target] of contract.targets.entries()) {
      const start = resolve(cwd, beforeGlob(target));
      const wild = start !== resolve(cwd, target);
      const key = `targets[${i}]`;
      if (denied(start)) problems.push({ key, message: "is also in deny" });
      else if (
        !readable.some(
          (path) => inside(start, path) || (wild && inside(path, start)),
        )
      )
        problems.push({ key, message: "is outside read" });
    }
  } else {
    const write = full(contract.write);
    for (const [i, path] of (contract.scratch ?? []).entries()) {
      const holder = resolve(cwd, path);
      const lost = contract.write.find((_, at) =>
        inside(write[at] ?? "", holder),
      );
      if (lost !== undefined && path !== ".")
        problems.push({
          key: `scratch[${i}]`,
          message: `holds the write path "${lost}", but scratch is never committed`,
        });
    }
  }

  problems.push(
    ...findProtected(contract, [["read", read] as const, ...writable]),
  );
  return problems;
}

/**
 * Finds paths that are in, or contain, a directory that no agent may reach.
 * Both sides are compared through every symlink on the way.
 */
function findProtected(
  { cwd, read, deny = [] }: Contract,
  fields: (readonly [string, string[]])[],
): Problem[] {
  // a link in the path of the workspace does not matter
  const roots = followLinks(cwd);
  const hidden = roots.flatMap((root) =>
    deny.map((path) => resolve(root, path)),
  );
  const own = (name: string) => (found: string) =>
    `includes estafeta's own ${name} (${found})`;
  const groups = [
    { places: followLinks(stateDir()), message: own("state") },
    { places: configPaths(), message: own("configuration") },
    {
      places: loginPaths(),
      message: (found: string) =>
        `includes a place for logins or keys (${found})`,
      // most of these are not there, and a missing one has nothing to read
      optional: true,
    },
  ].map((group) => ({
    ...group,
    // one that deny names hides only itself, not what it links to
    visible: group.places.filter(
      (place) => !hidden.some((path) => inside(place, path)),
    ),
  }));
  const known: Parameters<typeof followLinks>[1] = new Map();
  const problems: Problem[] = [];
  for (const [key, paths] of fields)
    for (const [i, path] of paths.entries()) {
      const full = resolve(cwd, path);
      const steps = followLinks(full, known);
      const name = key === "read" && !read ? key : `${key}[${i}]`;
      if (full !== "/" && steps.includes("/")) {
        problems.push({
          key: name,
          message:
            "has a link that leads to / or cannot be followed to its end; name other paths",
        });
        continue;
      }
      // deny covers what lies below its own path, not what a link opens elsewhere
      const direct = new Set(roots.map((root) => resolve(root, path)));
      const linked = steps.some((step) => !direct.has(step));
      for (const { places, visible, message, optional } of groups) {
        const within = places.filter((place) =>
          steps.some((step) => inside(step, place)),
        );
        const below = places.filter(
          (place) =>
            !within.includes(place) &&
            (linked || visible.includes(place)) &&
            steps.some((step) => inside(place, step)) &&
            (!optional || key !== "read" || existsSync(place)),
        );
        const found = [...within, ...below];
        const helps = !linked && !within.length;
        if (found.length)
          problems.push({
            key: name,
            message: `${message(found.join(", "))}; ${helps ? "add it to deny or " : ""}name other paths`,
          });
      }
    }
  return problems;
}
