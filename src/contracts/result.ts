import type { ImplementResult, LocateResult } from "../generated/schemas.ts";
import { check, InputError, type Problem } from "../validation.ts";

export type {
  ImplementResult,
  LocateResult,
  Location,
  Observation,
  ReviewOutcome,
  RunStatus,
} from "../generated/schemas.ts";

/** Checks the result of a contract of this kind. Throws an InputError. */
export function validateResult(kind: "locate", value: unknown): LocateResult;
export function validateResult(
  kind: "implement",
  value: unknown,
): ImplementResult;
export function validateResult(
  kind: "locate" | "implement",
  value: unknown,
): LocateResult | ImplementResult {
  const problems = check(`result-${kind}`, value, { trusted: false });
  if (!problems.length && kind === "locate")
    problems.push(...backwards(value as LocateResult));
  if (problems.length) throw new InputError("result", problems);
  return value as LocateResult | ImplementResult;
}

function backwards({ locations }: LocateResult): Problem[] {
  return locations.flatMap(({ line_start, line_end }, i) =>
    line_end < line_start
      ? [
          {
            key: `locations[${i}].line_end`,
            message: "must not be before line_start",
          },
        ]
      : [],
  );
}
