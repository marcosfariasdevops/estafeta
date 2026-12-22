import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseToml, type TomlError } from "smol-toml";
import { InputError } from "./validation.ts";

/** Reads a `.toml` or `.json` file. Throws an InputError that names it. */
export function readInput(file: string): unknown {
  const fail = (message: string) =>
    new InputError(file, [{ key: "", message }]);
  const format = extname(file);
  if (format !== ".toml" && format !== ".json")
    throw fail("must be a .toml or a .json file");
  try {
    const text = readFileSync(file, "utf8");
    return format === ".toml" ? parseToml(text) : JSON.parse(text);
  } catch (error) {
    // the TOML parser adds an excerpt on the lines after the first
    const { message, line, column } = error as Error & Partial<TomlError>;
    const [first = ""] = message.split("\n");
    throw fail(
      line
        ? `line ${line}, column ${column}: ${first}`
        : message
            // the JSON parser quotes the file, which can hold a key
            .replace(/, (\.\.\.)?"[\s\S]*/, "")
            .replace(/\p{Cc}+/gu, " ")
            .slice(0, 300),
    );
  }
}
