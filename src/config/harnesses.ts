import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Billing, Harness, Protocols } from "../generated/schemas.ts";

export type Protocol = keyof Protocols;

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
    },
  },
  antigravity: {
    protocols: [],
    login: {
      provider: "google",
      file: ".gemini/antigravity-cli/antigravity-oauth-token-unified",
      billing: (login) =>
        field(login, "auth_method") === "consumer" ? "flat" : "metered",
    },
  },
  "deepseek-harness": { protocols: ["openai-chat", "anthropic-messages"] },
};

/** The text at this place of a login file. */
function field(value: unknown, ...keys: string[]): string {
  let found = value;
  for (const key of keys)
    found =
      typeof found === "object" && found !== null
        ? (found as Record<string, unknown>)[key]
        : undefined;
  return typeof found === "string" ? found : "";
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
