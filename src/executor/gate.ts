import type { ResolvedBackend, ResolvedSession } from "../config/resolve.ts";
import type { Config, RunContext } from "../generated/schemas.ts";
import {
  findRepositories,
  type Part,
  refuseParts,
  type Scope,
} from "../policy/scope.ts";
import type { Recorder, Span } from "../telemetry/recorder.ts";
import { type PlanUsage, readPlanUsage } from "./plan.ts";

/** Why a session may not open. The code is the error code of the run too. */
export interface SessionRefusal {
  code:
    | "repository_unreadable"
    | "provider_forbidden"
    | "metered_not_authorized"
    | "limit_reached";
  message: string;
}

export interface GateOptions {
  config: Config;
  /** The contract of the run, with its workspace as the user wrote it. */
  contract: Scope;
  /** The caller's authorization to spend money in this run. Never from a contract. */
  allowMetered: boolean;
  recorder: Recorder;
  readUsage?: (backend: ResolvedBackend) => Promise<PlanUsage | undefined>;
  /** Milliseconds since 1970. */
  now?: () => number;
}

/**
 * Decides whether the sessions of one run may open (ADR 0003, docs/privacy.md).
 * Every session has to pass here right before it opens: the first, each
 * fallback and the review. Make it before the run changes anything, because it
 * looks at the workspace once.
 */
export class Gate {
  readonly #options: GateOptions;
  readonly #parts: Part[] | SessionRefusal;
  /** The first reading of each flat plan that a session was let through on. */
  readonly #plans = new Map<
    string,
    { backend: ResolvedBackend; before: PlanUsage | undefined }
  >();

  constructor(options: GateOptions) {
    this.#options = options;
    try {
      this.#parts = findRepositories(options.contract);
    } catch (error) {
      this.#parts = {
        code: "repository_unreadable",
        message: `cannot tell which privacy rules apply: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Why this session may not open; undefined when it may. A refusal is recorded
   * in `parent`, the run or the round of the session. After it, a run without
   * its first or review session ends as `refused` with the code, and a fallback
   * is skipped.
   */
  async refuse(
    session: ResolvedSession,
    role: "first" | "fallback" | "review",
    parent: Span = this.#options.recorder.run,
  ): Promise<SessionRefusal | undefined> {
    const refusal = await this.#find(session);
    if (!refusal) return undefined;
    const span = parent.child("session_open");
    span.describe(contextOf(session));
    span.end("error", refusal.code);
    if (role === "fallback")
      this.#options.recorder.run.count("estafeta.fallbacks_refused");
    return refusal;
  }

  /**
   * The `planStayedBelowLimit` of the outcome. Ask after the last session, right
   * before `finish`. False when the run used no flat plan.
   */
  async planStayedBelowLimit(): Promise<boolean> {
    const plans = await Promise.all(
      [...this.#plans.values()].map(async ({ backend, before }) => ({
        before,
        after: before?.below ? await this.#read(backend) : undefined,
      })),
    );
    const end = (this.#options.now ?? Date.now)();
    return (
      plans.length > 0 &&
      plans.every(
        ({ before, after }) =>
          before?.below &&
          after?.below &&
          before.resetsAt.every((time) => time > end),
      )
    );
  }

  async #find(session: ResolvedSession): Promise<SessionRefusal | undefined> {
    const { config, allowMetered } = this.#options;
    const { profile, backend } = session;
    if (!Array.isArray(this.#parts)) return this.#parts;
    const forbidden = refuseParts(config, this.#parts, session);
    if (forbidden)
      return { code: "provider_forbidden", message: forbidden.message };
    if (backend.needsAuthorization && allowMetered !== true)
      return {
        code: "metered_not_authorized",
        message:
          backend.billing === "flat"
            ? `profile ${profile} uses the plan of ${backend.name}, which may charge after its limit: allow metered spending for this run, or look at the setting of the account and write overflow = "refuse" in backends.${backend.name}`
            : `profile ${profile} is billed per use by ${backend.name}: allow metered spending for this run`,
      };
    if (backend.billing !== "flat") return undefined;
    const usage = await this.#read(backend);
    if (usage?.reached)
      return {
        code: "limit_reached",
        message: `profile ${profile} uses the plan of ${backend.name}, and its limit is reached`,
      };
    if (!this.#plans.has(backend.name))
      this.#plans.set(backend.name, { backend, before: usage });
    return undefined;
  }

  #read(backend: ResolvedBackend): Promise<PlanUsage | undefined> {
    return (this.#options.readUsage ?? readPlanUsage)(backend);
  }
}

/** What a trace says about a session. */
export function contextOf(session: ResolvedSession): Partial<RunContext> {
  const { profile, harness, model, effort, backend } = session;
  return {
    "estafeta.profile": profile,
    "gen_ai.agent.name": harness,
    "estafeta.backend": backend.name,
    "estafeta.billing": backend.billing,
    "gen_ai.provider.name": backend.provider,
    "gen_ai.request.model": model,
    ...(effort !== undefined && { "gen_ai.request.reasoning.level": effort }),
  };
}
