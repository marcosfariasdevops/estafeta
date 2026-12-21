import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

/** One thing wrong in an input: the key, such as `read[0]`, and what to do about it. */
export interface Problem {
  key: string;
  message: string;
}

/** An input that estafeta refuses. The message has one line per problem. */
export class InputError extends Error {
  override name = "InputError";
  readonly source: string;
  readonly problems: Problem[];

  constructor(source: string, problems: Problem[]) {
    super(
      problems
        .map(({ key, message }) =>
          [source, key, message].filter(Boolean).join(": "),
        )
        .join("\n"),
    );
    this.source = source;
    this.problems = problems;
  }
}

const directory = new URL("../schemas/", import.meta.url);
const ajv = new Ajv2020({
  allErrors: true,
  verbose: true,
  useDefaults: true,
  strict: true,
  strictRequired: false,
  strictTypes: false,
});
for (const file of readdirSync(directory))
  ajv.addSchema(JSON.parse(readFileSync(new URL(file, directory), "utf8")));

const ids = "https://github.com/marcosfariasdevops/estafeta/schemas/";

/**
 * Checks a value against `schemas/<name>.schema.json` and fills in its defaults.
 * `<name>#/$defs/<definition>` checks against one definition of it.
 */
export function check(name: string, value: unknown): Problem[] {
  const [file, definition = ""] = name.split("#");
  const validate = ajv.getSchema(`${ids}${file}.schema.json#${definition}`);
  if (!validate) throw new Error(`no schema ${name}`);
  if (validate(value)) return [];
  return (validate.errors ?? [])
    .filter((error) => error.keyword !== "if")
    .map(problem);
}

function problem(error: ErrorObject): Problem {
  const { keyword, params, instancePath } = error;
  const parent = error.parentSchema as {
    description?: string;
    properties?: object;
  };
  const at = (name?: string) => keyOf(instancePath, name);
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
    default:
      return { key: at(), message: error.message ?? keyword };
  }
}

/** `/read/0` and `x` become `read[0].x`. */
function keyOf(pointer: string, name?: string): string {
  const parts = pointer
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (name !== undefined) parts.push(name);
  return parts
    .map((part, i) =>
      /^\d+$/.test(part) ? `[${part}]` : i ? `.${part}` : part,
    )
    .join("");
}
