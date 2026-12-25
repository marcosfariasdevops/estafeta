import type { Backend, Config, Profile } from "../generated/schemas.ts";
import { readInput } from "../input.ts";
import { configFile, expandHome, followLinks } from "../paths.ts";
import { isLost, lost, protectedPlaces } from "../policy/protected.ts";
import { check, InputError, type Problem } from "../validation.ts";
import { harnesses } from "./harnesses.ts";

/** Reads and checks the user's configuration. Throws an InputError. */
export function loadConfig(file = configFile()): Config {
  return validateConfig(readInput(file), file);
}

/** Checks a configuration and returns a copy with its defaults. Throws an InputError. */
export function validateConfig(value: unknown, source = "config"): Config {
  let copy: unknown;
  try {
    copy = structuredClone(value);
  } catch {
    const message = "is nested too deeply, or holds more than plain data";
    throw new InputError(source, [{ key: "", message }]);
  }
  const problems = check("config", copy, { trusted: true });
  if (!problems.length) problems.push(...findConflicts(copy as Config));
  if (problems.length) throw new InputError(source, problems);
  return copy as Config;
}

/** The service of this name; undefined for the login of a harness or an unknown name. */
export function findService(
  { backends = {} }: Config,
  name: string,
): Backend | undefined {
  return Object.hasOwn(backends, name) && !Object.hasOwn(harnesses, name)
    ? (backends[name] as Backend)
    : undefined;
}

/** The names that a privacy rule can use, in lower case. */
export function knownProviders(config: Config): string[] {
  const providers = new Set(
    [
      "deepseek",
      ...Object.values(harnesses).flatMap(({ login }) => login?.provider ?? []),
      ...Object.keys(config.backends ?? {}).flatMap(
        (name) => findService(config, name)?.provider ?? [],
      ),
    ].map((name) => name.toLowerCase()),
  );
  providers.delete("unknown");
  return [...providers].sort();
}

function findConflicts(config: Config): Problem[] {
  const problems: Problem[] = [];
  const add = (key: string, message: string) => problems.push({ key, message });
  const { profiles = {}, backends = {}, tiers = {} } = config;

  for (const name of Object.keys(backends)) {
    const key = `backends.${name}`;
    if (Object.hasOwn(harnesses, name)) {
      if (!harnesses[name as keyof typeof harnesses].login)
        add(key, `is the name of a harness without a login; use another name`);
      continue;
    }
    const backend = findService(config, name);
    if (!backend) continue;
    if (backend.billing !== "flat")
      for (const field of ["overflow", "plan"] as const)
        if (backend[field] !== undefined)
          add(`${key}.${field}`, 'is only for billing = "flat"');
    if (backend.billing !== "free" && !backend.key_env)
      add(`${key}.key_env`, "is required: the variable that holds the key");
    for (const [header, text] of Object.entries(backend.headers ?? {})) {
      if (
        /auth|cookie|key|token|secret|passw|credential/i.test(header) ||
        holdsSecret(text) ||
        /[A-Za-z0-9+_=]{24,}/.test(text)
      )
        add(
          `${key}.headers.${header}`,
          "looks like a secret; put the key in the variable that key_env names",
        );
      if (/[{}]/.test(text.replaceAll("{run_id}", "")))
        add(`${key}.headers.${header}`, "knows only the placeholder {run_id}");
    }
  }

  for (const [name, server] of Object.entries(config.mcp ?? {}))
    for (const [field, text] of [
      ["command", server.command ?? ""],
      ...(server.args ?? []).map((arg, i) => [`args[${i}]`, arg]),
      ["url", server.url ?? ""],
    ] as [string, string][])
      if (holdsSecret(text))
        add(
          `mcp.${name}.${field}`,
          "looks like a secret; name its environment variable in env",
        );

  for (const [name, { tools = [] }] of Object.entries(config.sandbox ?? {})) {
    if (!tools.length) continue;
    const includes = protectedPlaces();
    for (const [i, path] of tools.entries()) {
      const full = expandHome(path);
      const steps = followLinks(full);
      const found = isLost(full, steps)
        ? [lost]
        : includes(steps, "read").map(({ what }) => what);
      for (const what of found)
        add(`sandbox.${name}.tools[${i}]`, `${what}; name other directories`);
    }
  }

  for (const [name, target] of Object.entries(tiers)) {
    if (Object.hasOwn(profiles, name))
      add(`tiers.${name}`, "is also the name of a profile; rename one");
    if (!Object.hasOwn(profiles, target))
      add(`tiers.${name}`, "names a profile that does not exist");
  }

  for (const [name, profile] of Object.entries(profiles)) {
    const key = `profiles.${name}`;
    const backend = backendProblem(config, profile);
    if (backend) add(`${key}.backend`, backend);
    const policy = profile.sandbox ?? "default";
    for (const [i, server] of (profile.mcp ?? []).entries()) {
      const problem = Object.hasOwn(config.mcp ?? {}, server)
        ? hostProblem(config, config.mcp?.[server]?.url, policy)
        : "names a server that is not in mcp";
      if (problem) add(`${key}.mcp[${i}]`, problem);
    }
    if (
      profile.sandbox &&
      profile.sandbox !== "default" &&
      !Object.hasOwn(config.sandbox ?? {}, profile.sandbox)
    )
      add(`${key}.sandbox`, "names a policy that is not in sandbox");
    for (const [i, fallback] of (profile.fallbacks ?? []).entries())
      if (!Object.hasOwn(profiles, fallback))
        add(`${key}.fallbacks[${i}]`, "names a profile that does not exist");
  }
  const providers = knownProviders(config);
  for (const [name, rule] of Object.entries(config.privacy ?? {})) {
    const key = `privacy.${name}`;
    if (name === "default" && (rule.paths || rule.remotes))
      add(
        key,
        "applies wherever no other rule covers the whole workspace; remove paths and remotes",
      );
    if (name !== "default" && !rule.paths && !rule.remotes)
      add(key, "matches nothing; add paths or remotes");
    // a typing error in a name would silently let the code out
    for (const field of ["allow", "deny"] as const)
      for (const [i, provider] of (rule[field] ?? []).entries())
        if (!providers.includes(provider.toLowerCase()))
          add(
            `${key}.${field}[${i}]`,
            `"${provider}" is not a provider; known: ${providers.join(", ")}`,
          );
  }
  problems.push(...cycles(profiles));
  return problems;
}

/** The jail opens no host by itself, so the user has to name the one of an MCP server. */
function hostProblem(
  { sandbox = {} }: Config,
  url: string | undefined,
  policy: string,
): string | undefined {
  if (url === undefined) return undefined;
  if (!URL.canParse(url)) return "has a url that is not a valid URL";
  const { hostname } = new URL(url);
  // a policy that does not exist has an error of its own
  if (policy !== "default" && !Object.hasOwn(sandbox, policy)) return undefined;
  const allow_hosts = [hostname];
  if (
    check("config#/$defs/sandboxPolicy", { allow_hosts }, { trusted: true })
      .length
  )
    return `needs the host ${hostname}, and allow_hosts cannot hold it: only a domain name works there`;
  return sandbox[policy]?.allow_hosts?.includes(hostname)
    ? undefined
    : `needs the host ${hostname}; add it to allow_hosts of sandbox.${policy}`;
}

/** Whether the text has the shape of a key. It finds common mistakes, not every secret. */
function holdsSecret(text: string): boolean {
  return (
    /(^|[^A-Za-z0-9])(sk[-_]|gsk_|hf_|gh[opsur]_|github_pat_|xox[a-z]-|AIza|AKIA|eyJ)/.test(
      text,
    ) ||
    /\bbearer\s+[^\s$]|\bbasic\s+[a-z0-9+/]+=|(key|token|secret|password)=(?!\d+([\s&]|$))[^\s$/]/i.test(
      text,
    ) ||
    // any value but a variable, with or without a scheme in front
    /\bauthorization["']?\s*:\s*(?!["']?(\w+\s+)?\$)\S/i.test(text) ||
    // the login of HTTP is "user:password" in base64
    [...text.matchAll(/\bbasic\s+([\w+/-]+)/gi)].some(([, login = ""]) =>
      /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(
        Buffer.from(login, "base64").toString("latin1"),
      ),
    )
  );
}

function backendProblem(
  config: Config,
  { harness, model, backend: name }: Profile,
): string | undefined {
  const { protocols, login } = harnesses[harness];
  if (name === undefined || name === harness)
    return login
      ? undefined
      : `is required: ${harness} has no login of its own`;
  if (Object.hasOwn(harnesses, name))
    return `is the login of ${name}, which ${harness} cannot use`;
  const backend = findService(config, name);
  if (!backend) return "names a service that is not in backends";
  // OpenCode reaches its own service without a protocol of ours
  if (harness === "opencode") {
    if (backend.provider !== "opencode")
      return "must be a service of OpenCode; others were not tried with this harness";
    // the model id decides who pays, whatever the backend says
    return model.startsWith("opencode-go/")
      ? undefined
      : 'needs a model that starts with "opencode-go/"; leave backend out for others';
  }
  if (!protocols.length) return `cannot be set: ${harness} uses only its login`;
  if (!protocols.some((protocol) => protocol in backend.protocols))
    return `speaks none of the protocols of ${harness}: ${protocols.join(", ")}`;
  return undefined;
}

/** Reports each cycle in the fallbacks once, at the profile where it is found. */
function cycles(profiles: Record<string, Profile>): Problem[] {
  const problems: Problem[] = [];
  const done = new Set<string>();
  const visit = (name: string, path: string[]) => {
    if (path.includes(name)) {
      const cycle = [...path.slice(path.indexOf(name)), name].join(" -> ");
      problems.push({
        key: `profiles.${path.at(-1)}.fallbacks`,
        message: `must not lead back to the same profile: ${cycle}`,
      });
      return;
    }
    if (done.has(name) || !Object.hasOwn(profiles, name)) return;
    for (const next of profiles[name]?.fallbacks ?? [])
      visit(next, [...path, name]);
    done.add(name);
  };
  for (const name of Object.keys(profiles)) visit(name, []);
  return problems;
}
