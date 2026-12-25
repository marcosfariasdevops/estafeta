import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Billing, Harness, Protocols } from "../generated/schemas.ts";

export type Protocol = keyof Protocols;

/** In milliseconds since 1970. */
export type LoginEnd = number | "never" | "unknown";

interface HarnessFacts {
  /** The models whose reasoning it was seen to send as text (docs/spikes/token-estimation.md). */
  streamsReasoning?: RegExp;
  /** The protocols it can use with a backend, best first. */
  protocols: Protocol[];
  /** Its own login: who receives the code, where the login is and how it is billed. */
  login?: {
    provider: string;
    file?: string;
    billing(login: unknown, model: string): Billing;
    /** When it ends; `undefined` for a format that estafeta does not know. */
    end(login: unknown): LoginEnd | undefined;
  };
}

/** What estafeta knows about each harness (ADR 0003). */
export const harnesses: Record<Harness, HarnessFacts> = {
  opencode: {
    streamsReasoning: /^(opencode-go\/)?deepseek-v4\.1-flash$/,
    protocols: [],
    login: {
      provider: "opencode",
      billing: (_, model) =>
        model.startsWith("opencode-go/") ? "flat" : "metered",
      // only this account is used, and it is a key
      end: (login) => (field(login, "opencode", "key") ? "never" : undefined),
    },
  },
  codex: {
    protocols: ["openai-responses"],
    login: {
      provider: "openai",
      file: ".codex/auth.json",
      billing: (login) =>
        field(login, "auth_mode") === "chatgpt" &&
        !field(login, "OPENAI_API_KEY")
          ? "flat"
          : "metered",
      end: (login) =>
        field(login, "auth_mode") === "chatgpt"
          ? tokenEnd(field(login, "tokens", "access_token"))
          : field(login, "OPENAI_API_KEY")
            ? "never"
            : undefined,
    },
  },
  claude: {
    protocols: ["anthropic-messages"],
    login: {
      provider: "anthropic",
      file: ".claude/.credentials.json",
      // an enterprise plan can charge per use
      billing: (login) =>
        ["pro", "max", "team"].includes(
          field(login, "claudeAiOauth", "subscriptionType"),
        )
          ? "flat"
          : "metered",
      end: (login) =>
        field(login, "claudeAiOauth", "accessToken")
          ? time(at(login, "claudeAiOauth", "expiresAt"))
          : undefined,
    },
  },
  antigravity: {
    protocols: [],
    login: {
      provider: "google",
      file: ".gemini/antigravity-cli/antigravity-oauth-token-unified",
      billing: (login) =>
        field(login, "auth_method") === "consumer" ? "flat" : "metered",
      // where it holds its end was not looked at yet (#99)
      end: (login) => (field(login, "auth_method") ? "unknown" : undefined),
    },
  },
  "deepseek-harness": { protocols: ["openai-chat", "anthropic-messages"] },
};

/** What is at this place of a login file. */
function at(value: unknown, ...keys: string[]): unknown {
  let found = value;
  for (const key of keys)
    found =
      typeof found === "object" && found !== null
        ? (found as Record<string, unknown>)[key]
        : undefined;
  return found;
}

/** The text at this place of a login file. */
function field(value: unknown, ...keys: string[]): string {
  const found = at(value, ...keys);
  return typeof found === "string" ? found : "";
}

/** A time that a Date can hold. */
function time(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 && value <= 8.64e15
    ? value
    : undefined;
}

/** The end that a JSON web token says. Nobody checks its signature here. */
function tokenEnd(token: string): number | undefined {
  try {
    const [, claims = ""] = token.split(".");
    const end = at(
      JSON.parse(Buffer.from(claims, "base64url").toString()),
      "exp",
    );
    return typeof end === "number" ? time(end * 1000) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How the harness's own login is billed. A login that is missing or that
 * estafeta does not recognize counts as metered.
 */
export function loginBilling(
  harness: Harness,
  model: string,
  home = homedir(),
): Billing {
  const login = harnesses[harness].login;
  if (!login) return "metered";
  let content: unknown;
  if (login.file)
    try {
      content = JSON.parse(readFileSync(join(home, login.file), "utf8"));
    } catch {
      return "metered";
    }
  return login.billing(content, model);
}
