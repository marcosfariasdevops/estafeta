import { harnesses } from "../config/harnesses.ts";
import type { Harness } from "../generated/schemas.ts";
import type { Span } from "../telemetry/recorder.ts";
import type { Counts } from "../telemetry/usage.ts";
import { estimatorFor, maxCounted } from "./estimator.ts";

/** The text of a turn that estafeta can see. Join the chunks of a stream first. */
export interface TurnText {
  /** What estafeta sent. */
  prompt: string;
  answer: string;
  /** The thought chunks, where the harness sends them. */
  thoughts?: string;
  /** What the model wrote to call its tools. */
  toolInputs?: string[];
  /** What the tools returned to the model. */
  toolOutputs?: string[];
}

/**
 * Fills in the token counts that the harness did not report, before the turn
 * ends. What was reported stays. The cache counts stay unknown, because no
 * text shows them.
 */
export async function estimateUsage(
  turn: Span,
  { harness, model }: { harness: Harness; model: string },
  text: TurnText,
): Promise<void> {
  const streams = harnesses[harness].streamsReasoning ?? false;
  const wanted = (["input", "output", "reasoning"] as const).filter(
    (metric) =>
      turn.tokens(metric).value === undefined &&
      (metric !== "reasoning" || streams),
  );
  if (!wanted.length) return;

  const estimator = await estimatorFor(model);
  const count = (...texts: string[]) => {
    const all = texts.filter(Boolean).join("\n");
    return { value: estimator.count(all), cut: all.length > maxCounted };
  };
  const { prompt, answer, thoughts = "", toolInputs = [] } = text;
  const counts: Counts = {};
  if (wanted.includes("input"))
    counts.input = {
      value: count(prompt, ...(text.toolOutputs ?? [])).value,
      // always a lower bound for addUsage: most of the input is hidden
      source: "estimated",
    };

  const known = turn.tokens("reasoning");
  const seen = count(thoughts);
  const reasoning =
    known.value === undefined
      ? { value: seen.value, lowerBound: seen.cut || !streams }
      : { value: known.value, lowerBound: known.lower_bound ?? false };
  if (wanted.includes("reasoning"))
    counts.reasoning = { ...reasoning, source: "estimated" };
  if (wanted.includes("output")) {
    const visible = count(answer, ...toolInputs);
    counts.output = {
      // output includes reasoning
      value: visible.value + reasoning.value,
      source: "estimated",
      lowerBound: visible.cut || reasoning.lowerBound,
    };
  }
  turn.usage(counts, estimator.name);
}
