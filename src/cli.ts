import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { formatProfiles, listProfiles } from "./commands/profiles.ts";
import { validate } from "./commands/validate.ts";
import { InputError } from "./validation.ts";

const HELP = `Usage: estafeta [options] <command>

Hands scoped contracts to coding agents and returns verified results.

Commands:
  validate [<contract>...]  Check the configuration and these contracts
  profiles                  List the profiles, and how each one is billed

Options:
      --json     Print the result of a command as JSON
  -h, --help     Show this help
  -V, --version  Show the version
`;

function version(): string {
  const manifest = readFileSync(
    new URL("../package.json", import.meta.url),
    "utf8",
  );
  return (JSON.parse(manifest) as { version: string }).version;
}

const print = (text: string) => process.stdout.write(text);
const printJson = (value: unknown) =>
  print(`${JSON.stringify(value, null, 2)}\n`);
function fail(reason: string): number {
  process.stderr.write(`estafeta: ${reason}\n`);
  return 2;
}

function runValidate(contracts: string[], json: boolean): number {
  const report = validate(contracts);
  if (json) printJson(report);
  else
    for (const { file, valid, problems, warnings } of report.files) {
      if (valid) print(`${file}: valid\n`);
      for (const { key, message } of warnings)
        process.stderr.write(`${file}: warning: ${key}: ${message}\n`);
      for (const { key, message } of problems)
        process.stderr.write(
          `${[file, key, message].filter(Boolean).join(": ")}\n`,
        );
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

/** Runs the CLI and returns its exit code: 0 on success, 2 on a wrong input. */
export function main(args: string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
        json: { type: "boolean", default: false },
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
    switch (command) {
      case "validate":
        return runValidate(rest, values.json);
      case "profiles":
        return runProfiles(rest, values.json);
      default:
        return fail(`unknown command: ${command}; see estafeta --help`);
    }
  } catch (error) {
    if (error instanceof InputError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    return fail(error instanceof Error ? error.message : String(error));
  }
}
