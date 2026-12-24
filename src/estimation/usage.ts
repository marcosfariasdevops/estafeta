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
 * or the model call ends. What was reported stays: a turn is estimated only
 * when its model calls do not have the count either, and never below what they
 * have. The cache counts stay unknown, because no text shows them.
 * The span stops here: its time does not include the estimate.
 */
export async function estimateUsage(
  span: Span,
  { harness, model }: { harness: Harness; model: string },
  text: TurnText,
): Promise<void> {
  const { prompt, answer, thoughts = "", toolInputs, toolOutputs } = text;
  // without a thought, nobody knows whether the model had none
  const showsReasoning =
    Boolean(thoughts) &&
    Boolean(harnesses[harness].streamsReasoning?.test(model));
  const read = () => {
    const input = span.tokens("input");
    const output = span.tokens("output");
    const reasoning = span.tokens("reasoning");
    const wanted = {
      input: input.value === undefined,
      output: output.value === undefined,
      reasoning: reasoning.value === undefined && showsReasoning,
    };
    return { input, output, reasoning, wanted };
  };
  const first = read().wanted;
  if (!Object.values(first).includes(true)) return;
  span.stop();

  const estimator = await estimatorFor(model);
  const count = async (first: string, others: string[] = []) => {
    const { text, cut } = join(first, others);
    return { value: await estimator.countInSteps(text), cut };
  };
  const sent = first.input ? await count(prompt, toolOutputs) : undefined;
  const seen = await count(thoughts);
  const visible = first.output ? await count(answer, toolInputs) : undefined;
  // a timeout can have ended the span during the wait
  if (span.ended) return;
  // and a count can have arrived
  const { input, output, reasoning, wanted } = read();
  const counts: Counts = {};
  if (wanted.input && sent)
    counts.input = {
      value: Math.max(
        sent.value,
        input.atLeast,
        // input includes both
        span.tokens("cache_read").atLeast + span.tokens("cache_write").atLeast,
      ),
      // always a lower bound for addUsage: most of the input is hidden
      source: "estimated",
    };

  const thought =
    reasoning.value === undefined
      ? {
          value: Math.max(seen.value, reasoning.atLeast),
          lowerBound:
            seen.cut || !showsReasoning || reasoning.atLeast > seen.value,
        }
      : {
          value: reasoning.value,
          lowerBound: reasoning.lower_bound ?? false,
        };
  if (wanted.reasoning)
    counts.reasoning = {
      ...thought,
      // output includes reasoning
      value: Math.min(thought.value, output.value ?? thought.value),
      source: "estimated",
      lowerBound:
        thought.lowerBound ||
        (output.lower_bound === true && thought.value > (output.value ?? 0)),
    };
  if (wanted.output && visible) {
    const value = visible.value + thought.value;
    counts.output = {
      value: Math.max(value, output.atLeast),
      source: "estimated",
      lowerBound: visible.cut || thought.lowerBound || output.atLeast > value,
    };
  }
  span.usage(counts, estimator.name);
}

/** One text of a limited size, whatever the jail returned. */
function join(first: string, others: string[]): { text: string; cut: boolean } {
  let text = first.slice(0, maxCounted);
  if (first.length > maxCounted) return { text, cut: true };
  for (const other of others) {
    if (!other) continue;
    const room = maxCounted - text.length - 1;
    if (room <= 0) return { text, cut: true };
    text += `${text && "\n"}${other.slice(0, room)}`;
    if (other.length > room) return { text, cut: true };
  }
  return { text, cut: false };
}
