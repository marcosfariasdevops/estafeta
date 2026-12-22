import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { InputError } from "./validation.ts";

/** A base directory of the XDG specification, which says to ignore a relative value. */
function base(variable: string, fallback: string): string {
  const value = process.env[variable];
  return value && isAbsolute(value) ? value : join(homedir(), fallback);
}

const configDir = () => join(base("XDG_CONFIG_HOME", ".config"), "estafeta");

/** The user's configuration. ESTAFETA_CONFIG replaces its path. */
export function configFile(): string {
  const file = process.env.ESTAFETA_CONFIG;
  if (!file) return join(configDir(), "profiles.toml");
  // a relative path could name a file of the workspace
  if (!isAbsolute(file))
    throw new InputError("ESTAFETA_CONFIG", [
      { key: "", message: "must be an absolute path" },
    ]);
  return file;
}

/**
 * Where the configuration is: its directory, the default one, and what they
 * link to, each link on the way included. Of a linked file only the file
 * counts, because it can lie in a repository of dotfiles.
 */
export function configPaths(): string[] {
  const file = configFile();
  const paths = [configDir(), dirname(file)];
  for (const path of [file, configDir()]) paths.push(...followLinks(path));
  // a file inside one of the directories needs no entry of its own
  return [...new Set(paths)].filter(
    (path) => !paths.some((other) => path.startsWith(`${other}/`)),
  );
}

/** The real place of every link that leads from this path, and of its end. */
function followLinks(path: string): string[] {
  const found = new Set<string>();
  try {
    for (let next = path; ; ) {
      const place = join(realpathSync(dirname(next)), basename(next));
      if (found.has(place)) break;
      found.add(place);
      next = resolve(dirname(place), readlinkSync(place));
    }
  } catch {
    // the end: not a link, or it does not exist
  }
  return [...found];
}

/** Where estafeta keeps the ledger, traces and locks. */
export function stateDir(): string {
  return join(base("XDG_STATE_HOME", ".local/state"), "estafeta");
}
