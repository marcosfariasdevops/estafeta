// Generates src/generated/schemas.ts from schemas/. Run it with: pnpm run generate
import { readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const schemas = fileURLToPath(new URL("../../schemas/", import.meta.url));
export const target = fileURLToPath(
  new URL("../../src/generated/schemas.ts", import.meta.url),
);

export async function render(): Promise<string> {
  const files = readdirSync(schemas)
    .filter((file) => file !== "common.schema.json")
    .sort();
  // one bundle, so that a definition used by several schemas is written once
  return compile(
    {
      title: "Schemas",
      type: "object",
      additionalProperties: false,
      required: files,
      properties: Object.fromEntries(
        files.map((file) => [file, { $ref: file }]),
      ),
    },
    "Schemas",
    {
      cwd: schemas,
      ignoreMinAndMaxItems: true,
      bannerComment:
        "// Generated from schemas/ by scripts/dev/schema-types.ts. Do not edit.",
    },
  );
}

if (import.meta.main) writeFileSync(target, await render());
