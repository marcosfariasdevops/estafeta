import { resolve } from "node:path";
import { loadConfig } from "../config/config.ts";
import { resolveProfile } from "../config/resolve.ts";
import { type Contract, loadContract } from "../contracts/contract.ts";
import type {
  Config,
  FileReport,
  ValidationReport,
} from "../generated/schemas.ts";
import { configFile } from "../paths.ts";
import {
  findRepository,
  missingPaths,
  refuseSession,
} from "../policy/privacy.ts";
import { missingTools, toolInWorkspace } from "../policy/protected.ts";
import { InputError, type Problem } from "../validation.ts";

/** Checks the user's configuration and these contracts. */
export function validate(contracts: string[]): ValidationReport {
  let config: Config | undefined;
  const own = report("ESTAFETA_CONFIG", (entry) => {
    entry.file = configFile();
    config = loadConfig(entry.file);
    entry.warnings = [...missingPaths(config), ...missingTools(config)];
    return [];
  });
  const files = [
    own,
    ...contracts.map((file) =>
      report(file, (entry) => {
        entry.file = resolve(file);
        const contract = loadContract(entry.file);
        if (config) return checkAgainst(config, contract, entry.warnings);
        entry.warnings.push({
          key: "",
          message:
            "checked without its profiles and the privacy rules, because the configuration is not valid",
        });
        return [];
      }),
    ),
  ];
  return { version: 1, valid: files.every(({ valid }) => valid), files };
}

/** Fills in the entry of one file. Whatever goes wrong with it becomes a problem. */
function report(
  file: string,
  read: (entry: FileReport) => Problem[],
): FileReport {
  const entry: FileReport = { file, valid: true, problems: [], warnings: [] };
  try {
    entry.problems = read(entry);
  } catch (error) {
    if (error instanceof InputError && error.source === entry.file)
      entry.problems = error.problems;
    // the message of an InputError about something else names it
    else entry.problems = [{ key: "", message: (error as Error).message }];
  }
  entry.valid = !entry.problems.length;
  return entry;
}

/** What would make estafeta refuse the contract before any session opens. */
function checkAgainst(
  config: Config,
  contract: Contract,
  warnings: Problem[],
): Problem[] {
  const problems: Problem[] = [];
  const profiles = [["profile", contract.profile, contract.kind]] as [
    string,
    string,
    "locate" | "implement" | "review",
  ][];
  if (contract.kind === "implement" && contract.review === "always")
    profiles.push([
      "review_profile",
      contract.review_profile ?? contract.profile,
      "review",
    ]);

  let repository: ReturnType<typeof findRepository> | undefined;
  try {
    repository = findRepository(contract.cwd, contract);
  } catch (error) {
    problems.push({ key: "cwd", message: (error as Error).message });
  }
  for (const [key, name, kind] of profiles)
    try {
      const session = resolveProfile(config, name, kind);
      const refusal = repository && refuseSession(config, repository, session);
      const tool = repository && toolInWorkspace(session, repository);
      if (tool && (key === "profile" || name !== contract.profile))
        problems.push({
          key,
          message: `${name} has ${tool} in the tools of its sandbox, and that is in or around the workspace, where an agent could have changed it`,
        });
      // a contract without review_profile has only one name to correct
      if (refusal && (key === "profile" || name !== contract.profile))
        problems.push({ key, message: refusal.message });
      if (
        key === "profile" &&
        contract.kind === "implement" &&
        contract.on_fail === "next-profile"
      ) {
        const { fallbacks } = session;
        if (!fallbacks.length)
          problems.push({
            key: "on_fail",
            message: `"next-profile" needs a fallback, and ${name} has none`,
          });
        else if (
          repository &&
          fallbacks.every((next) => refuseSession(config, repository, next))
        )
          warnings.push({
            key: "on_fail",
            message: `privacy rules forbid every fallback of ${name} here`,
          });
        else if (
          repository &&
          fallbacks.every(
            (next) =>
              refuseSession(config, repository, next) ||
              toolInWorkspace(next, repository),
          )
        )
          warnings.push({
            key: "on_fail",
            message: `privacy rules, or tools in or around the workspace, forbid every fallback of ${name} here`,
          });
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      if (key === "profile" || name !== contract.profile)
        for (const { key: missing, message } of error.problems)
          problems.push({ key, message: `${missing} ${message}` });
    }
  return problems;
}
