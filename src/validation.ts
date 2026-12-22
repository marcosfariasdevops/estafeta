import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

/** One thing wrong in an input: the key, such as `read[0]`, and what to do about it. */
export interface Problem {
  key: string;
  message: string;
}

/** Text from outside as one line that cannot control a terminal. */
export function oneLine(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
}

/** An input that estafeta refuses. The message has one line per problem. */
export class InputError extends Error {
  override name = "InputError";
  readonly source: string;
  readonly problems: Problem[];

  constructor(source: string, problems: Problem[]) {
    const lines = problems
      .slice(0, 20)
      .map(({ key, message }) =>
        [source, key, message].filter(Boolean).join(": "),
      );
    if (problems.length > lines.length)
      lines.push(`${source}: and ${problems.length - lines.length} more`);
    super(lines.join("\n"));
    this.source = source;
    this.problems = problems;
  }
}

const directory = new URL("../schemas/", import.meta.url);
const schemas = readdirSync(directory).map((file) =>
  JSON.parse(readFileSync(new URL(file, directory), "utf8")),
);
const validator = (allErrors: boolean) =>
  new Ajv2020({
    allErrors,
    verbose: true,
    useDefaults: true,
    strict: true,
    strictRequired: false,
    strictTypes: false,
    schemas,
  });
const every = validator(true);
const first = validator(false);

const ids = "https://github.com/marcosfariasdevops/estafeta/schemas/";

/**
 * Checks a value against `schemas/<name>.schema.json` and fills in its defaults.
 * `<name>#/$defs/<definition>` checks against one definition of it.
 * It stops at the first problem of an untrusted value, so that a huge one costs little.
 */
export function check(
  name: string,
  value: unknown,
  { trusted }: { trusted: boolean },
): Problem[] {
  const [file, definition = ""] = name.split("#");
  const validate = (trusted ? every : first).getSchema(
    `${ids}${file}.schema.json#${definition}`,
  );
  if (!validate) throw new Error(`no schema ${name}`);
  if (validate(value)) return [];
  const errors = validate.errors ?? [];
  return errors.filter((error) => !isRepeated(error, errors)).map(problem);
}

/** Whether another error says the same better. */
function isRepeated(error: ErrorObject, errors: ErrorObject[]): boolean {
  if (error.keyword === "if" || error.keyword === "propertyNames") return true;
  return (
    error.keyword === "required" &&
    errors.some(
      (other) =>
        fieldsToChoose(other).length > 0 &&
        other.instancePath === error.instancePath &&
        error.schemaPath.startsWith(`${other.schemaPath}/`),
    )
  );
}

/** The fields of a `oneOf` or `anyOf` that only says which ones must be there. */
function fieldsToChoose({ keyword, schema }: ErrorObject): string[] {
  if (keyword !== "oneOf" && keyword !== "anyOf") return [];
  const choices = schema as { required?: string[] }[];
  return choices.every((choice) => Object.keys(choice).join() === "required")
    ? choices.flatMap(({ required = [] }) => required)
    : [];
}

function problem(error: ErrorObject): Problem {
  const { keyword, params, instancePath } = error;
  const parent = error.parentSchema as {
    description?: string;
    properties?: object;
  };
  const at = (name?: string) => keyOf(instancePath, name);
  if (error.propertyName !== undefined)
    return {
      key: at(error.propertyName),
      message: `the name must be ${parent.description ?? params.pattern}`,
    };
  const fields = fieldsToChoose(error);
  if (fields.length)
    return {
      key: at(),
      message: `needs ${keyword === "oneOf" ? "exactly" : "at least"} one of: ${fields.join(", ")}`,
    };
  switch (keyword) {
    case "additionalProperties":
      return {
        key: at(params.additionalProperty),
        message: `unknown field; known fields: ${Object.keys(parent.properties ?? {}).join(", ")}`,
      };
    case "required":
      return { key: at(params.missingProperty), message: "is required" };
    case "enum":
      return {
        key: at(),
        message: `must be one of: ${params.allowedValues.join(", ")}`,
      };
    case "const":
      return {
        key: at(),
        message: `must be ${JSON.stringify(params.allowedValue)}`,
      };
    case "pattern":
      return {
        key: at(),
        message: `must be ${parent.description ?? params.pattern}`,
      };
    case "not":
      return { key: at(), message: parent.description ?? "is not allowed" };
    default:
      return { key: at(), message: error.message ?? keyword };
  }
}

/** `/read/0` and `x` become `read[0].x`. A name comes from the input, so it is cut and cleaned. */
function keyOf(pointer: string, name?: string): string {
  const parts = pointer
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (name !== undefined) parts.push(name);
  return parts
    .map((part) => part.slice(0, 64).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "?"))
    .map((part, i) =>
      /^\d+$/.test(part) ? `[${part}]` : i ? `.${part}` : part,
    )
    .join("");
}
