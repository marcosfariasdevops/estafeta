import { existsSync, statSync } from "node:fs";
import type { ResolvedSession } from "../config/resolve.ts";
import type { Config } from "../generated/schemas.ts";
import {
  configPaths,
  expandHome,
  followLinks,
  loginPaths,
  stateDir,
} from "../paths.ts";
import type { Problem } from "../validation.ts";
import type { Repository } from "./privacy.ts";

/** Whether `path` is `parent` or lies below it. Both are absolute and normalized. */
export function inside(path: string, parent: string): boolean {
  return (
    path === parent || path.startsWith(parent === "/" ? parent : `${parent}/`)
  );
}

/** Whether one holds the other, through every symlink on the way to them. */
export function overlap(one: string, other: string): boolean {
  const others = followLinks(other);
  return followLinks(one).some((a) =>
    others.some((b) => inside(a, b) || inside(b, a)),
  );
}

/**
 * What a harness would read in a workspace. The jail never has it, at any depth
 * (ADR 0002).
 */
export const harnessFiles: ReadonlySet<string> = new Set([
  ".claude",
  ".mcp.json",
  ".codex",
  "opencode.json",
  "opencode.jsonc",
  ".opencode",
  ".agents",
  ".agent",
  "_agents",
  ".gemini",
  ".dsh",
]);

/**
 * The first tool of a session that lies in the repository of its workspace, or
 * holds it. Its programs would be those of the repository. Ask before every
 * session: first, fallback and review.
 */
export function toolInWorkspace(
  { sandbox }: Pick<ResolvedSession, "sandbox">,
  { paths, aliases }: Pick<Repository, "paths" | "aliases">,
): string | undefined {
  return sandbox.tools.find((tool) =>
    [...paths, ...aliases].some((path) => overlap(tool, path)),
  );
}

/** The tools of the sandbox policies that are no directories: probably typing errors. */
export function missingTools({ sandbox = {} }: Config): Problem[] {
  return Object.entries(sandbox).flatMap(([name, { tools = [] }]) =>
    tools.flatMap((path, i) => {
      const full = expandHome(path);
      const found = existsSync(full);
      if (found && statSync(full).isDirectory()) return [];
      const message = found
        ? `${full} is not a directory; name the one that holds it`
        : `${full} does not exist, so the jail does not have it`;
      return { key: `sandbox.${name}.tools[${i}]`, message };
    }),
  );
}

/** Whether a link on this path makes it lead anywhere, from its `followLinks`. */
export function isLost(path: string, steps: string[]): boolean {
  return path !== "/" && steps.includes("/");
}
export const lost =
  "has a link that leads to / or cannot be followed to its end";

/** What a path includes of the protected places, and whether it lies in one. */
interface Inclusion {
  what: string;
  within: boolean;
}

/**
 * Finds the places that no agent may reach. Returns a function that says what a
 * path includes of them, from its `followLinks`. `isHidden` tells which places
 * below the path the agent cannot see; one that the path itself lies in is
 * never hidden.
 */
export function protectedPlaces(): (
  steps: string[],
  use: "read" | "write",
  isHidden?: (place: string) => boolean,
) => Inclusion[] {
  const own = (name: string) => (found: string) =>
    `includes estafeta's own ${name} (${found})`;
  const groups = [
    { places: followLinks(stateDir()), message: own("state") },
    { places: configPaths(), message: own("configuration") },
    {
      places: loginPaths(),
      message: (found: string) =>
        `includes a place for logins or keys (${found})`,
      // most of these are not there, and a missing one has nothing to read
      optional: true,
    },
  ];
  return (steps, use, isHidden = () => false) =>
    groups.flatMap(({ places, message, optional }) => {
      const within = places.filter((place) =>
        steps.some((step) => inside(step, place)),
      );
      const below = places.filter(
        (place) =>
          !within.includes(place) &&
          steps.some((step) => inside(place, step)) &&
          (!optional || use === "write" || existsSync(place)) &&
          !isHidden(place),
      );
      const found = [...within, ...below];
      return found.length
        ? [{ what: message(found.join(", ")), within: within.length > 0 }]
        : [];
    });
}
