import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { RunSummary } from "../generated/schemas.ts";
import { stateDir } from "../paths.ts";
import { check, InputError } from "../validation.ts";

/** The version of the records that this estafeta writes, and the newest that it reads. */
const version = 1;

export interface Ledger {
  records: RunSummary[];
  /** The lines that cannot be used, and why. */
  skipped: { line: number; message: string }[];
}

export const ledgerFile = () => join(stateDir(), "ledger", "runs.jsonl");

/**
 * Adds the summary of a run, once, after `finish`. Nothing in the ledger is ever
 * changed. The secrets are already gone: the recorder cleans what it writes.
 */
export function recordRun(summary: RunSummary, file = ledgerFile()): void {
  const problems = check("run-summary", summary, { trusted: true });
  if (problems.length) throw new InputError("ledger", problems);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "a+", 0o600);
  try {
    // one write, so that two runs that end together do not mix their lines
    const start = endsInLine(fd) ? "\n" : "";
    writeFileSync(fd, `${start}${JSON.stringify(summary)}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Whether a crash cut the last record. */
function endsInLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  const last = Buffer.alloc(1);
  return size > 0 && readSync(fd, last, 0, 1, size - 1) > 0 && last[0] !== 10;
}

/** Reads the ledger. A line that it cannot use is skipped, and stays as it is. */
export function readLedger(file = ledgerFile()): Ledger {
  const ledger: Ledger = { records: [], skipped: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ledger;
    throw error;
  }
  for (const [i, line] of text.split("\n").entries()) {
    if (!line) continue;
    const record = parseRecord(line);
    if (typeof record === "string")
      ledger.skipped.push({ line: i + 1, message: record });
    else ledger.records.push(record);
  }
  return ledger;
}

/** The record of a line, or why it cannot be used. */
function parseRecord(line: string): RunSummary | string {
  let record: RunSummary;
  try {
    record = JSON.parse(line);
  } catch {
    return "is not valid JSON";
  }
  // an older version is converted here, when there is one
  const found: unknown = record?.schema_version;
  if (typeof found === "number" && found > version)
    return `has schema_version ${found}, from a newer estafeta`;
  const [problem] = check("run-summary", record, { trusted: false });
  if (problem) return [problem.key, problem.message].filter(Boolean).join(": ");
  if (Number.isNaN(Date.parse(record.started_at)))
    return "started_at: is not a time";
  return record;
}
