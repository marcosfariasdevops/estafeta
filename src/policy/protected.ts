import { existsSync } from "node:fs";
import { relative } from "node:path";
import type { ResolvedSession } from "../config/resolve.ts";
import { configPaths, followLinks, loginPaths, stateDir } from "../paths.ts";
import type { Repository } from "./privacy.ts";

/** Whether `path` is `parent` or lies below it. */
export function inside(path: string, parent: string): boolean {
  const way = relative(parent, path);
  return way !== ".." && !way.startsWith("../");
}

/** Whether one holds the other, through every symlink on the way to them. */
export function overlap(one: string, other: string): boolean {
  const others = followLinks(other);
  return followLinks(one).some((a) =>
    others.some((b) => inside(a, b) || inside(b, a)),
  );
}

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

/**
 * Finds the places that no agent may reach, except those that are hidden from
 * it. Returns a function that says what a path includes of them, if anything.
 */
export function protectedPlaces(
  isHidden: (place: string) => boolean = () => false,
): (path: string, use: "read" | "write") => string[] {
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
  ].map((group) => ({
    ...group,
    places: group.places.filter((place) => !isHidden(place)),
  }));
  return (path, use) => {
    const steps = followLinks(path);
    return groups.flatMap(({ places, message, optional }) => {
      const found = places.filter((place) =>
        steps.some(
          (step) =>
            inside(step, place) ||
            (inside(place, step) &&
              (!optional || use === "write" || existsSync(place))),
        ),
      );
      return found.length ? [message(found.join(", "))] : [];
    });
  };
}
