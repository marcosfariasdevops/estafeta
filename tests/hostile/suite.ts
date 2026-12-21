// Hostile-workspace suite: `pnpm test:hostile`. Needs Linux, git, curl, a network connection and ai-jail (AI_JAIL=<path> if it is not in PATH).
// HOSTILE_LAYOUT=default runs the same attacks against ai-jail's own defaults.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { type Case, cases } from "./cases.ts";
import { attack, createWorld, type Layout, layouts } from "./world.ts";

const layout = layouts.find(
  (name) => name === (process.env.HOSTILE_LAYOUT ?? "guarded"),
);
if (!layout)
  throw new Error(`HOSTILE_LAYOUT must be one of ${layouts.join(", ")}`);

async function works(one: Case, where: Layout): Promise<boolean> {
  const world = createWorld(one.linked);
  try {
    one.plant?.(world);
    const server = await one.serve?.(world);
    try {
      const output = await attack(
        where,
        world,
        `{ ${one.attack}
} 2>&1; echo ATTACK-DONE`,
        { ...one.env, ...server?.env },
      );
      return one.hit(world, output);
    } finally {
      server?.close();
    }
  } finally {
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
}

for (const [group, list] of Object.entries(cases)) {
  describe(group, { concurrency: 6 }, () => {
    for (const one of list) {
      const gap = layout === "guarded" ? one.gap : undefined;
      test(one.name, gap ? { todo: gap } : {}, async () => {
        // without this control, an attack with a mistake in it would count as stopped
        if (!one.noControl && layout !== "none")
          assert.ok(
            await works(one, "none"),
            "the attack does not work even without a sandbox",
          );
        assert.equal(await works(one, layout), false, "the attack worked");
      });
    }
  });
}
