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
import { InputError, type Problem } from "../validation.ts";

/** Checks the user's configuration and these contracts. */
export function validate(contracts: string[]): ValidationReport {
  let config: Config | undefined;
  const own = report(configFile(), (file) => {
    config = loadConfig(file);
    return [];
  });
  if (config) own.warnings = missingPaths(config);
  const files = [
    own,
    ...contracts.map((file) =>
      report(resolve(file), (path) => {
        const contract = loadContract(path);
        return config ? checkAgainst(config, contract) : [];
      }),
    ),
  ];
  return { version: 1, valid: files.every(({ valid }) => valid), files };
}

function report(file: string, read: (file: string) => Problem[]): FileReport {
  let problems: Problem[];
  try {
    problems = read(file);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    problems = error.problems;
  }
  return { file, valid: !problems.length, problems, warnings: [] };
}

/** What would make estafeta refuse the contract before any session opens. */
function checkAgainst(config: Config, contract: Contract): Problem[] {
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
    repository = findRepository(contract.cwd);
  } catch (error) {
    problems.push({ key: "cwd", message: (error as Error).message });
  }
  for (const [key, name, kind] of profiles)
    try {
      const session = resolveProfile(config, name, kind);
      const refusal = repository && refuseSession(config, repository, session);
      if (refusal) problems.push({ key, message: refusal.message });
      if (
        key === "profile" &&
        contract.kind === "implement" &&
        contract.on_fail === "next-profile" &&
        !session.fallbacks.length
      )
        problems.push({
          key: "on_fail",
          message: `"next-profile" needs a fallback, and ${name} has none`,
        });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      // a contract without review_profile has only one name to correct
      if (key === "profile" || name !== contract.profile)
        for (const { key: missing, message } of error.problems)
          problems.push({ key, message: `${missing} ${message}` });
    }
  return problems;
}
