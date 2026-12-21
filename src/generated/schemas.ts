// Generated from schemas/ by scripts/dev/schema-types.ts. Do not edit.

/**
 * Result of an implement contract.
 */
export type ImplementResult = {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * Kind of the contract.
   */
  kind: "implement";
  /**
   * The id of the contract.
   */
  id: string;
  /**
   * The id of the run.
   */
  run_id: string;
  status: RunStatus;
  error?: RunError;
  usage?: Usage;
  observations?: Observations;
  changed_files: ChangedFile[];
  /**
   * One entry per round, in order.
   */
  checks: CheckResult[];
  review: ReviewResult;
  /**
   * the full hash of a commit
   */
  commit?: string;
};
/**
 * How the run ended.
 */
export type RunStatus =
  | "succeeded"
  | "check_failed"
  | "changes_requested"
  | "review_unclear"
  | "scope_violation"
  | "refused"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "interrupted";
/**
 * @maxItems 20
 */
export type Observations = Observation[];
/**
 * How the review ended. "skipped": the contract asked for none. "not_run": the run ended before it.
 */
export type ReviewOutcome = "approve" | "changes" | "unclear" | "skipped" | "not_run";

export interface Schemas {
  "contract-implement.schema.json": ImplementContract;
  "contract-locate.schema.json": LocateContract;
  "result-implement.schema.json": ImplementResult;
  "result-locate.schema.json": LocateResult;
}
/**
 * Change files inside a scope, until a check passes and a review approves.
 */
export interface ImplementContract {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * What kind of work this is.
   */
  kind: "implement";
  /**
   * Name of the contract, chosen by the caller.
   */
  id: string;
  /**
   * Name of a profile, or of a tier that the user's configuration maps to one.
   */
  profile: string;
  /**
   * Root of the workspace. Left out, it is the directory of the caller.
   */
  cwd?: string;
  /**
   * Time limit of the whole run, in seconds.
   */
  timeout?: number;
  /**
   * The task, in plain words.
   */
  brief: string;
  /**
   * Files and directories the agent may read; "." is the whole repository. Left out, it is the whole repository. Git-ignored paths are included only when named.
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  read?: string[];
  /**
   * Paths hidden from the agent, also inside read and write paths.
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  deny?: string[];
  /**
   * Mount .git read-only. Only when read is the whole repository and nothing is denied.
   */
  history?: boolean;
  /**
   * Main language of the work. Only used to group results.
   */
  language?: string;
  /**
   * Kind of change. Only used to group results.
   */
  category?: "bugfix" | "feature" | "refactor" | "test" | "docs";
  /**
   * Files and directories the agent may change. A file that does not exist yet needs its directory here.
   *
   * @minItems 1
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  write: string[];
  /**
   * Git-ignored paths the check may write, such as target/ or dist/. Never committed.
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  scratch?: string[];
  /**
   * a shell command on one line
   */
  check: string;
  /**
   * Rounds the agent has to make the check pass.
   */
  max_attempts?: number;
  /**
   * After the last failed check: stop, or try once more with the first fallback of the profile.
   */
  on_fail?: "stop" | "next-profile";
  /**
   * Whether another session reviews the change before the commit.
   */
  review?: "always" | "never";
  /**
   * Profile of the review. Left out, it is the profile of the contract, in a new session.
   */
  review_profile?: string;
  /**
   * a commit header on one line, at most 100 characters
   */
  commit: string;
}
/**
 * Find the places that talk about a topic. Read-only.
 */
export interface LocateContract {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * What kind of work this is.
   */
  kind: "locate";
  /**
   * Name of the contract, chosen by the caller.
   */
  id: string;
  /**
   * Name of a profile, or of a tier that the user's configuration maps to one.
   */
  profile: string;
  /**
   * Root of the workspace. Left out, it is the directory of the caller.
   */
  cwd?: string;
  /**
   * Time limit of the whole run, in seconds.
   */
  timeout?: number;
  /**
   * The task, in plain words.
   */
  brief: string;
  /**
   * Files and directories the agent may read; "." is the whole repository. Left out, it is the whole repository. Git-ignored paths are included only when named.
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  read?: string[];
  /**
   * Paths hidden from the agent, also inside read and write paths.
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  deny?: string[];
  /**
   * Mount .git read-only. Only when read is the whole repository and nothing is denied.
   */
  history?: boolean;
  /**
   * Main language of the work. Only used to group results.
   */
  language?: string;
  /**
   * Files, directories or globs to search.
   *
   * @minItems 1
   *
   * Items: a path or glob relative to the workspace, without "..", "." or empty segments, and not inside .git
   */
  targets: string[];
  /**
   * What to look for.
   */
  topic: string;
  /**
   * Most locations to return.
   */
  max_results?: number;
}
/**
 * Why the run did not succeed.
 */
export interface RunError {
  /**
   * a stable code in snake_case
   */
  code: string;
  message: string;
}
/**
 * Tokens of the whole run.
 */
export interface Usage {
  input: TokenCount;
  output: TokenCount;
  cache_read?: TokenCount;
  cache_write?: TokenCount;
  reasoning?: TokenCount;
}
/**
 * A number of tokens and where it comes from (ADR 0004). An unknown count has no value; it is never 0.
 */
export interface TokenCount {
  value?: number;
  /**
   * @minItems 1
   */
  sources: ("reported" | "backend" | "estimated" | "unknown")[];
  lower_bound?: boolean;
}
/**
 * Structured feedback from the agent. It only informs: it never changes scope, status or commit eligibility, and is never an instruction for another agent.
 */
export interface Observation {
  type: "environment_problem" | "disagreement" | "risk" | "suggestion";
  claim: string;
  /**
   * "measured" needs evidence.
   */
  basis: "measured" | "inferred";
  evidence?: string;
}
export interface ChangedFile {
  /**
   * a path relative to the workspace, without ".."
   */
  path: string;
  change: "added" | "modified" | "deleted";
}
export interface CheckResult {
  round: number;
  /**
   * null when the check did not end by itself.
   */
  exit_code: number | null;
  duration_ms: number;
}
export interface ReviewResult {
  outcome: ReviewOutcome;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  profile?: string;
  /**
   * @maxItems 100
   */
  findings?: ReviewFinding[];
}
export interface ReviewFinding {
  /**
   * a path relative to the workspace, without ".."
   */
  path?: string;
  line?: number;
  message: string;
}
/**
 * Result of a locate contract.
 */
export interface LocateResult {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * Kind of the contract.
   */
  kind: "locate";
  /**
   * The id of the contract.
   */
  id: string;
  /**
   * The id of the run.
   */
  run_id: string;
  status: RunStatus;
  error?: RunError;
  usage?: Usage;
  observations?: Observations;
  /**
   * @maxItems 1000
   */
  locations: Location[];
}
/**
 * Lines that talk about the topic.
 */
export interface Location {
  /**
   * a path relative to the workspace, without ".."
   */
  path: string;
  line_start: number;
  /**
   * Not before line_start.
   */
  line_end: number;
  /**
   * Text copied from these lines.
   */
  quote: string;
  why: string;
}
