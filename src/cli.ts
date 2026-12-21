import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const HELP = `Usage: estafeta [options]

Hands scoped contracts to coding agents and returns verified results.

Options:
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

/** Runs the CLI and returns its exit code: 0 on success, 2 on a usage error. */
export function main(args: string[]): number {
  let options: { help?: boolean; version?: boolean };
  try {
    options = parseArgs({
      args,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
      },
    }).values;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`estafeta: ${reason}\n`);
    return 2;
  }
  process.stdout.write(
    options.version && !options.help ? `${version()}\n` : HELP,
  );
  return 0;
}
