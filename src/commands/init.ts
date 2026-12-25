import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { parse, stringify } from "smol-toml";
import {
  findService,
  knownProviders,
  loadConfig,
  validateConfig,
} from "../config/config.ts";
import { harnesses } from "../config/harnesses.ts";
import { resolveProfile } from "../config/resolve.ts";
import type {
  Backend,
  Config,
  Harness,
  Overflow,
  PrivacyRule,
  Profile,
} from "../generated/schemas.ts";
import { configFile } from "../paths.ts";
import { missingPaths } from "../policy/privacy.ts";
import { InputError } from "../validation.ts";
import {
  checkHarness,
  checkJail,
  diagnose,
  findInPath,
  formatCheck,
  hasProgram,
  install,
  owner,
} from "./doctor.ts";

/** How init talks to the person. */
export interface Terminal {
  /** One line about what it finds or does. */
  say(line: string): void;
  /** The proposed file. */
  print(text: string): void;
  /** Without it nobody can answer. `undefined` at the end of the input. */
  ask?: (question: string) => string | undefined;
}

/** Services that init knows, each with its usual name and the variable of its key. */
const services = {
  go: {
    provider: "opencode",
    base_url: "https://opencode.ai/inference/go",
    key_env: "OPENCODE_API_KEY",
    billing: "flat",
    plan: "go",
    pricing: "opencode-go",
    protocols: {
      "openai-responses": "/openai/v1",
      "openai-chat": "/openai/v1",
      "anthropic-messages": "/anthropic",
    },
    headers: { "x-opencode-session": "{run_id}" },
  },
  deepseek: {
    provider: "deepseek",
    base_url: "https://api.deepseek.com",
    key_env: "DEEPSEEK_API_KEY",
    billing: "metered",
    pricing: "deepseek",
    protocols: { "openai-chat": "", "anthropic-messages": "/anthropic" },
  },
} satisfies Record<string, Backend & { key_env: string }>;
type Service = keyof typeof services;

const hasKey = (service: Service) => !!process.env[services[service].key_env];

interface Offer {
  name: string;
  harness: Harness;
  model: string;
  service?: Service;
}

/** The profiles for a harness that is installed. The spikes ran these models, except the one on the API of DeepSeek (#65). */
function offersFor(harness: Harness): Offer[] {
  switch (harness) {
    case "codex":
      return [{ name: "codex", harness, model: "gpt-5.6-luna" }];
    case "claude":
      return [{ name: "claude", harness, model: "claude-sonnet-5-5" }];
    case "opencode":
      return [
        {
          name: "opencode",
          harness,
          model: "opencode-go/deepseek-v4.1-flash",
          ...(hasKey("go") && { service: "go" }),
        },
      ];
    case "deepseek-harness": {
      const all: (Offer & { service: Service })[] = [
        {
          name: "deepseek-go",
          harness,
          model: "deepseek-v4.1-flash",
          service: "go",
        },
        {
          name: "deepseek-api",
          harness,
          model: "deepseek-flash",
          service: "deepseek",
        },
      ];
      return all.filter(({ service }) => hasKey(service));
    }
    case "antigravity": // it cannot run yet (#102)
      return [];
  }
}

/** Where a person can see what a plan does at its limit. */
const limits: Record<string, string> = {
  opencode: 'it charges when "Use balance" is on in the account',
  openai: "it charges when the account has credits",
  anthropic: "it charges when extra usage is on in the account",
};

/**
 * Proposes a configuration for what is installed, and writes it when the person
 * agrees or `yes` is set. Never changes an existing one. Starts no session and
 * asks nothing of the network. Returns whether there is a configuration, or
 * the proposal that was asked for. Throws an InputError.
 */
export function init(
  { yes, dryRun }: { yes: boolean; dryRun: boolean },
  { say, print, ask }: Terminal,
): boolean {
  const file = configFile();
  // a link that leads nowhere counts too
  const exists = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  if (!exists && extname(file) !== ".toml")
    throw new InputError(file, [
      { key: "", message: "must be a .toml file, because init writes TOML" },
    ]);
  const present: Config = exists ? loadConfig(file) : { version: 1 };

  const added = propose(present, findOffers(say));
  const names = Object.keys(added.profiles);
  if (exists) {
    if (!names.length) say(`${file} exists, and there is nothing to add`);
    else {
      const text = render(present, added);
      say(
        `${file} exists and stays as it is; ${
          fitsAtEnd(file, text)
            ? "this could be added at its end:"
            : "this could be added by hand, in the form that the file has:"
        }`,
      );
      print(text);
    }
    return true;
  }
  if (!names.length) {
    say("nothing was written: install a harness, or set a key, and try again");
    return false;
  }

  const interactive = !yes && !dryRun ? ask : undefined;
  if (interactive && !complete(added, interactive, say)) {
    say("nothing was written");
    return false;
  }
  const text = `# Written by estafeta init. The fields are described in
# https://github.com/marcosfariasdevops/estafeta/blob/dev/docs/architecture.md#profiles
version = 1

${render(present, added)}`;
  validateConfig(parse(text), file);
  print(text);
  if (dryRun) return true;
  if (!yes) {
    if (!interactive) {
      say("nothing was written: there is no terminal to ask in; use --yes");
      return false;
    }
    if (!/^y(es)?$/i.test(interactive(`Write ${file}? [y/N] `)?.trim() ?? "")) {
      say("nothing was written");
      return false;
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  // refuses a file that is there by now
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  say(`wrote ${file}; change the models and names as you like`);

  // what does not depend on the profile comes once
  const lines = names
    .flatMap((name) => diagnose(name).checks)
    .map(
      (entry) =>
        `${entry.status === "failed" ? "problem: " : ""}${formatCheck(entry)}`,
    );
  for (const line of new Set(lines)) say(line);
  if (lines.some((line) => line.startsWith("problem: ")))
    say(
      "a profile with a problem cannot run yet; check it again with: estafeta doctor --profile <name>",
    );
  sayRegistration(say);
  return true;
}

/** Whether the configuration stays valid with this text after it. */
function fitsAtEnd(file: string, text: string): boolean {
  try {
    validateConfig(parse(`${readFileSync(file, "utf8")}\n${text}`));
    return true;
  } catch {
    // JSON, or a table written as { }, which TOML does not extend
    return false;
  }
}

/** Says what is installed and which keys are set, never their values. */
function findOffers(say: Terminal["say"]): Offer[] {
  for (const entry of checkJail()) say(formatCheck(entry));
  const offers: Offer[] = [];
  for (const harness of Object.keys(harnesses) as Harness[]) {
    if (!hasProgram(harness)) {
      const program = owner[harness];
      if (program && findInPath(program))
        say(
          `${harness}: ${program} is installed, but not what connects it to estafeta; ${install(harness)}`,
        );
      continue;
    }
    for (const entry of checkHarness(harness))
      say(`${harness}: ${formatCheck(entry)}`);
    const found = offersFor(harness);
    if (!found.length && harness === "deepseek-harness")
      say(
        `${harness}: needs a key; set ${services.go.key_env} or ${services.deepseek.key_env}`,
      );
    offers.push(...found);
  }
  for (const [name, { key_env }] of Object.entries(services))
    say(`${key_env} is ${hasKey(name as Service) ? "set" : "not set"}`);
  return offers;
}

interface Added {
  backends: NonNullable<Config["backends"]>;
  profiles: Record<string, Profile>;
  privacy: Record<string, PrivacyRule>;
}

/** What the configuration does not have yet, under names that are free. */
function propose(present: Config, offers: Offer[]): Added {
  const added: Added = { backends: {}, profiles: {}, privacy: {} };
  const { profiles = {}, tiers = {}, backends = {} } = present;
  // who runs the model and who serves it, by the name and the address
  const known = Object.keys(profiles).flatMap((name) => {
    const { harness, backend } = resolveProfile(present, name, "locate");
    const url = findService(present, backend.name)?.base_url;
    return [`${harness} ${backend.provider}`, `${harness} ${url}`];
  });
  for (const { name, harness, model, service } of offers) {
    const provider = service
      ? services[service].provider
      : harnesses[harness].login?.provider;
    const url = service && services[service].base_url;
    if (
      known.includes(`${harness} ${provider}`) ||
      (url && known.includes(`${harness} ${url}`))
    )
      continue;
    const id = free(name, { ...profiles, ...tiers });
    const profile: Profile = { harness, model };
    if (service) {
      const same = Object.keys(backends).find(
        (other) =>
          findService(present, other)?.base_url === url &&
          isValid({
            ...present,
            profiles: { ...profiles, [id]: { ...profile, backend: other } },
          }),
      );
      profile.backend = same ?? free(service, backends);
      if (!same)
        added.backends[profile.backend] = structuredClone(services[service]);
    }
    added.profiles[id] = profile;
    const { backend } = resolveProfile(merge(present, added), id, "locate");
    if (backend.billing === "flat" && !Object.hasOwn(backends, backend.name))
      setOverflow(added, backend.name, "unknown");
  }
  return added;
}

function isValid(config: Config): boolean {
  try {
    validateConfig(config);
    return true;
  } catch {
    return false;
  }
}

function free(name: string, taken: object): string {
  let found = name;
  for (let i = 2; Object.hasOwn(taken, found); i++) found = `${name}-${i}`;
  return found;
}

function setOverflow({ backends }: Added, name: string, overflow: Overflow) {
  backends[name] = { ...backends[name], overflow };
}

const merge = (present: Config, added: Added): Config => ({
  ...present,
  backends: { ...present.backends, ...added.backends },
  profiles: { ...present.profiles, ...added.profiles },
  privacy: { ...present.privacy, ...added.privacy },
});

/** Asks what only the person knows. Returns false at the end of the input. */
function complete(
  added: Added,
  ask: NonNullable<Terminal["ask"]>,
  say: Terminal["say"],
): boolean {
  const config = () => merge({ version: 1 }, added);
  const plans = new Map(
    Object.keys(added.profiles).map((name) => {
      const { backend } = resolveProfile(config(), name, "locate");
      return [backend.name, backend];
    }),
  );
  for (const { name, provider, billing } of plans.values()) {
    if (billing !== "flat") continue;
    say(
      `What does the plan of ${name} do at its limit? Look at your account: ${limits[provider]}. Unless it refuses, each run needs --allow-metered.`,
    );
    let overflow: Overflow | undefined;
    while (!overflow) {
      const answer = ask("refuse, metered or unknown? [unknown] ");
      if (answer === undefined) return false;
      const text = answer.trim().toLowerCase() || "unknown";
      overflow = (["refuse", "metered", "unknown"] as const).find((value) =>
        value.startsWith(text),
      );
    }
    setOverflow(added, name, overflow);
  }

  const providers = knownProviders(config());
  say(
    "Name directories or remotes whose code some providers must not receive, such as: ~/work, github.com/acme/*",
  );
  say(
    "opencode passes the code on to the company that hosts the model, so refuse it too to keep the code from those.",
  );
  /** Says what is wrong with a rule, if anything. */
  const accepts = (name: string, rule: PrivacyRule): boolean => {
    try {
      validateConfig({ ...config(), privacy: { [name]: rule } });
      return true;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      for (const { key, message } of error.problems) say(`${key}: ${message}`);
      return false;
    }
  };
  for (let i = 1; ; ) {
    const answer = ask("Directories or remotes [none]: ")?.trim();
    if (answer === undefined) return false;
    if (!answer || /^(n|no|none)$/i.test(answer)) return true;
    const name = `repos-${i}`;
    const places = readPlaces(answer);
    if (!accepts(name, { ...places, deny: providers })) continue;
    const refused = ask(`Refuse there, of ${providers.join(", ")}: `);
    if (refused === undefined) return false;
    const deny = [...new Set(refused.split(/[\s,]+/).filter(Boolean))];
    if (!deny.length) {
      say("no provider was named, so there is no rule for it");
      continue;
    }
    const rule: PrivacyRule = { ...places, deny };
    if (!accepts(name, rule)) continue;
    for (const { message } of missingPaths({
      version: 1,
      privacy: { [name]: rule },
    }))
      say(`warning: ${message}`);
    added.privacy[name] = rule;
    i++;
  }
}

/** The directories and remotes of a list with commas. Only a directory can have a space. */
function readPlaces(text: string) {
  const isPath = (place: string) => /^[/~.]/.test(place);
  const places = text
    .split(",")
    .map((place) => place.trim())
    .flatMap((place) => (isPath(place) ? [place] : place.split(/\s+/)))
    .filter(Boolean);
  const paths = [...new Set(places.filter(isPath))];
  const remotes = [...new Set(places.filter((place) => !isPath(place)))];
  return {
    ...(paths.length && { paths }),
    ...(remotes.length && { remotes }),
  };
}

/** What was added, as TOML with a comment where it matters. */
function render(present: Config, added: Added): string {
  const config = merge(present, added);
  const parts: string[] = [];
  const add = (comment: string, table: object) =>
    parts.push(`${comment && `# ${comment}\n`}${stringify(table).trim()}\n`);
  for (const [name, backend] of Object.entries(added.backends))
    add(
      backend?.overflow
        ? 'overflow is what the plan does at its limit: only "refuse" runs without --allow-metered'
        : "",
      { backends: { [name]: backend } },
    );
  for (const [name, profile] of Object.entries(added.profiles)) {
    const { backend } = resolveProfile(config, name, "locate");
    add(
      backend.billing !== "metered"
        ? ""
        : backend.endpoint
          ? `Metered: a run costs money and needs --allow-metered${backend.provider === "deepseek" ? ". estafeta was not tried with this API yet" : ""}`
          : "Counts as metered, because no login with a plan was found: a run needs --allow-metered",
      { profiles: { [name]: profile } },
    );
  }
  for (const [name, rule] of Object.entries(added.privacy))
    add("", { privacy: { [name]: rule } });
  return parts.join("\n");
}

function sayRegistration(say: Terminal["say"]) {
  say("estafeta has no MCP server yet (#16). Once it has, register it with:");
  say("Claude Code: claude mcp add --scope user estafeta -- estafeta mcp");
  say("Codex: codex mcp add estafeta -- estafeta mcp");
}
