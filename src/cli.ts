import { readFileSync, readSync } from "node:fs";
import { isatty } from "node:tty";
import { parseArgs } from "node:util";
import { diagnose, formatCheck } from "./commands/doctor.ts";
import { init } from "./commands/init.ts";
import { formatProfiles, listProfiles } from "./commands/profiles.ts";
import { validate } from "./commands/validate.ts";
import { formatHistory, history, parseSince } from "./ledger/history.ts";
import { ledgerFile, readLedger } from "./ledger/ledger.ts";
import { InputError, oneLine } from "./validation.ts";

const HELP = `Usage: estafeta [options] <command>

Hands scoped contracts to coding agents and returns verified results.

Commands:
  init                      Propose a first configuration, and write it
  validate [<contract>...]  Check the configuration and these contracts
  profiles                  List the profiles, and how each one is billed
  doctor                    Check offline whether a profile can run here
  history                   Add up the recorded runs per profile

Options:
      --json            Print the result of a command as JSON (not for init)
      --yes             init: write the file without a question
      --dry-run         init: only print the file
      --profile <name>  doctor: the profile or tier to check
                        history: only the runs of this profile
      --since <time>    history: only the runs since this date (UTC), or this
                        time with its zone, such as 2026-12-24T10:00Z
  -h, --help            Show this help
  -V, --version         Show the version
`;

function version(): string {
  const manifest = readFileSync(
    new URL("../package.json", import.meta.url),
    "utf8",
  );
  return (JSON.parse(manifest) as { version: string }).version;
}

const print = (text: string) => process.stdout.write(text);
/** JSON.stringify leaves some characters that a terminal can act on. */
const printJson = (value: unknown) =>
  print(
    `${JSON.stringify(value, null, 2).replace(
      /[\p{Zl}\p{Zp}\p{Cf}\x7f-\x9f]/gu,
      (found) =>
        found
          .split("")
          .map((unit) => unit.charCodeAt(0).toString(16).padStart(4, "0"))
          .map((code) => `\\u${code}`)
          .join(""),
    )}\n`,
  );
const printError = (...parts: string[]) =>
  process.stderr.write(`${oneLine(parts.filter(Boolean).join(": "))}\n`);
function fail(reason: string): number {
  printError("estafeta", reason);
  return 2;
}

function runValidate(contracts: string[], json: boolean): number {
  const report = validate(contracts);
  if (json) printJson(report);
  else
    for (const { file, valid, problems, warnings } of report.files) {
      // without a configuration, nobody knows whether a contract can run
      if (valid && report.files[0]?.valid) print(`${oneLine(file)}: valid\n`);
      for (const { key, message } of warnings)
        printError(file, "warning", key, message);
      for (const { key, message } of problems) printError(file, key, message);
    }
  return report.valid ? 0 : 2;
}

function runProfiles(rest: string[], json: boolean): number {
  if (rest.length) return fail(`profiles takes no argument: ${rest[0]}`);
  const list = listProfiles();
  if (json) printJson(list);
  else print(formatProfiles(list));
  return 0;
}

function runHistory(
  rest: string[],
  json: boolean,
  {
    profile,
    since,
  }: { profile?: string | undefined; since?: string | undefined },
): number {
  if (rest.length) return fail(`history takes no argument: ${rest[0]}`);
  const file = ledgerFile();
  const from = since === undefined ? undefined : parseSince(since);
  const report = history(readLedger(file), file, { profile, since: from });
  if (json) printJson(report);
  else {
    for (const { line, message } of report.skipped)
      printError(file, "warning", `line ${line}`, message);
    print(formatHistory(report));
  }
  return 0;
}

function runDoctor(
  rest: string[],
  json: boolean,
  profile: string | undefined,
): number {
  if (rest.length) return fail(`doctor takes no argument: ${rest[0]}`);
  if (profile === undefined) return fail("doctor needs --profile <name>");
  const report = diagnose(profile);
  if (json) printJson(report);
  else
    for (const entry of report.checks)
      if (entry.status === "ok") print(`${oneLine(formatCheck(entry))}\n`);
      else printError(formatCheck(entry));
  return report.ok ? 0 : 1;
}

/** Asks in the terminal, and waits for one line. */
function ask(question: string): string | undefined {
  process.stderr.write(question);
  // a terminal gives a line at a time, and this many bytes at most
  const buffer = Buffer.alloc(4096);
  const length = readSync(0, buffer);
  if (length) return buffer.toString("utf8", 0, length);
  process.stderr.write("\n");
  return undefined;
}

function runInit(
  rest: string[],
  json: boolean,
  options: { yes: boolean; dryRun: boolean },
): number {
  if (rest.length) return fail(`init takes no argument: ${rest[0]}`);
  if (json) return fail("init has no --json");
  const done = init(options, {
    say: printError,
    print,
    ...(isatty(0) && isatty(2) && { ask }),
  });
  return done ? 0 : 1;
}

/**
 * Runs the CLI and returns its exit code: 0 on success, 1 when doctor finds a
 * problem or init could not write a first configuration, 2 on a wrong input.
 */
export function main(args: string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
        json: { type: "boolean", default: false },
        profile: { type: "string" },
        since: { type: "string" },
        yes: { type: "boolean" },
        "dry-run": { type: "boolean" },
      },
    });
    const [command, ...rest] = positionals;
    if (values.help || (!command && !values.version)) {
      print(HELP);
      return 0;
    }
    if (values.version) {
      print(`${version()}\n`);
      return 0;
    }
    const uses = {
      profile: ["history", "doctor"],
      since: ["history"],
      yes: ["init"],
      "dry-run": ["init"],
    };
    for (const option of ["profile", "since", "yes", "dry-run"] as const)
      if (!uses[option].includes(command ?? "") && values[option] !== undefined)
        return fail(`--${option} is only for ${uses[option].join(" and ")}`);
    switch (command) {
      case "init":
        return runInit(rest, values.json, {
          yes: values.yes ?? false,
          dryRun: values["dry-run"] ?? false,
        });
      case "validate":
        return runValidate(rest, values.json);
      case "profiles":
        return runProfiles(rest, values.json);
      case "doctor":
        return runDoctor(rest, values.json, values.profile);
      case "history":
        return runHistory(rest, values.json, values);
      default:
        return fail(`unknown command: ${command}; see estafeta --help`);
    }
  } catch (error) {
    if (error instanceof InputError) {
      for (const { key, message } of error.problems)
        printError(error.source, key, message);
      return 2;
    }
    return fail(error instanceof Error ? error.message : String(error));
  }
}
