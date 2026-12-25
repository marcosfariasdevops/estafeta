// Generated from schemas/ by scripts/dev/schema-types.ts. Do not edit.

/**
 * The program that runs the model.
 */
export type Harness = "opencode" | "codex" | "claude" | "antigravity" | "deepseek-harness";
/**
 * How the service charges.
 */
export type Billing = "free" | "flat" | "metered";
/**
 * What the plan does after its limit. Only "refuse" runs without the caller's authorization. Left out, it is "unknown".
 */
export type Overflow = "refuse" | "metered" | "unknown";
/**
 * Either a command that runs in the jail, or a URL.
 */
export type McpServer = {
  [k: string]: unknown;
} & {
  /**
   * a command on one line
   */
  command?: string;
  args?: string[];
  /**
   * Variables the command gets from the environment of estafeta.
   *
   * Items: the name of an environment variable in capitals, never its value
   */
  env?: string[];
  /**
   * an https URL without user or query
   */
  url?: string;
};
/**
 * Adds skills to the sessions it matches. A field that is left out matches everything.
 */
export type SkillRule = {
  [k: string]: unknown;
} & {
  /**
   * a glob on one line
   */
  model?: string;
  /**
   * a glob on one line
   */
  backend?: string;
  /**
   * a glob on one line
   */
  harness?: string;
  /**
   * @minItems 1
   */
  kinds?: SessionKind[];
  /**
   * Skills the harness can load.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  available?: string[];
  /**
   * Skills estafeta loads at session start.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  active?: string[];
};
/**
 * What a session does.
 */
export type SessionKind = "locate" | "implement" | "review";
/**
 * A repository matches when one of its paths or remotes does. Every rule that matches applies.
 */
export type PrivacyRule = {
  [k: string]: unknown;
} & {
  /**
   * Globs for directories. A match covers everything below it.
   *
   * @minItems 1
   *
   * Items: an absolute path or glob, or one that starts with "~/", without "..", braces or brackets ("?" stands for any character)
   */
  paths?: string[];
  /**
   * Globs for remotes, such as "github.com/acme/*".
   *
   * @minItems 1
   *
   * Items: a host and a path, such as "github.com/acme/*", without a scheme, user, braces or brackets; a host without a dot needs a wildcard, as in "* /acme/*"
   */
  remotes?: string[];
  /**
   * Only these providers may receive the code.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  allow?: string[];
  /**
   * These providers never receive the code.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  deny?: string[];
};
export type TokenizerName = "o200k_base" | "deepseek" | "characters";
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
/**
 * How the review ended. "skipped": the contract asked for none. "not_run": the run ended before it.
 */
export type ReviewOutcome1 = "approve" | "changes" | "unclear" | "skipped" | "not_run";
/**
 * One line of a trace: the header first, then each span when it ends, so the run comes last (ADR 0004).
 */
export type TraceRecord = TraceHeader | TraceSpan | TraceEvent;
export type SpanName =
  | "run"
  | "jail_start"
  | "adapter_start"
  | "session_open"
  | "round"
  | "turn"
  | "model_call"
  | "tool_call"
  | "permission_request";
export type SpanStatus = "ok" | "error" | "cancelled";
/**
 * The ACP kind of a tool. Never its title, which can hold paths, commands or model text.
 */
export type ToolKind =
  "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

export interface Schemas {
  "cli-doctor.schema.json": DoctorReport;
  "cli-history.schema.json": History;
  "cli-profiles.schema.json": ProfileList;
  "cli-validate.schema.json": ValidationReport;
  "config.schema.json": Config;
  "contract-implement.schema.json": ImplementContract;
  "contract-locate.schema.json": LocateContract;
  "estimators.schema.json": EstimatorMap;
  "prices.schema.json": Prices;
  "result-implement.schema.json": ImplementResult;
  "result-locate.schema.json": LocateResult;
  "run-summary.schema.json": RunSummary;
  "trace.schema.json": TraceRecord;
}
/**
 * Output of estafeta doctor --json.
 */
export interface DoctorReport {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * The profile or tier that was asked for.
   */
  profile: string;
  /**
   * Whether no check failed.
   */
  ok: boolean;
  checks: DoctorCheck[];
}
export interface DoctorCheck {
  /**
   * The profile it is about: the one that was asked for or a fallback. Absent when it is about the computer.
   */
  profile?: string;
  /**
   * What was checked, such as a program or a variable.
   */
  name: string;
  /**
   * A warning does not keep the profile from running.
   */
  status: "ok" | "warning" | "failed";
  message: string;
  /**
   * What to do about it. Always there when the check failed.
   */
  fix?: string;
}
/**
 * Output of estafeta history --json: the runs of the ledger, added up per profile.
 */
export interface History {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * The file with the records.
   */
  ledger: string;
  /**
   * Only runs that started at this time or later.
   */
  since?: string;
  /**
   * Sorted by name. A run counts for the profile in its record, and once: its last record that is not interrupted is the one.
   */
  profiles: ProfileHistory[];
  /**
   * Lines of the ledger that this estafeta cannot use.
   */
  skipped: SkippedRecord[];
}
export interface ProfileHistory {
  profile: string;
  runs: number;
  /**
   * How many runs ended with each status.
   */
  statuses: {
    [k: string]: number;
  };
  last_started_at: string;
  tokens: TokenTotals;
  seconds: SecondTotals;
  cost: CostHistory;
}
export interface TokenTotals {
  input: TokenTotal;
  output: TokenTotal;
  cache_read: TokenTotal;
  cache_write: TokenTotal;
  reasoning: TokenTotal;
}
/**
 * The tokens of the runs per source. A run whose turns had several sources is in mixed.
 */
export interface TokenTotal {
  reported?: Sum;
  backend?: Sum;
  estimated?: Sum;
  mixed?: Sum;
  /**
   * Runs that are not in the total, because nobody knows their number.
   */
  unknown_runs: number;
}
export interface Sum {
  value: number;
  /**
   * The real number can be higher.
   */
  lower_bound?: true;
}
export interface SecondTotals {
  wall: SecondTotal;
  session: SecondTotal;
  model: SecondTotal;
  tool: SecondTotal;
}
export interface SecondTotal {
  value: number;
  /**
   * Runs that are not in the total, because nobody knows their number.
   */
  unknown_runs: number;
}
export interface CostHistory {
  metered: MoneyTotal;
  metered_equivalent: MoneyTotal;
}
export interface MoneyTotal {
  /**
   * Per currency. A run that cost nothing adds none.
   */
  amounts: {
    [k: string]: Sum;
  };
  /**
   * Runs that are not in the total, because nobody knows their number.
   */
  unknown_runs: number;
}
export interface SkippedRecord {
  line: number;
  message: string;
}
/**
 * Output of estafeta profiles --json.
 */
export interface ProfileList {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * The configuration file.
   */
  config: string;
  profiles: ProfileEntry[];
}
export interface ProfileEntry {
  name: string;
  /**
   * Other names a contract can use.
   */
  tiers: string[];
  harness: Harness;
  model: string;
  effort?: string;
  backend: string;
  /**
   * Who receives the code.
   */
  provider: string;
  billing: Billing;
  overflow?: Overflow;
  /**
   * Whether a run needs the caller to allow spending money.
   */
  needs_authorization: boolean;
  /**
   * Per kind of session.
   */
  skills: {
    locate: SessionSkills;
    implement: SessionSkills;
    review: SessionSkills;
  };
  mcp: string[];
  sandbox: string;
  /**
   * What is tried next, in order.
   */
  fallbacks: string[];
  /**
   * The privacy rule that keeps this profile away from the current directory. Absent when it may run.
   */
  forbidden_here?: string;
}
export interface SessionSkills {
  available: string[];
  active: string[];
}
/**
 * Output of estafeta validate --json.
 */
export interface ValidationReport {
  /**
   * Version of the format.
   */
  version: 1;
  valid: boolean;
  /**
   * The configuration first, then the contracts.
   */
  files: FileReport[];
}
export interface FileReport {
  file: string;
  /**
   * Whether the file has no problem. When the configuration is not valid, a contract is checked only by itself, and a warning says so.
   */
  valid: boolean;
  problems: FileProblem[];
  /**
   * What is probably a mistake. It does not make the file invalid.
   */
  warnings: FileProblem[];
}
export interface FileProblem {
  /**
   * Empty when the problem is about the whole file.
   */
  key: string;
  message: string;
}
/**
 * The user's configuration, read from $XDG_CONFIG_HOME/estafeta/profiles.toml.
 */
export interface Config {
  /**
   * Version of the format.
   */
  version: 1;
  /**
   * Named choices of who does the work.
   */
  profiles?: {
    [k: string]: Profile;
  };
  /**
   * Other names for profiles, which a contract can use instead.
   */
  tiers?: {
    /**
     * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
     */
    [k: string]: string;
  };
  /**
   * Services that serve models. The name of a harness stands for that harness's own login.
   */
  backends?: {
    opencode?: Login;
    codex?: Login;
    claude?: Login;
    antigravity?: Login;
    [k: string]: Backend | Login | undefined;
  };
  /**
   * MCP servers a profile can use.
   */
  mcp?: {
    [k: string]: McpServer;
  };
  /**
   * Sandbox policies. "default" applies to a profile that names none.
   */
  sandbox?: {
    [k: string]: SandboxPolicy;
  };
  /**
   * Rules that add skills. Every rule that matches applies.
   */
  skill_rules?: SkillRule[];
  /**
   * Which providers may receive the code of which repositories. "default" applies unless another rule covers the whole workspace.
   */
  privacy?: {
    [k: string]: PrivacyRule;
  };
}
/**
 * Who does the work.
 */
export interface Profile {
  harness: Harness;
  /**
   * a model id on one line
   */
  model: string;
  /**
   * a reasoning effort in lower case, as the harness names it
   */
  effort?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  backend?: string;
  skills?: SkillLists;
  /**
   * Names of MCP servers.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  mcp?: string[];
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  sandbox?: string;
  /**
   * Profiles to try next, in order.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  fallbacks?: string[];
  /**
   * a name and an e-mail address, such as "Model <noreply@example.com>"
   */
  co_author?: string;
}
export interface SkillLists {
  /**
   * Skills the harness can load.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  available?: string[];
  /**
   * Skills estafeta loads at session start.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  active?: string[];
  /**
   * Skills this profile never gets, whatever a rule says.
   *
   * Items: letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  exclude?: string[];
}
/**
 * Settings for a harness's own login.
 */
export interface Login {
  overflow?: Overflow;
  /**
   * a plan name on one line
   */
  plan?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  pricing?: string;
}
/**
 * A service that serves models (ADR 0003).
 */
export interface Backend {
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  provider: string;
  /**
   * an https URL without user, query or trailing slash
   */
  base_url: string;
  protocols: Protocols;
  /**
   * the name of an environment variable in capitals, never its value
   */
  key_env?: string;
  billing: Billing;
  overflow?: Overflow;
  /**
   * a plan name on one line
   */
  plan?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  pricing?: string;
  /**
   * Extra headers. "{run_id}" stands for the id of the run. Never a secret.
   */
  headers?: {
    /**
     * a header value on one line
     */
    [k: string]: string;
  };
}
/**
 * The APIs the service speaks, each with its path below base_url.
 */
export interface Protocols {
  /**
   * a path that starts with "/", or an empty text for the root
   */
  "openai-responses"?: string;
  /**
   * a path that starts with "/", or an empty text for the root
   */
  "openai-chat"?: string;
  /**
   * a path that starts with "/", or an empty text for the root
   */
  "anthropic-messages"?: string;
}
/**
 * Limits of a run, and the hosts and host tools it may reach besides the model (ADR 0002).
 */
export interface SandboxPolicy {
  memory_mb?: number;
  /**
   * Processes and threads at the same time.
   */
  tasks?: number;
  /**
   * 100 is one full CPU.
   */
  cpu_percent?: number;
  file_size_mb?: number;
  open_files?: number;
  /**
   * CPU time of each process.
   */
  cpu_seconds?: number;
  /**
   * Extra hosts, such as a package registry.
   *
   * Items: an exact host name in lower case, without scheme, port or wildcard
   */
  allow_hosts?: string[];
  /**
   * Host directories with programs that the run needs, such as the toolchain of the check. The jail gets them read-only, and in PATH where they hold programs.
   *
   * @maxItems 100
   *
   * Items: an absolute path, or one that starts with "~/", without "..", ":" or wildcards
   */
  tools?: string[];
  /**
   * Run with limits per process only when there is no user systemd.
   */
  allow_without_cgroup?: boolean;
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
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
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
   * @maxItems 1000
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  read?: string[];
  /**
   * Paths hidden from the agent, also inside read and write paths.
   *
   * @maxItems 1000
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
   * @maxItems 1000
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  write: string[];
  /**
   * Git-ignored paths the check may write, such as target/ or dist/. Never committed.
   *
   * @maxItems 1000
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
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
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
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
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
   * @maxItems 1000
   *
   * Items: a path relative to the workspace, without "..", "*", "." or empty segments, and not inside .git
   */
  read?: string[];
  /**
   * Paths hidden from the agent, also inside read and write paths.
   *
   * @maxItems 1000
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
   * @maxItems 1000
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
 * Which tokenizer estimates the tokens of a model, pricing/estimators.toml.
 */
export interface EstimatorMap {
  /**
   * @minItems 1
   */
  estimators: EstimatorEntry[];
}
export interface EstimatorEntry {
  /**
   * How the model ids start. An empty text matches every model.
   *
   * @minItems 1
   */
  prefixes: string[];
  tokenizer: TokenizerName;
  /**
   * Tokens of the model per token of the tokenizer.
   */
  factor?: number;
}
/**
 * The price table, pricing/prices.toml. Prices are per million tokens.
 */
export interface Prices {
  /**
   * twelve hexadecimal digits, made from the prices
   */
  version: string;
  /**
   * The names that `pricing` of a backend can have.
   */
  backends: {
    [k: string]: PriceList;
  };
}
export interface PriceList {
  source: string;
  /**
   * a date, as in 2026-12-31
   */
  checked_at: string;
  /**
   * a currency code in capitals, such as USD
   */
  currency: string;
  /**
   * Price of each flat plan per month.
   */
  plans?: {
    [k: string]: number;
  };
  windows?: QuotaWindows;
  models: {
    [k: string]: ModelPrice;
  };
}
/**
 * The part of the monthly limit that each quota window allows.
 */
export interface QuotaWindows {
  five_hours: number;
  week: number;
  month: number;
}
export interface ModelPrice {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  /**
   * Prices of a request whose input is larger than `context` tokens, smallest first.
   *
   * @minItems 1
   */
  above?: PriceAbove[];
  peak?: PeakPrice;
  /**
   * Use that each plan includes per month, at these prices.
   */
  monthly_limit?: {
    [k: string]: number;
  };
}
export interface PriceAbove {
  context: number;
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}
/**
 * Hours in UTC when every price is multiplied.
 */
export interface PeakPrice {
  /**
   * @minItems 1
   */
  days: ("sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat")[];
  /**
   * @minItems 1
   */
  hours: {
    /**
     * a time in UTC, as in 09:30
     */
    from: string;
    /**
     * a time in UTC, as in 09:30
     */
    to: string;
  }[];
  factor: number;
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
   * a path relative to the workspace, without ".." or control characters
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
   * a path relative to the workspace, without ".." or control characters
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
   * a path relative to the workspace, without ".." or control characters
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
/**
 * Totals of one run, built from its trace (ADR 0004). An interrupted run has null where only the end of the run could tell; other counts hold what was seen.
 */
export interface RunSummary {
  /**
   * Version of the format.
   */
  schema_version: 1;
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  run_id: string;
  /**
   * File name in the directory of the traces. The summary survives the file.
   */
  trace: string;
  started_at: string;
  status: RunStatus;
  error_code?: string;
  review_outcome?: ReviewOutcome1;
  /**
   * How many the agent sent.
   */
  observations: number | null;
  context: RunContext;
  usage?: Usage1;
  seconds: RunSeconds;
  /**
   * Output tokens per second of model time. Null when unknown.
   */
  output_tokens_per_second: number | null;
  output_rate_is_lower_bound?: true;
  /**
   * Totals per ACP tool kind.
   */
  tools: {
    [k: string]: ToolTotals;
  };
  permission_denials: number;
  reliability: Reliability;
  /**
   * Rounds that ended.
   */
  rounds: number;
  cost?: CostTotals;
}
/**
 * What is needed to group runs (ADR 0004). The header holds what is known at the start; a span repeats what differs.
 */
export interface RunContext {
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.contract.id": string;
  "estafeta.contract.kind": "locate" | "implement";
  /**
   * a short text on one line
   */
  "estafeta.contract.category"?: string;
  /**
   * a language name such as "typescript" or "c++", in lower case
   */
  "estafeta.contract.language"?: string;
  /**
   * a short text on one line
   */
  "estafeta.variant"?: string;
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.trial.id"?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.profile": string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.agent.name": string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.backend": string;
  "estafeta.billing": "free" | "flat" | "metered";
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.provider.name"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.model": string;
  /**
   * a model id without spaces, at most 128 characters
   */
  "gen_ai.response.model"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.reasoning.level"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.estafeta": string;
  /**
   * a short text on one line
   */
  "estafeta.version.acpx"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.adapter"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.harness"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.ai_jail"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.prices"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.tokenizer"?: string;
  /**
   * @maxItems 200
   */
  "estafeta.skills"?: SkillUse[];
}
export interface SkillUse {
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  name: string;
  sha256: string;
  mode: "available" | "active";
  delivery: "native" | "inline";
}
/**
 * Tokens of the whole run.
 */
export interface Usage1 {
  input: TokenCount;
  output: TokenCount;
  cache_read?: TokenCount;
  cache_write?: TokenCount;
  reasoning?: TokenCount;
}
export interface RunSeconds {
  /**
   * The whole run. Null when unknown.
   */
  wall: number | null;
  /**
   * From opening each session to the end of its last turn. Null when unknown.
   */
  session: number | null;
  /**
   * Starting the jails. Null when unknown.
   */
  jail_start: number | null;
  /**
   * Starting the adapters. Null when unknown.
   */
  adapter_start: number | null;
  /**
   * Opening the sessions. Null when unknown.
   */
  session_open: number | null;
  /**
   * From each accepted prompt to its first output. Null when unknown.
   */
  to_first_token: number | null;
  /**
   * Model calls, when the adapter shows them. Null when unknown.
   */
  model: number | null;
  /**
   * Tool calls; overlapping ones count once. Null when unknown.
   */
  tool: number | null;
  /**
   * Waiting for permission answers; overlapping ones count once. Null when unknown.
   */
  permission_wait: number | null;
}
export interface ToolTotals {
  calls: number;
  failures: number;
  denials: number;
  seconds: number;
}
export interface Reliability {
  retries: number | null;
  rate_limits: number;
  fallbacks: number | null;
  fallbacks_refused: number | null;
  timeouts: number | null;
  /**
   * One per jail.
   */
  exit_codes: number[];
}
/**
 * Absent when no turn ran. null is unknown.
 */
export interface CostTotals {
  /**
   * a currency code in capitals, such as USD
   */
  currency?: string;
  metered: Amount | null;
  metered_equivalent: Amount | null;
  /**
   * What the agent says.
   */
  reported: {
    value: number;
    /**
     * a currency code in capitals, such as USD
     */
    currency: string;
  } | null;
  /**
   * Part of the limits of a flat plan, per window.
   */
  quota_fraction: QuotaWindows1 | null;
  quota_fraction_is_lower_bound?: true;
}
export interface Amount {
  value: number;
  lower_bound?: true;
}
export interface QuotaWindows1 {
  five_hours: number;
  week: number;
  month: number;
}
export interface TraceHeader {
  type: "header";
  /**
   * Version of the format.
   */
  schema_version: 1;
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  trace_id: string;
  /**
   * Wall clock, UTC.
   */
  started_at: string;
  context: RunContext1;
  /**
   * Only when the run opts in.
   */
  brief?: string;
}
/**
 * What is needed to group runs (ADR 0004). The header holds what is known at the start; a span repeats what differs.
 */
export interface RunContext1 {
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.contract.id": string;
  "estafeta.contract.kind": "locate" | "implement";
  /**
   * a short text on one line
   */
  "estafeta.contract.category"?: string;
  /**
   * a language name such as "typescript" or "c++", in lower case
   */
  "estafeta.contract.language"?: string;
  /**
   * a short text on one line
   */
  "estafeta.variant"?: string;
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.trial.id"?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.profile": string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.agent.name": string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.backend": string;
  "estafeta.billing": "free" | "flat" | "metered";
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.provider.name"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.model": string;
  /**
   * a model id without spaces, at most 128 characters
   */
  "gen_ai.response.model"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.reasoning.level"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.estafeta": string;
  /**
   * a short text on one line
   */
  "estafeta.version.acpx"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.adapter"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.harness"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.ai_jail"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.prices"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.tokenizer"?: string;
  /**
   * @maxItems 200
   */
  "estafeta.skills"?: SkillUse[];
}
export interface TraceSpan {
  type: "span";
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  trace_id: string;
  id: string;
  /**
   * Every span but the run has one.
   */
  parent_id?: string;
  name: SpanName;
  /**
   * Monotonic nanoseconds since the start of the run.
   */
  start_ns: number;
  /**
   * Monotonic nanoseconds since the start of the run.
   */
  end_ns: number;
  status: SpanStatus;
  /**
   * a stable code in snake_case, never a message
   */
  error_code?: string;
  context?: RunContext2;
  attributes: SpanAttributes;
}
/**
 * What is needed to group runs (ADR 0004). The header holds what is known at the start; a span repeats what differs.
 */
export interface RunContext2 {
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.contract.id"?: string;
  "estafeta.contract.kind"?: "locate" | "implement";
  /**
   * a short text on one line
   */
  "estafeta.contract.category"?: string;
  /**
   * a language name such as "typescript" or "c++", in lower case
   */
  "estafeta.contract.language"?: string;
  /**
   * a short text on one line
   */
  "estafeta.variant"?: string;
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  "estafeta.trial.id"?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.profile"?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.agent.name"?: string;
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "estafeta.backend"?: string;
  "estafeta.billing"?: "free" | "flat" | "metered";
  /**
   * letters, digits, dots, hyphens and underscores, at most 64, starting with a letter or a digit
   */
  "gen_ai.provider.name"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.model"?: string;
  /**
   * a model id without spaces, at most 128 characters
   */
  "gen_ai.response.model"?: string;
  /**
   * a short text on one line
   */
  "gen_ai.request.reasoning.level"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.estafeta"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.acpx"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.adapter"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.harness"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.ai_jail"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.prices"?: string;
  /**
   * a short text on one line
   */
  "estafeta.version.tokenizer"?: string;
  /**
   * @maxItems 200
   */
  "estafeta.skills"?: SkillUse[];
}
export interface SpanAttributes {
  "gen_ai.usage.input_tokens"?: number;
  "estafeta.usage.input_tokens.source"?: "reported" | "backend" | "estimated" | "unknown";
  "estafeta.usage.input_tokens.lower_bound"?: true;
  "gen_ai.usage.output_tokens"?: number;
  "estafeta.usage.output_tokens.source"?: "reported" | "backend" | "estimated" | "unknown";
  "estafeta.usage.output_tokens.lower_bound"?: true;
  "gen_ai.usage.cache_read.input_tokens"?: number;
  "estafeta.usage.cache_read.input_tokens.source"?: "reported" | "backend" | "estimated" | "unknown";
  "estafeta.usage.cache_read.input_tokens.lower_bound"?: true;
  "gen_ai.usage.cache_write.input_tokens"?: number;
  "estafeta.usage.cache_write.input_tokens.source"?: "reported" | "backend" | "estimated" | "unknown";
  "estafeta.usage.cache_write.input_tokens.lower_bound"?: true;
  "gen_ai.usage.reasoning.output_tokens"?: number;
  "estafeta.usage.reasoning.output_tokens.source"?: "reported" | "backend" | "estimated" | "unknown";
  "estafeta.usage.reasoning.output_tokens.lower_bound"?: true;
  /**
   * a short text on one line
   */
  "estafeta.usage.estimator"?: string;
  /**
   * On a model call: its counts add up several requests to one model, and nobody knows when each ran.
   */
  "estafeta.usage.several_requests"?: true;
  /**
   * On a turn: the id of the session_open span of its session.
   */
  "estafeta.session"?: string;
  "estafeta.time.session"?: number;
  /**
   * On a turn: the seconds from the end of its work until it was closed, such as an estimate. They are not in the session.
   */
  "estafeta.time.after_stop"?: number;
  "estafeta.time.to_first_token"?: number;
  "estafeta.time.model"?: number;
  "estafeta.time.tool"?: number;
  "estafeta.time.permission_wait"?: number;
  "estafeta.output_tokens_per_second"?: number;
  "estafeta.output_tokens_per_second.lower_bound"?: true;
  "estafeta.tool.kind"?: ToolKind;
  "estafeta.permission.outcome"?: "approved" | "denied" | "cancelled";
  "estafeta.rate_limits"?: number;
  "estafeta.retries"?: number;
  "estafeta.fallbacks"?: number;
  "estafeta.fallbacks_refused"?: number;
  "estafeta.timeouts"?: number;
  "estafeta.run.status"?: RunStatus;
  "estafeta.run.review_outcome"?: ReviewOutcome;
  "estafeta.run.observations"?: number;
  /**
   * a currency code in capitals, such as USD
   */
  "estafeta.cost.currency"?: string;
  "estafeta.cost.metered"?: number;
  "estafeta.cost.metered.lower_bound"?: true;
  "estafeta.cost.metered_equivalent"?: number;
  "estafeta.cost.metered_equivalent.lower_bound"?: true;
  /**
   * On a turn of a flat plan that may charge after its limit. The metered cost is then 0 only if the plan stayed below it.
   */
  "estafeta.cost.may_overflow"?: true;
  /**
   * On the run: every plan was below its limit before and after it, and no quota window was reset in between.
   */
  "estafeta.cost.plan_stayed_below_limit"?: true;
  /**
   * What the agent says. Never used as the cost.
   */
  "estafeta.cost.reported"?: number;
  /**
   * a currency code in capitals, such as USD
   */
  "estafeta.cost.reported.currency"?: string;
  "estafeta.cost.quota_fraction"?: QuotaWindows1;
  "estafeta.cost.quota_fraction.lower_bound"?: true;
  /**
   * On a turn or a model call: the wall clock, which decides the price. It can differ from start_ns, whose clock stops while the machine sleeps.
   */
  "estafeta.time.started_at"?: string;
  "estafeta.time.ended_at"?: string;
}
export interface TraceEvent {
  type: "event";
  /**
   * lower-case letters, digits and hyphens, at most 64, starting with a letter or a digit
   */
  trace_id: string;
  name: "jail_exit";
  /**
   * The jail_start span.
   */
  span_id: string;
  /**
   * Monotonic nanoseconds since the start of the run.
   */
  time_ns: number;
  attributes: {
    "estafeta.exit_code": number;
  };
}
