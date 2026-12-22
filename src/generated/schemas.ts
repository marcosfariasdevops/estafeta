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
  "cli-profiles.schema.json": ProfileList;
  "cli-validate.schema.json": ValidationReport;
  "config.schema.json": Config;
  "contract-implement.schema.json": ImplementContract;
  "contract-locate.schema.json": LocateContract;
  "result-implement.schema.json": ImplementResult;
  "result-locate.schema.json": LocateResult;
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
 * Limits of a run and hosts it may reach besides the model (ADR 0002).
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
