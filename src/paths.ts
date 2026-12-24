import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
 * left, is replaced by its target, up to the real path. As in the kernel, a
 * `..` after a link is the directory above the target of the link. A path with
 * too many links can lead anywhere, so it gets `/`, which holds everything.
 */
export function followLinks(path: string): string[] {
  const steps = new Set([resolve(path)]);
  const parts = (text: string) => text.split("/").filter(Boolean);
  let rest = parts(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
  let at = "/";
  // Linux gives up after 40 links, but starts again in a directory that it has
  // open, so the end of a longer way is not known here
  for (let links = 0; rest.length; ) {
    const [part = "", ...others] = rest;
    rest = others;
    const next = join(at, part);
    const target = part === ".." ? undefined : readLink(next);
    // nothing below a missing directory can be a link
    if (target === null && !rest.includes("..")) break;
    if (typeof target !== "string") at = next;
    else {
      if (++links > 40) {
        steps.add("/");
        break;
      }
      if (isAbsolute(target)) at = "/";
      rest = [...parts(target), ...rest];
    }
    // a path with a .. that is still to come could be read in two ways
    if ((typeof target === "string" || part === "..") && !rest.includes(".."))
      steps.add(join(at, ...rest));
  }
  try {
    steps.add(realpathSync.native(path));
  } catch {
    // it does not exist
  }
  return [...steps];
}

/** The target of a link; undefined for anything else, and null when nothing is there. */
function readLink(path: string): string | null | undefined {
  try {
    return readlinkSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
  }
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
    ...below(
      homes.config,
      "opencode",
      "gh",
      "gcloud",
      "git/credentials",
      "containers",
      "rclone",
    ),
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
      ".cargo/credentials",
      ".cargo/credentials.toml",
      ".vault-token",
    ),
  ];
  const all = [...new Set(paths.flatMap(followLinks))];
  return all.filter(
    (path) => !all.some((other) => path.startsWith(`${other}/`)),
  );
}

/** Where estafeta keeps the ledger, traces and locks. */
export function stateDir(): string {
  return join(base("XDG_STATE_HOME", ".local/state"), "estafeta");
}
