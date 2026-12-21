import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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

/** Every directory that holds configuration, also behind a symlink. */
export function configDirs(): string[] {
  const file = configFile();
  const dirs = [configDir(), dirname(file)];
  for (const path of [file, configDir()])
    try {
      const real = realpathSync(path);
      dirs.push(path === file ? dirname(real) : real);
    } catch {
      // it does not exist
    }
  return [...new Set(dirs)];
}

/** Where estafeta keeps the ledger, traces and locks. */
export function stateDir(): string {
  return join(base("XDG_STATE_HOME", ".local/state"), "estafeta");
}
