/**
 * unfirehose/1.0 — Schema types for machine learning agent session logging.
 *
 * Aligned with Vercel AI SDK part types where possible.
 * Provider-neutral naming: "reasoning" not "thinking", "tool-call" not "tool_use".
 */

export declare const SCHEMA_VERSION = "unfirehose/1.0";

// === Content Blocks ===

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ReasoningBlock {
  type: "reasoning";
  text: string;
}

export interface ToolCallBlock {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  wasRepaired?: boolean;
  repairKind?: string | null;
}

export type ToolResultStatus = "ok" | "error" | "timeout" | "blocked";
export type SessionOutcome = "completed" | "aborted" | "loop_killed" | "timeout" | "failed" | "error";

export interface ToolResultBlock {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: unknown;
  isError?: boolean;
  exitCode?: number | null;
  status?: ToolResultStatus;
}

export interface ImageBlock {
  type: "image";
  mediaType: string;
  data: string;
}

export interface FileBlock {
  type: "file";
  mediaType: string;
  data: string;
}

export type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ToolCallBlock
  | ToolResultBlock
  | ImageBlock
  | FileBlock;

// === Token Usage ===

export interface InputTokenDetails {
  noCacheTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface OutputTokenDetails {
  textTokens?: number;
  reasoningTokens?: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  inputTokenDetails?: InputTokenDetails;
  outputTokenDetails?: OutputTokenDetails;
  /**
   * What the provider or gateway ACTUALLY charged for this call, in USD, when
   * it states a figure. Token count times list price is a model of the bill;
   * this is the bill. The two diverge whenever a discount cannot be read off
   * the token counts — a cached prefix billed at a tenth, a batch tier, a
   * negotiated rate — and on 2026-09-02 they diverged by 1.87x on Gemini
   * through OpenRouter, whose response reported zero cached tokens while its
   * billing recorded 10.9M of them.
   *
   * Omit when nothing was quoted. Unpriced is not free, and a consumer must
   * fall back to its own estimate rather than read an absent figure as $0.
   */
  costUSD?: number;
}

// === Message ===

export interface Message {
  $schema?: "unfirehose/1.0";
  type: "message";
  id?: string;
  sessionId?: string;
  parentId?: string | null;
  role: "user" | "assistant" | "system" | "tool";
  timestamp?: string;
  content: ContentBlock[];
  model?: string;
  stopReason?: "end_turn" | "tool_calls" | "length" | "content_filter" | "error";
  provider?: "anthropic" | "google" | "openai" | "local" | "proxy";
  usage?: Usage;
  subtype?: string;
  outcome?: SessionOutcome;
  durationMs?: number;
  sidechain?: boolean;
  cwd?: string;
  gitBranch?: string;
  harness?: string;
  harnessVersion?: string;
}

// === Session ===

export interface Session {
  $schema?: "unfirehose/1.0";
  type: "session";
  id: string;
  projectId?: string;
  status?: "active" | "closed";
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string | null;
  firstPrompt?: string;
  summary?: string;
  gitBranch?: string;
  gitOrigin?: string;
  outcome?: SessionOutcome;
  cwd?: string;
  sidechain?: boolean;
  harness?: string;
  harnessVersion?: string;
  messageCount?: number;
  totalUsage?: Usage;
}

// === Todo ===

export interface Todo {
  $schema?: "unfirehose/1.0";
  type: "todo";
  uuid?: string;
  projectId?: string;
  sessionId?: string;
  status: "pending" | "in_progress" | "completed" | "obsolete";
  content: string;
  activeForm?: string | null;
  source?: "claude-code" | "gemini" | "uncloseai" | "hermes" | "fetch" | "manual";
  sourceSessionId?: string;
  blockedBy?: string[];
  estimatedMinutes?: number;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
}

// === Todo Event ===

export interface TodoEvent {
  $schema?: "unfirehose/1.0";
  type: "todo_event";
  todoUuid?: string;
  oldStatus?: string;
  newStatus: string;
  messageId?: string;
  eventAt?: string;
}

// === Metric ===

/** Legacy usage rollup — still supported, maps to a gauge DataPoint internally */
export interface Metric {
  $schema?: "unfirehose/1.0";
  type: "metric";
  window: string;
  projectId?: string;
  usage: Usage;
  messageCount?: number;
  costUsd?: number;
}

// === DataPoint (general-purpose metric, Datadog-compatible) ===

/**
 * Metric types aligned with Datadog/StatsD/OpenTelemetry:
 *
 * - count:        Monotonic counter, tracks occurrences. Submitted as deltas.
 *                 e.g. tokens consumed, messages sent, tool calls made.
 *
 * - gauge:        Point-in-time value, can go up or down.
 *                 e.g. active sessions, memory usage, queue depth.
 *
 * - rate:         Per-second rate, computed from count / interval.
 *                 e.g. tokens/sec, cost/min.
 *
 * - histogram:    Statistical distribution of values in an interval.
 *                 Produces avg, max, median, p95, p99 server-side.
 *                 e.g. response latency, tokens per message.
 *
 * - distribution: Like histogram but computed globally across all hosts.
 *                 e.g. cost per session across all nodes.
 *
 * - set:          Count of unique values in an interval.
 *                 e.g. unique models used, unique projects active.
 */
export type MetricType = "count" | "gauge" | "rate" | "histogram" | "distribution" | "set";

export interface DataPoint {
  $schema?: "unfirehose/1.0";
  type: "datapoint";
  /** Metric name, dot-separated namespace. e.g. "unfirehose.tokens.input", "agent.cost.usd" */
  metric: string;
  /** Metric type determines aggregation behavior */
  metricType: MetricType;
  /** The value(s). Single number for count/gauge/rate, array for histogram/distribution batches */
  value: number | number[];
  /** ISO 8601 timestamp */
  timestamp: string;
  /** Key-value tags for filtering/grouping. e.g. { project: "myapp", model: "opus-4-6", host: "cammy" } */
  tags?: Record<string, string>;
  /** Interval in seconds for rate metrics */
  interval?: number;
  /** Unit for display. e.g. "token", "dollar", "millisecond", "byte" */
  unit?: string;
}

// === Project ===

export interface GitRemote {
  name: string;
  url: string;
  type?: "fetch" | "push";
}

export interface GitCommit {
  hash: string;
  subject: string;
  author?: string;
  date?: string;
}

export interface Project {
  $schema?: "unfirehose/1.0";
  type: "project";
  id: string;
  displayName?: string;
  path?: string;
  visibility?: "public" | "private";
  firstSeen?: string;
  git?: {
    branch?: string | null;
    remotes?: GitRemote[];
    recentCommits?: GitCommit[];
  };
}

// === Tool Definition ===

export interface ToolDefinition {
  $schema?: "unfirehose/1.0";
  type: "tool_definition";
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

// === Alert Threshold ===

export interface AlertThreshold {
  $schema?: "unfirehose/1.0";
  type: "alert_threshold";
  windowMinutes: number;
  metric: "output_tokens" | "input_tokens" | "total_tokens" | "cost_usd";
  thresholdValue: number;
  enabled: boolean;
}

// === Training Run Events ===

export interface TrainingRunStart {
  $schema?: "unfirehose/1.0";
  type: "run.start";
  run_id: string;
  model: string;
  config?: Record<string, unknown>;
  ts: string;
}

export interface TrainingRunLoss {
  $schema?: "unfirehose/1.0";
  type: "run.loss";
  run_id: string;
  step: number;
  loss: number;
  lr?: number;
  ts: string;
}

export interface TrainingRunSample {
  $schema?: "unfirehose/1.0";
  type: "run.sample";
  run_id: string;
  step: number;
  text: string;
  loss?: number;
  ts: string;
}

export interface TrainingRunCheckpoint {
  $schema?: "unfirehose/1.0";
  type: "run.checkpoint";
  run_id: string;
  step: number;
  path: string;
  size_bytes?: number;
  ts: string;
}

export interface TrainingRunEval {
  $schema?: "unfirehose/1.0";
  type: "run.eval";
  run_id: string;
  step: number;
  eval: string;
  score: number;
  ts: string;
}

export interface TrainingRunEnd {
  $schema?: "unfirehose/1.0";
  type: "run.end";
  run_id: string;
  final_loss?: number;
  wall_ms?: number;
  ts: string;
}

export type TrainingRunEvent =
  | TrainingRunStart
  | TrainingRunLoss
  | TrainingRunSample
  | TrainingRunCheckpoint
  | TrainingRunEval
  | TrainingRunEnd;

// === Throttle ===

/**
 * How a provider refused, because each condition calls for a different
 * response.
 *
 * The first four are throttles proper. The rest were added in 1.0.1: a
 * harness that records only throttles loses every other way a call is
 * refused, and loses it silently. uncloseai-cli mapped two of its eleven
 * observed outcomes and dropped the other nine before they were written —
 * 1,238 failures on disk over five days, 112 of them reachable downstream.
 *
 * A refusal caused by OUR request — a malformed body, a bad key, an
 * oversized prompt — is deliberately absent. The remedy there is the
 * payload, and recording it as a refusal reports provider trouble that
 * never happened.
 */
export type ThrottleKind =
  /** Too many requests per unit time — slow down or spread load. */
  | "rate_limit"
  /** Too many calls in flight — queue them; retrying harder makes it worse. */
  | "concurrency"
  /** Plan or credit exhausted — waiting does not help until it resets. */
  | "quota"
  /** Provider ran out of capacity — not caused by our usage. */
  | "overloaded"
  /** 404/410 — this host no longer serves that model. Route elsewhere;
   *  retrying cannot bring it back. A deregistered model is
   *  indistinguishable from a working one until the first 404. */
  | "model_gone"
  /** 5xx from the provider. */
  | "server_error"
  /** No answer within the deadline. */
  | "timeout"
  /** A safety filter refused the call. */
  | "content_policy";

/**
 * A provider refused a call.
 *
 * Its own record type rather than a field on a message, because a throttled
 * call usually produces no message: the request failed before any content
 * existed to attach it to.
 *
 * A harness that routes across providers MUST set `upstream`. Omitting it
 * records that we were throttled but not by whom, and that cannot be
 * recovered downstream — the endpoint is not in the message, and inferring
 * from the session's model is wrong whenever the failing call used a
 * different one.
 */
export interface Throttle {
  $schema?: "unfirehose/1.0";
  type: "throttle";
  id?: string;
  sessionId?: string;
  timestamp: string;

  kind: ThrottleKind;

  /** The provider that actually refused. The most valuable field here. */
  upstream?: string;
  /** Full URL of the API that refused. */
  endpoint?: string;
  /** Model of the FAILING call, not the session default. */
  model?: string;
  /** Which call was refused — chat, vision, embed, rerank. */
  operation?: string;

  httpStatus?: number;
  /** What the provider asked us to wait, so backoff follows the request. */
  retryAfterSeconds?: number;
  /** Attempts before giving up. One event per failed call, not per attempt. */
  attempts?: number;
  /** True when a later attempt or failover succeeded. */
  recovered?: boolean;
  /** Upstream we fell back to, when the harness rerouted. */
  failoverTo?: string;

  message?: string;

  harness?: string;
  harnessVersion?: string;
  cwd?: string;
  projectId?: string;
}

// === Union of all top-level objects ===

export type UnfirehoseObject =
  | Message
  | Session
  | Todo
  | TodoEvent
  | Metric
  | DataPoint
  | Project
  | ToolDefinition
  | AlertThreshold
  | TrainingRunEvent
  | Throttle;

// === Standard Tool Registry ===

export type CanonicalToolName =
  | "Bash"
  | "Read"
  | "Write"
  | "Edit"
  | "Glob"
  | "Grep"
  | "WebFetch"
  | "WebSearch"
  | "Agent"
  | "AskUser";
