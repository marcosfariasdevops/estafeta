import type {
  Billing,
  Config,
  Harness,
  McpServer,
  Overflow,
  Profile,
  SandboxPolicy,
  SessionKind,
} from "../generated/schemas.ts";
import { expandHome } from "../paths.ts";
import { check, InputError } from "../validation.ts";
import { findService } from "./config.ts";
import { harnesses, loginBilling, type Protocol } from "./harnesses.ts";

/** Who serves the model, who pays and how to reach it. */
export interface ResolvedBackend {
  /** The name in the configuration, or the name of the harness for its own login. */
  name: string;
  /** Who receives the code. */
  provider: string;
  billing: Billing;
  /** Only for `flat`. */
  overflow?: Overflow;
  /** Whether a session needs the caller's authorization to spend money. */
  needsAuthorization: boolean;
  plan?: string;
  pricing?: string;
  /** Absent when the harness uses its own login. */
  endpoint?: {
    /** Absent when the harness has its own way to reach the service. */
    protocol?: Protocol;
    url: string;
    keyEnv?: string;
    headers: Record<string, string>;
  };
}

/** Everything the executor needs to open one session, except the contract. */
export interface ResolvedSession {
  profile: string;
  kind: SessionKind;
  harness: Harness;
  model: string;
  effort?: string;
  backend: ResolvedBackend;
  skills: { available: string[]; active: string[] };
  mcp: Record<string, McpServer>;
  sandbox: Required<SandboxPolicy>;
  coAuthor?: string;
}

export interface Resolution extends ResolvedSession {
  /**
   * What to try next, in order: each fallback of the profile followed by its
   * own fallbacks, and no profile twice.
   */
  fallbacks: ResolvedSession[];
}

type LoginBilling = (harness: Harness, model: string) => Billing;

/** Resolves a profile, or a tier, for one kind of session. Throws an InputError. */
export function resolveProfile(
  config: Config,
  name: string,
  kind: SessionKind,
  billing: LoginBilling = loginBilling,
): Resolution {
  const { profiles = {}, tiers = {} } = config;
  const first = Object.hasOwn(tiers, name) ? tiers[name] : name;
  const order: string[] = [];
  const visit = (next: string) => {
    if (order.includes(next)) return;
    order.push(next);
    for (const fallback of profiles[next]?.fallbacks ?? []) visit(fallback);
  };
  if (first !== undefined && Object.hasOwn(profiles, first)) visit(first);
  const [session, ...fallbacks] = order.map((profile) =>
    resolveSession(config, profile, kind, billing),
  );
  if (!session) {
    const known = [...Object.keys(profiles), ...Object.keys(tiers)];
    throw new InputError("profile", [
      {
        key: name,
        message: `does not exist; known profiles and tiers: ${known.join(", ") || "none"}`,
      },
    ]);
  }
  return { ...session, fallbacks };
}

function resolveSession(
  config: Config,
  name: string,
  kind: SessionKind,
  billing: LoginBilling,
): ResolvedSession {
  const profile = config.profiles?.[name] as Profile;
  const backend = resolveBackend(config, profile, billing);
  const sandbox = structuredClone(
    config.sandbox?.[profile.sandbox ?? "default"] ?? {},
  );
  check("config#/$defs/sandboxPolicy", sandbox, { trusted: true }); // fills in the defaults
  sandbox.tools = (sandbox.tools ?? []).map((path) => {
    const full = expandHome(path);
    return full.length > 1 ? full.replace(/\/$/, "") : full;
  });
  return {
    profile: name,
    kind,
    harness: profile.harness,
    model: profile.model,
    ...(profile.effort !== undefined && { effort: profile.effort }),
    backend,
    skills: resolveSkills(config, profile, backend.name, kind),
    mcp: Object.fromEntries(
      (profile.mcp ?? []).map((server) => [
        server,
        structuredClone(config.mcp?.[server]) as McpServer,
      ]),
    ),
    sandbox: sandbox as Required<SandboxPolicy>,
    ...(profile.co_author !== undefined && { coAuthor: profile.co_author }),
  };
}

function resolveBackend(
  config: Config,
  { harness, model, backend: name = harness }: Profile,
  loginBilling: LoginBilling,
): ResolvedBackend {
  const settings = config.backends?.[name] ?? {};
  const own = findService(config, name);
  const billing = own ? own.billing : loginBilling(harness, model);
  const overflow = settings.overflow ?? "unknown";
  const protocol = own
    ? harnesses[harness].protocols.find((known) => known in own.protocols)
    : undefined;
  return {
    name,
    // OpenCode sends a model of another service to that service
    provider:
      own?.provider ??
      (harness === "opencode" && !/^opencode(-go)?\//.test(model)
        ? "unknown"
        : harnesses[harness].login?.provider) ??
      "unknown",
    billing,
    ...(billing === "flat" && { overflow }),
    needsAuthorization:
      billing === "metered" || (billing === "flat" && overflow !== "refuse"),
    ...(settings.plan !== undefined && { plan: settings.plan }),
    ...(settings.pricing !== undefined && { pricing: settings.pricing }),
    ...(own && {
      endpoint: {
        ...(protocol && { protocol }),
        url: own.base_url + (protocol ? own.protocols[protocol] : ""),
        ...(own.key_env !== undefined && { keyEnv: own.key_env }),
        headers: { ...own.headers },
      },
    }),
  };
}

/**
 * `exclude` wins over `active`, and `active` over `available`. A review session
 * gets only the skills of rules that name it, so that the author's do not steer it.
 */
function resolveSkills(
  config: Config,
  { harness, model, skills = {} }: Profile,
  backend: string,
  kind: SessionKind,
): ResolvedSession["skills"] {
  const review = kind === "review";
  const available = new Set(review ? [] : skills.available);
  const active = new Set(review ? [] : skills.active);
  for (const rule of config.skill_rules ?? []) {
    // a model id can have the name of its provider in front, as in "opencode-go/deepseek-v4"
    const models = [model, model.slice(model.lastIndexOf("/") + 1)];
    if (
      !models.some((id) => matches(rule.model, id)) ||
      !matches(rule.backend, backend) ||
      !matches(rule.harness, harness) ||
      !(rule.kinds?.includes(kind) ?? !review)
    )
      continue;
    for (const skill of rule.available ?? []) available.add(skill);
    for (const skill of rule.active ?? []) active.add(skill);
  }
  for (const skill of skills.exclude ?? []) {
    available.delete(skill);
    active.delete(skill);
  }
  return {
    available: [...available].filter((skill) => !active.has(skill)),
    active: [...active],
  };
}

/** Matches a glob where `*` is any text and `?` one character. No glob matches everything. */
function matches(glob: string | undefined, text: string): boolean {
  if (glob === undefined) return true;
  // not a regular expression: many `*` would make one very slow
  let at = 0;
  let star = -1;
  let from = 0;
  for (let i = 0; i < text.length; ) {
    if (glob[at] === "*") {
      star = at++;
      from = i;
    } else if (glob[at] === "?" || glob[at] === text[i]) {
      at++;
      i++;
    } else if (star >= 0) {
      // let the last `*` take one character more
      at = star + 1;
      i = ++from;
    } else return false;
  }
  return /^\**$/.test(glob.slice(at));
}
