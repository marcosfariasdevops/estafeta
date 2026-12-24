import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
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

/**
 * This path and what it becomes each time that one more symlink in it, from the
 * left, is replaced by its target, up to the real path.
 */
export function followLinks(path: string): string[] {
  const steps = new Set<string>();
  // Linux gives up after 40 links; a link to itself could go on forever
  for (let next = resolve(path); !steps.has(next) && steps.size < 64; ) {
    steps.add(next);
    next = followFirst(next);
  }
  try {
    steps.add(realpathSync(path));
  } catch {
    // it does not exist
  }
  return [...steps];
}

function followFirst(path: string): string {
  const parts = path.split("/").filter(Boolean);
  let at = "/";
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    let target: string;
    try {
      target = readlinkSync(at);
    } catch {
      continue; // not a link, or it does not exist
    }
    return resolve(dirname(at), target, ...parts.slice(i + 1));
  }
  return path;
}

/**
 * Where harnesses and other programs keep logins and keys: their directories,
 * and what those and the login files link to.
 */
export function loginPaths(): string[] {
  const home = homedir();
  const of = (variable: string, fallback: string) => {
    const usual = join(home, fallback);
    const value = process.env[variable];
    return value && isAbsolute(value) ? [usual, value] : [usual];
  };
  const homes = {
    codex: of("CODEX_HOME", ".codex"),
    claude: of("CLAUDE_CONFIG_DIR", ".claude"),
    data: of("XDG_DATA_HOME", ".local/share"),
    config: of("XDG_CONFIG_HOME", ".config"),
  };
  const below = (directories: string[], ...names: string[]) =>
    directories.flatMap((path) => names.map((name) => join(path, name)));
  const paths = [
    ...homes.codex,
    ...below(homes.codex, "auth.json"),
    ...homes.claude,
    ...below(homes.claude, ".credentials.json"),
    ...of("DSH_HOME", ".dsh"),
    ...below(homes.data, "opencode", "opencode/auth.json", "keyrings"),
    ...below(homes.config, "opencode", "gh", "gcloud", "git/credentials"),
    ...below(
      [home],
      ".claude.json",
      ".gemini",
      ".gemini/antigravity-cli/antigravity-oauth-token-unified",
      ".ssh",
      ".gnupg",
      ".password-store",
      ".aws",
      ".azure",
      ".kube",
      ".docker",
      ".netrc",
      ".npmrc",
      ".pypirc",
      ".git-credentials",
      ".cargo/credentials.toml",
    ),
  ];
  const all = [...new Set(paths.flatMap(followLinks))];
  return all.filter(
    (path) => !all.some((other) => path.startsWith(`${other}/`)),
  );
}

/** The path in one form, with `~/` as the home directory. */
export function expandHome(path: string): string {
  return normalize(
    path.startsWith("~/") ? join(homedir(), path.slice(2)) : path,
  );
}

/** Where estafeta keeps the ledger, traces and locks. */
export function stateDir(): string {
  return join(base("XDG_STATE_HOME", ".local/state"), "estafeta");
}
