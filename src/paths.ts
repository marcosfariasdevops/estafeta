import { isUtf8 } from "node:buffer";
import { existsSync, readlinkSync, realpathSync, statfsSync } from "node:fs";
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
  for (const path of [file, configDir()]) paths.push(...ownPlaces(path));
  // a file inside one of the directories needs no entry of its own
  return [...new Set(paths)].filter(
    (path) => !paths.some((other) => path.startsWith(`${other}/`)),
  );
}

/** What is at a path: the target of a link, or one of these. */
type Entry = { target: string } | "no link" | "missing" | "unknown";

/**
 * This path and what it becomes each time that one more symlink in it, from the
 * left, is replaced by its target, up to the real path. As in the kernel, a
 * `..` after a link is the directory above the target of the link. Where the end
 * is not known, the path can lead anywhere, so it gets `/`, which holds
 * everything. `known` saves time for paths that are checked together.
 */
export function followLinks(
  path: string,
  known = new Map<string, Entry>(),
): string[] {
  const steps = new Set([resolve(path)]);
  // the parts to come, the next one last
  const rest: string[] = [];
  let ups = 0;
  const follow = (text: string) => {
    for (const part of text.split("/").filter(Boolean).reverse()) {
      rest.push(part);
      if (part === "..") ups++;
    }
  };
  // a path with a .. that is still to come could be read in two ways
  const addStep = () => {
    if (!ups) steps.add(join(at, ...rest.toReversed()));
  };
  let at = "/";
  let links = 0;
  let count = 0;
  follow(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
  for (let part = rest.pop(); part !== undefined; part = rest.pop()) {
    // twice what a path can have; links can make it go on much longer
    if (++count > 4096) return [...steps, "/"];
    if (part === "..") {
      ups--;
      at = dirname(at);
      addStep();
      continue;
    }
    if (part === ".") continue;
    const next = at === "/" ? `/${part}` : `${at}/${part}`;
    let entry = known.get(next);
    if (entry === undefined) {
      entry = readEntry(next, part);
      known.set(next, entry);
    }
    if (entry === "no link") at = next;
    else if (entry === "missing") {
      // nothing below it can be a link, so go on where a .. leaves it
      if (!ups) break;
      const below = [part];
      while (below.length && rest.length) {
        const name = rest.pop() as string;
        if (name !== "..") {
          if (name !== ".") below.push(name);
          continue;
        }
        ups--;
        below.pop();
      }
      if (below.length) at = join(at, ...below);
      addStep();
    } else if (entry === "unknown" || ++links > 40) {
      // Linux gives up after 40 links, but starts again in a directory that it
      // has open, so the end of a longer way is not known either
      return [...steps, "/"];
    } else {
      if (isAbsolute(entry.target)) at = "/";
      follow(entry.target);
      addStep();
    }
  }
  try {
    steps.add(realpathSync.native(path));
  } catch {
    // it does not exist
  }
  return [...steps];
}

/**
 * The steps to a place to protect. An unknown end counts only when something is
 * there: nothing can be read through a link to itself, or in a directory that
 * the user cannot enter.
 */
function ownPlaces(path: string): string[] {
  return followLinks(path).filter((step) => step !== "/" || existsSync(path));
}

function readEntry(path: string, name: string): Entry {
  // the links there lead each process to another place
  if (path === "/proc") return "unknown";
  try {
    const target = readlinkSync(path, "buffer");
    // as text, another name would take the place of such a target
    if (!isUtf8(target)) return "unknown";
    // proc can be mounted in other places too
    return statfsSync(dirname(path)).type === 0x9fa0
      ? "unknown"
      : { target: target.toString() };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EINVAL") return "no link";
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    // too long for a name, while a path that is too long can exist
    return code === "ENAMETOOLONG" &&
      Buffer.byteLength(name) > 255 &&
      Buffer.byteLength(path) < 4096
      ? "missing"
      : "unknown";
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
    cargo: of("CARGO_HOME", ".cargo"),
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
    ...below(homes.cargo, "credentials", "credentials.toml"),
    ...below(
      homes.data,
      "opencode",
      "opencode/auth.json",
      "keyrings",
      "gem/credentials",
    ),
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
      ".m2/settings.xml",
      ".gradle/gradle.properties",
      ".gem/credentials",
      ".vault-token",
    ),
  ];
  const all = [...new Set(paths.flatMap(ownPlaces))];
  return all.filter(
    (path) => !all.some((other) => path.startsWith(`${other}/`)),
  );
}

/** The logins of OpenCode, which can be of several services. */
export function openCodeLogins(): string {
  return join(base("XDG_DATA_HOME", ".local/share"), "opencode/auth.json");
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
