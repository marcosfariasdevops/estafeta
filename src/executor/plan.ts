import type { ResolvedBackend } from "../config/resolve.ts";

/** What the provider says about the limits of a flat plan. */
export interface PlanUsage {
  /** Whether a limit is reached. */
  reached: boolean;
  /** Whether every window is known to be below its limit. */
  below: boolean;
  /** When each window starts again, in milliseconds since 1970. */
  resetsAt: number[];
}

const go = "https://opencode.ai/inference/go";
const windows = ["rolling", "weekly", "monthly"];

/**
 * Asks the provider for the usage of a plan. Undefined when it has no endpoint
 * for that, or when the answer cannot be read. Only OpenCode Go has one
 * (docs/spikes/backends.md), and it needs a backend with a key: which account
 * the login of a harness belongs to is not known here.
 */
export async function readPlanUsage(
  { endpoint }: Pick<ResolvedBackend, "endpoint">,
  get: typeof fetch = fetch,
): Promise<PlanUsage | undefined> {
  const key = endpoint?.keyEnv && process.env[endpoint.keyEnv];
  // the key goes only to the service that it is for
  if (!endpoint || !key || !isGo(endpoint.url)) return undefined;
  try {
    const response = await get(`${go}/v1/usage`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? parseUsage(await response.json()) : undefined;
  } catch {
    // an unknown usage is not an error: the cost of the run is unknown then
    return undefined;
  }
}

/** The address as it is sent: "go/../x" is another service. */
function isGo(url: string): boolean {
  return URL.canParse(url) && `${new URL(url).href}/`.startsWith(`${go}/`);
}

function parseUsage(body: unknown): PlanUsage | undefined {
  const { usage } = body as { usage: Record<string, unknown> };
  const found = windows.map((name) => {
    const { status, percent, resetsAt } = (usage[name] ?? {}) as Record<
      string,
      unknown
    >;
    return { status, percent, resetsAt: Date.parse(String(resetsAt)) };
  });
  // nobody has seen the rest of such an answer yet (#65)
  if (found.some(({ status }) => status === "rate-limited"))
    return { reached: true, below: false, resetsAt: [] };
  if (
    !found.every(
      ({ status, percent, resetsAt }) =>
        typeof status === "string" &&
        Number.isFinite(percent) &&
        Number.isFinite(resetsAt),
    )
  )
    return undefined;
  const full = (percent: unknown) => (percent as number) >= 100;
  return {
    reached: found.some(({ percent }) => full(percent)),
    // a status that nobody has seen yet says neither
    below: found.every(
      ({ status, percent }) => status === "ok" && !full(percent),
    ),
    resetsAt: found.map(({ resetsAt }) => resetsAt),
  };
}
