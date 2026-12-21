import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { render, target } from "../scripts/dev/schema-types.ts";

test("the generated types match schemas/", async () => {
  assert.equal(
    readFileSync(target, "utf8"),
    await render(),
    "run: pnpm run generate",
  );
});
