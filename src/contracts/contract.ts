import { readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import type {
  ImplementContract as ImplementInput,
  LocateContract as LocateInput,
} from "../generated/schemas.ts";
import { stateDir } from "../paths.ts";
import { check, InputError, type Problem } from "../validation.ts";

type WithDefaults<T, K extends keyof T> = T & Required<Pick<T, K>>;

/** A `locate` contract that passed validation, with its defaults filled in. */
export type LocateContract = WithDefaults<
  LocateInput,
  "timeout" | "history" | "max_results"
>;
/** An `implement` contract that passed validation, with its defaults filled in. */
export type ImplementContract = WithDefaults<
  ImplementInput,
  "timeout" | "history" | "max_attempts" | "on_fail" | "review"
>;
export type Contract = LocateContract | ImplementContract;

const kinds = ["locate", "implement"];

/** Reads a contract from a `.toml` or `.json` file. Throws an InputError. */
export function loadContract(file: string, cwd?: string): Contract {
  const fail = (message: string) =>
    new InputError(file, [{ key: "", message }]);
  const format = extname(file);
  if (format !== ".toml" && format !== ".json")
    throw fail("a contract is a .toml or a .json file");
  let value: unknown;
  try {
    const text = readFileSync(file, "utf8");
    value = format === ".toml" ? parseToml(text) : JSON.parse(text);
  } catch (error) {
    // the TOML parser adds an excerpt on the lines after the first
    const [reason = ""] = String((error as Error).message).split("\n");
    throw fail(reason);
  }
  return validateContract(value, file, cwd);
}

/**
 * Checks a contract and returns a copy with its defaults. Throws an InputError.
 * `source` names it in errors; `cwd` is the workspace when the contract has none.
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
  const copy = structuredClone(value) as Record<string, unknown>;
  const kind = copy.kind;
  if (typeof kind !== "string" || !kinds.includes(kind))
    throw new InputError(source, [
      { key: "kind", message: `must be one of: ${kinds.join(", ")}` },
    ]);
  const problems = check(`contract-${kind}`, copy).map((problem) =>
    problem.key === "depends_on"
      ? {
          key: "depends_on",
          message: "is not supported yet; run the contracts in order",
        }
      : problem,
  );
  if (problems.length) throw new InputError(source, problems);
  const contract = copy as unknown as Contract;
  const conflicts = findConflicts(contract, contract.cwd ?? cwd);
  if (conflicts.length) throw new InputError(source, conflicts);
  return contract;
}

/** Whether `path` is `parent` or lies below it. */
function inside(path: string, parent: string): boolean {
  const way = relative(parent, path);
  return way !== ".." && !way.startsWith("../");
}

/** Finds fields that are valid alone but not together. */
function findConflicts(contract: Contract, cwd: string): Problem[] {
  const problems: Problem[] = [];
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

  const state = stateDir();
  if (!denied(state))
    for (const [key, paths] of [["read", read] as const, ...writable])
      for (const [i, path] of paths.entries()) {
        const full = resolve(cwd, path);
        if (inside(state, full) || inside(full, state))
          problems.push({
            key: key === "read" && !contract.read ? key : `${key}[${i}]`,
            message: `includes estafeta's own state (${state}); add it to deny or name other paths`,
          });
      }
  return problems;
}
