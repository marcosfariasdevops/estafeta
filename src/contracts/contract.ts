import { relative, resolve } from "node:path";
import type {
  ImplementContract as ImplementInput,
  LocateContract as LocateInput,
} from "../generated/schemas.ts";
import { readInput } from "../input.ts";
import { configPaths, stateDir } from "../paths.ts";
import { check, InputError, type Problem } from "../validation.ts";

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

/** Whether `path` is `parent` or lies below it. */
function inside(path: string, parent: string): boolean {
  const way = relative(parent, path);
  return way !== ".." && !way.startsWith("../");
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
  if (cwd.split("/").includes(".git"))
    problems.push({ key: "cwd", message: "must not be inside .git" });
  const read = contract.read ?? ["."];
  const deny = (contract.deny ?? []).map((path) => resolve(cwd, path));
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

  if (contract.kind === "locate")
    for (const [i, target] of contract.targets.entries()) {
      const start = resolve(cwd, beforeGlob(target));
      const wild = start !== resolve(cwd, target);
      const key = `targets[${i}]`;
      if (denied(start)) problems.push({ key, message: "is also in deny" });
      else if (
        !read
          .map((path) => resolve(cwd, path))
          .some((path) => inside(start, path) || (wild && inside(path, start)))
      )
        problems.push({ key, message: "is outside read" });
    }
  else
    for (const [i, path] of (contract.scratch ?? []).entries()) {
      const full = resolve(cwd, path);
      const lost = contract.write.find((file) =>
        inside(resolve(cwd, file), full),
      );
      if (lost !== undefined && path !== ".")
        problems.push({
          key: `scratch[${i}]`,
          message: `holds the write path "${lost}", but scratch is never committed`,
        });
    }

  for (const [name, own] of [
    ["state", stateDir()],
    ...configPaths().map((path) => ["configuration", path] as const),
  ] as const) {
    if (denied(own)) continue;
    for (const [key, paths] of [["read", read] as const, ...writable])
      for (const [i, path] of paths.entries()) {
        const full = resolve(cwd, path);
        if (inside(own, full) || inside(full, own))
          problems.push({
            key: key === "read" && !contract.read ? key : `${key}[${i}]`,
            message: `includes estafeta's own ${name} (${own}); add it to deny or name other paths`,
          });
      }
  }
  return problems;
}
