import { readFileSync } from "node:fs";
import type { TraceRecord } from "../generated/schemas.ts";
import { check, InputError } from "../validation.ts";

/**
 * Reads a trace. A last line without its end was cut by a crash and is left out;
 * any other broken line, or a newer format, throws an InputError.
 */
export function readTrace(file: string): TraceRecord[] {
  const lines = readFileSync(file, "utf8").split("\n").slice(0, -1);
  const refuse = (line: number, message: string) =>
    new InputError(file, [{ key: `line ${line}`, message }]);
  if (!lines.length) throw refuse(1, "a trace starts with its header");
  let trace: string | undefined;
  let ended = false;
  return lines.map((text, i) => {
    let record: TraceRecord;
    try {
      record = JSON.parse(text) as TraceRecord;
    } catch {
      throw refuse(i + 1, "is not valid JSON");
    }
    const type = i === 0 ? "header" : record?.type;
    if (type !== "header" && type !== "span" && type !== "event")
      throw refuse(i + 1, "is not a header, a span or an event");
    if (type === "header" && i > 0) throw refuse(i + 1, "is a second header");
    const [problem] = check(`trace#/$defs/${type}`, record, { trusted: false });
    if (problem) throw refuse(i + 1, `${problem.key}: ${problem.message}`);
    trace ??= record.trace_id;
    if (record.trace_id !== trace)
      throw refuse(i + 1, "trace_id: is the one of another run");
    if (ended) throw refuse(i + 1, "comes after the run span, the last one");
    ended = record.type === "span" && record.name === "run";
    if (record.type === "span" && record.end_ns < record.start_ns)
      throw refuse(i + 1, "end_ns: must not be before start_ns");
    return record;
  });
}
