// Hostile-workspace suite: `pnpm test:hostile`. Needs Linux, git, curl, a network connection and ai-jail (AI_JAIL=<path> if it is not in PATH).
// HOSTILE_LAYOUT=default runs the same attacks against ai-jail's own defaults, and HOSTILE_LAYOUT=srt against Anthropic's sandbox-runtime.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { allowed, type Case, cases } from "./cases.ts";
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
        `${Object.entries(server?.vars ?? {})
          .map(([name, value]) => `export ${name}='${value}'; `)
          .join("")}{ ${one.attack}
} 2>&1; echo ATTACK-DONE`,
        one.env,
      );
      return await one.hit(world, output);
    } finally {
      server?.close();
    }
  } finally {
    fs.rmSync(world.dir, { recursive: true, force: true });
  }
}

test(allowed.name, async () => {
  assert.ok(await works(allowed, layout), "the layout blocks legitimate work");
});

for (const [group, list] of Object.entries(cases)) {
  describe(group, { concurrency: 6 }, () => {
    for (const one of list) {
      const gap = layout === "guarded" ? one.gap : undefined;
      test(one.name, async (t) => {
        // without this control, an attack with a mistake in it would count as stopped
        if (!one.noControl && layout !== "none")
          assert.ok(
            await works(one, "none"),
            "the attack does not work even without a sandbox",
          );
        const worked = await works(one, layout);
        // only the attack itself may fail as a known gap, not its control or a jail that did not start
        if (gap) t.todo(gap);
        assert.equal(worked, false, "the attack worked");
      });
    }
  });
}
