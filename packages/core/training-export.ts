/**
 * Training-set export: our sessions as supervised fine-tuning (SFT) data or
 * Hugging Face `agent-traces` / CommonTraces CC0 JSONL.
 *
 * Shape. unfirehose/1.0 defines how a harness LOGS (message, session, …) and
 * how a training run REPORTS (`run.*` events, `datapoint`), but no line for a
 * training example; `run.sample` is text a run generated, not an input. So
 * each exported line is our de-facto chat SFT shape (default) or an
 * `agent-traces/v1` CC0 record (`format: 'agent-traces'`), with tool calls in
 * OpenAI's function-calling form:
 *
 *   {"messages":[
 *     {"role":"user","content":"Add pagination to /orders"},
 *     {"role":"assistant","content":"Reading the route first.",
 *      "tool_calls":[{"id":"toolu_1","type":"function",
 *                     "function":{"name":"Read","arguments":"{\"file_path\":\"…\"}"}}]},
 *     {"role":"tool","tool_call_id":"toolu_1","content":"export function …"},
 *     {"role":"assistant","content":"Done. Tests pass."}]}
 *
 * Every string goes through redactForExport (secrets, home-path usernames,
 * then sanitizePII), replaced by a token rather than dropped, with a count
 * per type in our stats.
 *
 * Streaming: sessions are read in keyset pages and each session's rows in a
 * single pass, so memory holds one session at a time, never our database.
 */
import type Database from 'better-sqlite3';
import {
  auditSuspiciousStrings,
  redactForExport,
  type RedactionPreview,
  type SuspiciousFinding,
} from './pii';
import { blockTextSql, blockToolInputSql } from './db/block-cold';
import { isToolCall, isToolResult, isReasoning } from './block-types';
import type { AgentTraceExample } from './agent-traces-bundle';

export type { RedactionPreview, SuspiciousFinding };

export {
  buildTraceIndexEntry,
  buildCc0DatasetCard,
  type AgentTraceExample,
  type AgentTraceMetadata,
  type TraceIndexEntry,
  type DatasetCardOptions,
} from './agent-traces-bundle';

export type ToolErrorPolicy = 'keep' | 'turn' | 'session';
export type TrainingExportFormat = 'sft' | 'agent-traces';

export interface TrainingExportFilters {
  /** Output line format: `'sft'` (default) or `'agent-traces'` (CC0 v1). */
  format?: TrainingExportFormat;
  /** `projects.name` (encoded dir) or an alias of it. */
  project?: string;
  /** Sessions with at least one assistant message on this model. */
  model?: string;
  /** `sessions.harness`; a session without one is claude-code. */
  harness?: string;
  /** Sessions started on or after (ISO date or instant). */
  from?: string;
  /** Sessions started on or before; a bare date covers that whole day. */
  to?: string;
  /** What an errored tool result costs: nothing, its turn (default), or its session. */
  toolErrors?: ToolErrorPolicy;
  /** Turns kept, after tool-error filtering; a session outside is skipped. */
  minTurns?: number;
  maxTurns?: number;
  /** Include reasoning as `reasoning_content`. Default false. */
  reasoning?: boolean;
  /** Include tool calls and results. Default true. */
  tools?: boolean;
  /** Add a `metadata` object per line (SFT). Default false. */
  metadata?: boolean;
  /** Cut tool output past this many characters; 0 or absent keeps it whole. */
  toolResultMaxChars?: number;
  /** Stop after this many examples. */
  limit?: number;
  /** Obfuscate repository / filesystem paths during redaction. */
  obfuscatePaths?: boolean;
  /** Additional literal terms to redact across exported strings. */
  customTerms?: string[];
  /** Restrict export to specific session UUIDs. */
  sessionIds?: string[];
  /** Include sealed thinking block counts/bytes in SFT metadata. */
  includeSealedThinking?: boolean;
  /** License SPDX identifier for `agent-traces` records and dataset cards (default `cc0-1.0`). */
  license?: string;
}

export interface SftToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type SftMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: SftToolCall[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface SftExampleMetadata {
  session: string;
  project: string;
  harness: string;
  models: string[];
  startedAt: string | null;
  turns: number;
  gitBranch?: string | null;
  toolErrorCount?: number;
  recoveredErrors?: number;
  sealedThinkingBlocks?: number;
  sealedThinkingBytes?: number;
}

export interface SftExample {
  messages: SftMessage[];
  metadata?: SftExampleMetadata;
}

export interface TrainingExportStats {
  sessionsScanned: number;
  examples: number;
  turns: number;
  messages: number;
  toolCalls: number;
  toolResults: number;
  /** Turns left out because a tool result in them errored (policy `turn`). */
  turnsDroppedForToolErrors: number;
  skipped: { toolErrors: number; tooFewTurns: number; tooManyTurns: number; empty: number };
  /** Redactions by type across every exported string. */
  redactions: Record<string, number>;
  redactionsTotal: number;
}

export function emptyTrainingExportStats(): TrainingExportStats {
  return {
    sessionsScanned: 0, examples: 0, turns: 0, messages: 0, toolCalls: 0, toolResults: 0,
    turnsDroppedForToolErrors: 0,
    skipped: { toolErrors: 0, tooFewTurns: 0, tooManyTurns: 0, empty: 0 },
    redactions: {}, redactionsTotal: 0,
  };
}

/**
 * JSON Schema (draft 2020-12) for one exported SFT line. unfirehose/1.0 has no
 * schema for a training example (see the head of this file), so ours lives
 * here, beside the code that writes it, and our tests hold every line to it.
 */
export const SFT_EXAMPLE_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://unfirehose.org/export/sft-example.json',
  title: 'unfirehose training-set export: one SFT example',
  type: 'object',
  required: ['messages'],
  additionalProperties: false,
  properties: {
    messages: {
      type: 'array',
      minItems: 2,
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['role', 'content'],
            additionalProperties: false,
            properties: { role: { const: 'user' }, content: { type: 'string', minLength: 1 } },
          },
          {
            type: 'object',
            required: ['role', 'content'],
            additionalProperties: false,
            properties: {
              role: { const: 'assistant' },
              content: { type: 'string' },
              reasoning_content: { type: 'string' },
              tool_calls: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['id', 'type', 'function'],
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', minLength: 1 },
                    type: { const: 'function' },
                    function: {
                      type: 'object',
                      required: ['name', 'arguments'],
                      additionalProperties: false,
                      properties: { name: { type: 'string', minLength: 1 }, arguments: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
          {
            type: 'object',
            required: ['role', 'tool_call_id', 'content'],
            additionalProperties: false,
            properties: {
              role: { const: 'tool' },
              tool_call_id: { type: 'string', minLength: 1 },
              content: { type: 'string' },
            },
          },
        ],
      },
    },
    metadata: {
      type: 'object',
      required: ['session', 'project', 'harness', 'models', 'startedAt', 'turns'],
      additionalProperties: false,
      properties: {
        session: { type: 'string' },
        project: { type: 'string' },
        harness: { type: 'string' },
        models: { type: 'array', items: { type: 'string' } },
        startedAt: { type: ['string', 'null'] },
        turns: { type: 'integer', minimum: 1 },
        gitBranch: { type: ['string', 'null'] },
        toolErrorCount: { type: 'integer', minimum: 0 },
        recoveredErrors: { type: 'integer', minimum: 0 },
        sealedThinkingBlocks: { type: 'integer', minimum: 0 },
        sealedThinkingBytes: { type: 'integer', minimum: 0 },
      },
    },
  },
} as const;

/** A project by its encoded name or one of its aliases; null when neither. */
export function resolveProjectId(db: Database.Database, name: string): number | null {
  const row = db.prepare(
    `SELECT id FROM projects WHERE name = ?
     UNION ALL SELECT project_id AS id FROM project_aliases WHERE encoded_name = ?
     LIMIT 1`,
  ).get(name, name) as { id: number } | undefined;
  return row?.id ?? null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `to` as an exclusive bound: a bare date runs to the start of the next day. */
function toBound(to: string): { op: '<' | '<='; value: string } {
  if (!DATE_ONLY.test(to)) return { op: '<=', value: to };
  const next = new Date(`${to}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { op: '<', value: next.toISOString().slice(0, 10) };
}

interface SessionRow {
  id: number;
  session_uuid: string;
  harness: string;
  started_at: string | null;
  git_branch: string | null;
  origin_url?: string | null;
  project: string;
  project_name?: string;
}

interface BlockRow {
  message_id: number;
  type: string;
  model: string | null;
  block_type: string | null;
  text_content: string | null;
  tool_name: string | null;
  tool_input: string | null;
  tool_use_id: string | null;
  is_error: number | null;
}

/** One user prompt and everything up to the next, before rendering. */
interface Turn {
  messages: SftMessage[];
  errored: boolean;
  toolErrors: number;
  recoveredErrors: number;
  pendingError: boolean;
  sealedThinkingBlocks: number;
  sealedThinkingBytes: number;
}

const PAGE = 200;

/** Every string leaf of a parsed value, redacted; the shape is kept. */
function redactDeep(value: unknown, r: (s: string) => string): unknown {
  if (typeof value === 'string') return r(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, r));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[r(k)] = redactDeep(v, r);
    return out;
  }
  return value;
}

function truncate(text: string, max: number | undefined): string {
  if (!max || max <= 0 || text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

/**
 * Keep a turn's calls and results paired: a call nobody answered and a result
 * answering nothing are both dropped, then empty assistant messages, then
 * anything after the last assistant message (a trailing result).
 */
function closeTurn(turn: Turn): SftMessage[] {
  const called = new Set<string>();
  const answered = new Set<string>();
  for (const m of turn.messages) {
    if (m.role === 'assistant') for (const c of m.tool_calls ?? []) called.add(c.id);
    if (m.role === 'tool') answered.add(m.tool_call_id);
  }
  const out: SftMessage[] = [];
  for (const m of turn.messages) {
    if (m.role === 'tool') {
      if (called.has(m.tool_call_id)) out.push(m);
      continue;
    }
    if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).filter((c) => answered.has(c.id));
      const msg: SftMessage = { role: 'assistant', content: m.content };
      if (m.reasoning_content) msg.reasoning_content = m.reasoning_content;
      if (calls.length) msg.tool_calls = calls;
      if (msg.content || msg.tool_calls) out.push(msg);
      continue;
    }
    out.push(m);
  }
  let last = out.length - 1;
  while (last >= 0 && out[last].role !== 'assistant') last--;
  return out.slice(0, last + 1);
}

interface SessionQuery {
  stmt: Database.Statement;
  args: unknown[];
}

function appendSessionFilters(
  db: Database.Database,
  filters: TrainingExportFilters,
  where: string[],
  args: unknown[],
): boolean {
  if (filters.project) {
    const id = resolveProjectId(db, filters.project);
    if (id === null) return false;
    where.push('s.project_id = ?');
    args.push(id);
  }
  if (filters.harness) {
    where.push(`COALESCE(s.harness, 'claude-code') = ?`);
    args.push(filters.harness);
  }
  if (filters.from) {
    where.push('COALESCE(s.created_at, s.updated_at) >= ?');
    args.push(filters.from);
  }
  if (filters.to) {
    const b = toBound(filters.to);
    where.push(`COALESCE(s.created_at, s.updated_at) ${b.op} ?`);
    args.push(b.value);
  }
  if (filters.model) {
    where.push(`EXISTS (SELECT 1 FROM messages mm WHERE mm.session_id = s.id AND mm.type = 'assistant' AND mm.model = ?)`);
    args.push(filters.model);
  }
  if (filters.sessionIds) {
    if (filters.sessionIds.length === 0) return false;
    where.push(`s.session_uuid IN (${filters.sessionIds.map(() => '?').join(', ')})`);
    args.push(...filters.sessionIds);
  }
  return true;
}

function buildSessionsQuery(db: Database.Database, filters: TrainingExportFilters): SessionQuery | null {
  const where: string[] = ['s.id > ?'];
  const args: unknown[] = [];
  if (!appendSessionFilters(db, filters, where, args)) return null;
  const originCol = tableColumns(db, 'projects').has('origin_url') ? 'p.origin_url' : 'NULL AS origin_url';
  const stmt = db.prepare(
    `SELECT s.id, s.session_uuid, COALESCE(s.harness, 'claude-code') AS harness,
            COALESCE(s.created_at, s.updated_at) AS started_at, s.git_branch,
            ${originCol}, p.display_name AS project
       FROM sessions s JOIN projects p ON p.id = s.project_id
      WHERE ${where.join(' AND ')}
      ORDER BY s.id LIMIT ${PAGE}`,
  );
  return { stmt, args };
}

function prepareSessionBlocksStmt(db: Database.Database): Database.Statement {
  // Through the cold reader: with a retention window set, an older block's
  // text lives in content_blocks_cold and its own columns read NULL.
  return db.prepare(
    `SELECT m.id AS message_id, m.type, m.model, cb.block_type, ${blockTextSql('cb')} AS text_content,
            cb.tool_name, ${blockToolInputSql('cb')} AS tool_input, cb.tool_use_id, cb.is_error
       FROM messages m LEFT JOIN content_blocks cb ON cb.message_id = m.id
      WHERE m.session_id = ? AND m.type IN ('user', 'assistant') AND COALESCE(m.is_sidechain, 0) = 0
      ORDER BY m.id, cb.position`,
  );
}

interface CollectOptions {
  policy: ToolErrorPolicy;
  withTools: boolean;
  withReasoning: boolean;
  maxTurns?: number;
}

interface CollectedSession {
  kept: SftMessage[][];
  models: Set<string>;
  tooMany: boolean;
  sessionErrored: boolean;
  droppedForErrors: number;
  toolErrorCount: number;
  recoveredErrors: number;
  sealedThinkingBlocks: number;
  sealedThinkingBytes: number;
}

function newTurn(): Turn {
  return {
    messages: [],
    errored: false,
    toolErrors: 0,
    recoveredErrors: 0,
    pendingError: false,
    sealedThinkingBlocks: 0,
    sealedThinkingBytes: 0,
  };
}

function lastOrNewAssistant(turn: Turn): Extract<SftMessage, { role: 'assistant' }> {
  const last = turn.messages[turn.messages.length - 1];
  if (last?.role === 'assistant') return last;
  const m: SftMessage = { role: 'assistant', content: '' };
  turn.messages.push(m);
  return m;
}

function appendReasoningBlock(turn: Turn, row: BlockRow, withReasoning: boolean): void {
  const text = row.text_content;
  if (!text || text.trim().length === 0) {
    turn.sealedThinkingBlocks++;
    turn.sealedThinkingBytes += Buffer.byteLength(text ?? '', 'utf8') + Buffer.byteLength(row.tool_input ?? '', 'utf8');
    return;
  }
  if (!withReasoning) return;
  const a = lastOrNewAssistant(turn);
  a.reasoning_content = a.reasoning_content ? `${a.reasoning_content}\n\n${text}` : text;
}

function appendAssistantBlock(turn: Turn, row: BlockRow, opts: CollectOptions): void {
  const bt = row.block_type!;
  if (bt === 'text' && row.text_content) {
    let a = lastOrNewAssistant(turn);
    if (a.tool_calls?.length) { a = { role: 'assistant', content: '' }; turn.messages.push(a); }
    a.content = a.content ? `${a.content}\n\n${row.text_content}` : row.text_content;
    return;
  }
  if (isReasoning(bt)) {
    appendReasoningBlock(turn, row, opts.withReasoning);
    return;
  }
  if (isToolCall(bt) && opts.withTools && row.tool_use_id && row.tool_name) {
    const a = lastOrNewAssistant(turn);
    (a.tool_calls ??= []).push({
      id: row.tool_use_id, type: 'function',
      function: { name: row.tool_name, arguments: row.tool_input ?? '{}' },
    });
  }
}

function appendToolResult(turn: Turn, row: BlockRow, withTools: boolean): void {
  if (row.is_error) {
    turn.errored = true;
    turn.toolErrors++;
    turn.pendingError = true;
  } else if (turn.pendingError) {
    turn.recoveredErrors++;
    turn.pendingError = false;
  }
  if (withTools && row.tool_use_id) {
    turn.messages.push({ role: 'tool', tool_call_id: row.tool_use_id, content: row.text_content ?? '' });
  }
}

function collectSessionTurns(rows: Iterable<BlockRow>, opts: CollectOptions): CollectedSession {
  const out: CollectedSession = {
    kept: [], models: new Set(), tooMany: false, sessionErrored: false,
    droppedForErrors: 0, toolErrorCount: 0, recoveredErrors: 0,
    sealedThinkingBlocks: 0, sealedThinkingBytes: 0,
  };
  let turn: Turn | null = null;
  let lastMessageId = -1;
  let userText: string[] | null = null;

  const flushUser = () => {
    if (userText?.length && turn) turn.messages.unshift({ role: 'user', content: userText.join('\n\n') });
    userText = null;
  };
  const finishTurn = () => {
    flushUser();
    if (!turn) return;
    const t = turn;
    turn = null;
    if (t.errored) out.sessionErrored = true;
    if (opts.policy === 'turn' && t.errored) { out.droppedForErrors++; return; }
    const msgs = closeTurn(t);
    if (msgs.length >= 2 && msgs[0].role === 'user') {
      out.kept.push(msgs);
      out.toolErrorCount += t.toolErrors;
      out.recoveredErrors += t.recoveredErrors;
      out.sealedThinkingBlocks += t.sealedThinkingBlocks;
      out.sealedThinkingBytes += t.sealedThinkingBytes;
    }
  };

  for (const row of rows) {
    const isNewMessage = row.message_id !== lastMessageId;
    lastMessageId = row.message_id;
    const bt = row.block_type;
    if (!bt) continue;
    if (row.type === 'user') {
      if (bt === 'text' && row.text_content) {
        if (isNewMessage || userText === null) {
          finishTurn();
          if (opts.maxTurns && out.kept.length > opts.maxTurns) { out.tooMany = true; break; }
          if (opts.policy === 'session' && out.sessionErrored) break;
          turn = newTurn();
          userText = [];
        }
        userText.push(row.text_content);
      } else if (isToolResult(bt) && turn) {
        appendToolResult(turn, row, opts.withTools);
      }
      continue;
    }
    if (!turn) continue;
    flushUser();
    if (row.model) out.models.add(row.model);
    appendAssistantBlock(turn, row, opts);
  }
  finishTurn();
  return out;
}

function recordSkipIfRejected(
  collected: CollectedSession,
  filters: TrainingExportFilters,
  policy: ToolErrorPolicy,
  stats: TrainingExportStats,
): boolean {
  if (collected.tooMany) { stats.skipped.tooManyTurns++; return true; }
  if (policy === 'session' && collected.sessionErrored) { stats.skipped.toolErrors++; return true; }
  if (collected.kept.length === 0) {
    if (collected.droppedForErrors > 0) stats.skipped.toolErrors++;
    else stats.skipped.empty++;
    return true;
  }
  if (filters.minTurns && collected.kept.length < filters.minTurns) { stats.skipped.tooFewTurns++; return true; }
  if (filters.maxTurns && collected.kept.length > filters.maxTurns) { stats.skipped.tooManyTurns++; return true; }
  return false;
}

function redactToolCall(c: SftToolCall, redact: (s: string) => string): SftToolCall {
  let args: string;
  try { args = JSON.stringify(redactDeep(JSON.parse(c.function.arguments), redact)); }
  catch { args = redact(c.function.arguments); }
  return { id: redact(c.id), type: 'function', function: { name: redact(c.function.name), arguments: args } };
}

function redactMessage(
  m: SftMessage,
  toolResultMaxChars: number | undefined,
  redact: (s: string) => string,
  stats: TrainingExportStats,
): SftMessage {
  if (m.role === 'user') return { role: 'user', content: redact(m.content) };
  if (m.role === 'tool') {
    stats.toolResults++;
    return { role: 'tool', tool_call_id: redact(m.tool_call_id), content: redact(truncate(m.content, toolResultMaxChars)) };
  }
  const out: SftMessage = { role: 'assistant', content: redact(m.content) };
  if (m.reasoning_content) out.reasoning_content = redact(m.reasoning_content);
  if (m.tool_calls) {
    out.tool_calls = m.tool_calls.map((c) => redactToolCall(c, redact));
    stats.toolCalls += out.tool_calls.length;
  }
  return out;
}

const MAX_REDACTION_PREVIEWS = 25;
const MAX_SUSPICIOUS_FINDINGS = 20;

function createRedactor(
  stats: TrainingExportStats,
  filters: TrainingExportFilters,
  previewSink?: RedactionPreview[],
): (s: string) => string {
  return (s: string): string => {
    const capturePreviews = previewSink !== undefined && previewSink.length < MAX_REDACTION_PREVIEWS;
    const { text, counts, previews } = redactForExport(s, {
      obfuscatePaths: filters.obfuscatePaths,
      customTerms: filters.customTerms,
      capturePreviews,
    });
    for (const [k, n] of Object.entries(counts)) {
      stats.redactions[k] = (stats.redactions[k] ?? 0) + n;
      stats.redactionsTotal += n;
    }
    if (capturePreviews && previews?.length) {
      for (const p of previews) {
        if (previewSink.length >= MAX_REDACTION_PREVIEWS) break;
        previewSink.push(p);
      }
    }
    return text;
  };
}

const GIT_RANGE_RE = /\b([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})\b/g;
const GIT_COMMIT_RE = /(?:^\[[\w./-]+(?:\s+\(root-commit\))?\s+([0-9a-f]{7,40})\]|^commit\s+([0-9a-f]{40})\b|HEAD is now at ([0-9a-f]{7,40})\b)/gm;
const SYCOPHANCY_RE = /\b(?:nobel(?:\s+prize)?|fields\s+medal|paradigm\s+shift|changes\s+everything|monumental\s+breakthrough|you(?:'re| are)\s+(?:not\s+wrong|ahead\s+of|brilliant|a\s+genius))\b/gi;

function extractGitCommitRange(messages: SftMessage[]): { baseCommitSha: string | null; headCommitSha: string | null } {
  let baseCommitSha: string | null = null;
  let headCommitSha: string | null = null;
  for (const m of messages) {
    if (m.role !== 'tool' || !m.content) continue;
    for (const match of m.content.matchAll(GIT_RANGE_RE)) {
      baseCommitSha ??= match[1];
      headCommitSha = match[2];
    }
    for (const match of m.content.matchAll(GIT_COMMIT_RE)) {
      const sha = match[1] ?? match[2] ?? match[3];
      baseCommitSha ??= sha;
      headCommitSha = sha;
    }
  }
  return { baseCommitSha, headCommitSha };
}

function countToolCallsAndSycophancy(turns: SftMessage[][]): { toolCalls: number; sycophancyHits: number } {
  let toolCalls = 0;
  let sycophancyHits = 0;
  for (const msgs of turns) {
    for (const m of msgs) {
      if (m.role !== 'assistant') continue;
      toolCalls += m.tool_calls?.length ?? 0;
      if (m.content) {
        const matches = m.content.match(SYCOPHANCY_RE);
        if (matches) sycophancyHits += matches.length;
      }
    }
  }
  return { toolCalls, sycophancyHits };
}

function buildExportRecord(
  session: SessionRow,
  collected: CollectedSession,
  messages: SftMessage[],
  filters: TrainingExportFilters,
  redact: (s: string) => string,
): SftExample | AgentTraceExample {
  const models = [...collected.models].sort();
  const gitBranch = session.git_branch ? redact(session.git_branch) : null;

  if (filters.format === 'agent-traces') {
    const { baseCommitSha, headCommitSha } = extractGitCommitRange(messages);
    const { toolCalls } = countToolCallsAndSycophancy(collected.kept);
    const evidenceRatio = Math.round((toolCalls / Math.max(1, collected.kept.length)) * 100) / 100;
    const repoUrl = session.origin_url ? redact(session.origin_url) : null;
    return {
      trace_id: session.session_uuid,
      schema: 'agent-traces/v1',
      license: filters.license ?? 'cc0-1.0',
      source: session.harness,
      model: models[0] ?? null,
      created_at: session.started_at,
      messages,
      metadata: {
        project: redact(session.project),
        git_branch: gitBranch,
        repo_url: repoUrl,
        base_commit_sha: baseCommitSha,
        head_commit_sha: headCommitSha,
        turns: collected.kept.length,
        tool_calls: toolCalls,
        evidence_ratio: evidenceRatio,
        tool_error_count: collected.toolErrorCount,
        recovered_errors: collected.recoveredErrors,
        sealed_thinking_blocks: collected.sealedThinkingBlocks,
        sealed_thinking_bytes: collected.sealedThinkingBytes,
      },
    };
  }

  const example: SftExample = { messages };
  if (filters.metadata) {
    const meta: SftExampleMetadata = {
      session: session.session_uuid,
      project: redact(session.project),
      harness: session.harness,
      models,
      startedAt: session.started_at,
      turns: collected.kept.length,
      gitBranch,
      toolErrorCount: collected.toolErrorCount,
      recoveredErrors: collected.recoveredErrors,
    };
    if (filters.includeSealedThinking) {
      meta.sealedThinkingBlocks = collected.sealedThinkingBlocks;
      meta.sealedThinkingBytes = collected.sealedThinkingBytes;
    }
    example.metadata = meta;
  }
  return example;
}

function* runTrainingExport(
  db: Database.Database,
  filters: TrainingExportFilters,
  stats: TrainingExportStats,
  previewSink?: RedactionPreview[],
): Generator<SftExample | AgentTraceExample> {
  const policy: ToolErrorPolicy = filters.toolErrors ?? 'turn';
  const collectOpts: CollectOptions = {
    policy,
    withTools: filters.tools !== false,
    withReasoning: filters.reasoning === true,
    maxTurns: filters.maxTurns,
  };
  const limit = filters.limit && filters.limit > 0 ? filters.limit : Infinity;

  const query = buildSessionsQuery(db, filters);
  if (!query) return;

  const rowsStmt = prepareSessionBlocksStmt(db);
  const redact = createRedactor(stats, filters, previewSink);

  let cursor = 0;
  for (;;) {
    const page = query.stmt.all(cursor, ...query.args) as SessionRow[];
    if (page.length === 0) return;
    cursor = page[page.length - 1].id;

    for (const session of page) {
      stats.sessionsScanned++;
      const collected = collectSessionTurns(rowsStmt.iterate(session.id) as Iterable<BlockRow>, collectOpts);
      if (recordSkipIfRejected(collected, filters, policy, stats)) continue;

      const messages: SftMessage[] = [];
      for (const turnMsgs of collected.kept) {
        for (const m of turnMsgs) messages.push(redactMessage(m, filters.toolResultMaxChars, redact, stats));
      }

      const record = buildExportRecord(session, collected, messages, filters, redact);
      stats.examples++;
      stats.turnsDroppedForToolErrors += collected.droppedForErrors;
      stats.turns += collected.kept.length;
      stats.messages += messages.length;
      yield record;
      if (stats.examples >= limit) return;
    }
  }
}

/**
 * Stream our sessions as SFT examples or `agent-traces/v1` CC0 traces.
 * `stats`, when given, is filled as the generator runs; read it after the last example.
 */
export function exportTrainingSet(
  db: Database.Database,
  filters: TrainingExportFilters & { format: 'agent-traces' },
  stats?: TrainingExportStats,
): Generator<AgentTraceExample>;
export function exportTrainingSet(
  db: Database.Database,
  filters?: TrainingExportFilters,
  stats?: TrainingExportStats,
): Generator<SftExample>;
export function* exportTrainingSet(
  db: Database.Database,
  filters: TrainingExportFilters = {},
  stats: TrainingExportStats = emptyTrainingExportStats(),
): Generator<SftExample | AgentTraceExample> {
  yield* runTrainingExport(db, filters, stats);
}

/** The same stream as NDJSON lines, each ending in a newline. */
export function* trainingExportLines(
  db: Database.Database,
  filters: TrainingExportFilters = {},
  stats?: TrainingExportStats,
): Generator<string> {
  for (const example of exportTrainingSet(db, filters, stats)) yield `${JSON.stringify(example)}\n`;
}

export interface TrainingExportDryRun {
  filters: TrainingExportFilters;
  stats: TrainingExportStats;
  /** Our first example as it would be written, for a preview. */
  sample: SftExample | AgentTraceExample | null;
  /** Bytes the download would be. */
  bytes: number;
  /** Up to 25 masked redaction context previews. */
  redactionPreviews: RedactionPreview[];
  /** Up to 20 high-entropy strings remaining after redaction. */
  suspiciousFindings: SuspiciousFinding[];
}

function collectSuspiciousFromText(
  text: string | undefined,
  findings: SuspiciousFinding[],
  seenMasked: Set<string>,
): void {
  if (!text || findings.length >= MAX_SUSPICIOUS_FINDINGS) return;
  for (const f of auditSuspiciousStrings(text, MAX_SUSPICIOUS_FINDINGS - findings.length)) {
    if (seenMasked.has(f.masked)) continue;
    seenMasked.add(f.masked);
    findings.push(f);
    if (findings.length >= MAX_SUSPICIOUS_FINDINGS) break;
  }
}

function collectSuspiciousFromMessages(
  messages: SftMessage[],
  findings: SuspiciousFinding[],
  seenMasked: Set<string>,
): void {
  for (const m of messages) {
    if (findings.length >= MAX_SUSPICIOUS_FINDINGS) break;
    collectSuspiciousFromText(m.content, findings, seenMasked);
    if (m.role === 'assistant') {
      collectSuspiciousFromText(m.reasoning_content, findings, seenMasked);
      for (const c of m.tool_calls ?? []) collectSuspiciousFromText(c.function.arguments, findings, seenMasked);
    }
  }
}

/** Run the whole export and keep only counts, our first example, previews, audit findings and the size. */
export function dryRunTrainingExport(db: Database.Database, filters: TrainingExportFilters = {}): TrainingExportDryRun {
  const stats = emptyTrainingExportStats();
  const redactionPreviews: RedactionPreview[] = [];
  const suspiciousFindings: SuspiciousFinding[] = [];
  const seenMasked = new Set<string>();
  let sample: SftExample | AgentTraceExample | null = null;
  let bytes = 0;
  for (const example of runTrainingExport(db, filters, stats, redactionPreviews)) {
    sample ??= example;
    bytes += Buffer.byteLength(JSON.stringify(example)) + 1;
    collectSuspiciousFromMessages(example.messages, suspiciousFindings, seenMasked);
  }
  return { filters, stats, sample, bytes, redactionPreviews, suspiciousFindings };
}

/** What a filter form can offer for a project (or all of ours): harnesses and models seen. */
export function trainingExportFacets(db: Database.Database, project?: string): { harnesses: string[]; models: string[] } {
  let scope = '';
  const args: unknown[] = [];
  if (project) {
    const id = resolveProjectId(db, project);
    if (id === null) return { harnesses: [], models: [] };
    scope = 'WHERE s.project_id = ?';
    args.push(id);
  }
  const harnesses = (db.prepare(
    `SELECT DISTINCT COALESCE(s.harness, 'claude-code') AS v FROM sessions s ${scope} ORDER BY v`,
  ).all(...args) as { v: string }[]).map((r) => r.v);
  const models = (db.prepare(
    `SELECT DISTINCT m.model AS v FROM sessions s JOIN messages m ON m.session_id = s.id
      ${scope ? `${scope} AND` : 'WHERE'} m.type = 'assistant' AND m.model IS NOT NULL ORDER BY v`,
  ).all(...args) as { v: string }[]).map((r) => r.v);
  return { harnesses, models };
}

// === Smart Session Triage ===

export interface ExportCandidateOptions {
  project?: string;
  harness?: string;
  model?: string;
  publicOnly?: boolean;
  limit?: number;
}

export type CalibrationBucket = 'verified' | 'prose_only' | 'sycophancy_risk' | 'secret_flagged';

export interface ExportCandidate {
  sessionUuid: string;
  project: string;
  projectDisplay: string;
  harness: string;
  model: string | null;
  startedAt: string | null;
  turns: number;
  messages: number;
  toolCalls: number;
  evidenceRatio: number;
  proseOnly: boolean;
  sycophancyHits: number;
  calibrationBucket: CalibrationBucket;
  toolErrors: number;
  recoveredErrors: number;
  secretAlerts: number;
  score: number;
  recommended: boolean;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
  return Boolean(row);
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

function loadSecretAlertCounts(db: Database.Database): { byId: Map<number, number>; byUuid: Map<string, number> } {
  const byId = new Map<number, number>();
  const byUuid = new Map<string, number>();

  if (tableExists(db, 'secret_alerts')) {
    const cols = tableColumns(db, 'secret_alerts');
    if (cols.has('session_id')) {
      const rows = db.prepare(`SELECT session_id AS k, COUNT(*) AS n FROM secret_alerts WHERE session_id IS NOT NULL GROUP BY session_id`).all() as { k: number; n: number }[];
      for (const r of rows) byId.set(r.k, (byId.get(r.k) ?? 0) + r.n);
    } else if (cols.has('session_uuid')) {
      const rows = db.prepare(`SELECT session_uuid AS k, COUNT(*) AS n FROM secret_alerts WHERE session_uuid IS NOT NULL GROUP BY session_uuid`).all() as { k: string; n: number }[];
      for (const r of rows) byUuid.set(r.k, (byUuid.get(r.k) ?? 0) + r.n);
    }
  }

  if (tableExists(db, 'secret_sightings')) {
    const rows = db.prepare(`SELECT session_id AS k, COUNT(*) AS n FROM secret_sightings WHERE session_id IS NOT NULL GROUP BY session_id`).all() as { k: number; n: number }[];
    for (const r of rows) byId.set(r.k, (byId.get(r.k) ?? 0) + r.n);
  }

  return { byId, byUuid };
}

function buildVisibilitySql(db: Database.Database, publicOnly: boolean): { join: string; clause: string } {
  if (tableColumns(db, 'projects').has('visibility')) {
    return {
      join: '',
      clause: publicOnly
        ? `p.visibility = 'public'`
        : `COALESCE(p.visibility, 'unset') NOT IN ('private', 'hidden')`,
    };
  }
  if (tableExists(db, 'project_visibility')) {
    return {
      join: 'LEFT JOIN project_visibility pv ON pv.project_id = p.id',
      clause: publicOnly
        ? `pv.visibility = 'public'`
        : `COALESCE(pv.visibility, 'unset') NOT IN ('private', 'hidden')`,
    };
  }
  return { join: '', clause: publicOnly ? '1 = 0' : '1 = 1' };
}

function classifyCalibrationBucket(
  secretAlerts: number,
  proseOnly: boolean,
  sycophancyHits: number,
): CalibrationBucket {
  if (secretAlerts > 0) return 'secret_flagged';
  if (proseOnly && sycophancyHits >= 2) return 'sycophancy_risk';
  if (proseOnly) return 'prose_only';
  return 'verified';
}

function scoreCandidate(
  turns: number,
  messages: number,
  toolCalls: number,
  sycophancyHits: number,
  toolErrors: number,
  recoveredErrors: number,
  secretAlerts: number,
): { score: number; recommended: boolean; calibrationBucket: CalibrationBucket } {
  const proseOnly = toolCalls === 0;
  const calibrationBucket = classifyCalibrationBucket(secretAlerts, proseOnly, sycophancyHits);
  if (turns < 1) return { score: 0, recommended: false, calibrationBucket };
  const unrecovered = Math.max(0, toolErrors - recoveredErrors);
  const prosePenalty = proseOnly ? (sycophancyHits >= 2 ? 40 : 15) : 0;
  const raw =
    Math.min(turns, 20) * 5 +
    Math.min(messages, 60) * 0.5 +
    Math.min(toolCalls, 30) * 1.5 +
    Math.min(recoveredErrors, 10) * 8 -
    unrecovered * 10 -
    prosePenalty -
    secretAlerts * 50;
  const score = Math.round(raw * 10) / 10;
  const recommended = secretAlerts === 0 && turns >= 2 && !proseOnly && score >= 10;
  return { score, recommended, calibrationBucket };
}

/**
 * Rank sessions as candidates for trace export, weighing depth, error recovery,
 * project visibility, and secret-alert hygiene.
 */
export function rankExportCandidates(
  db: Database.Database,
  opts: ExportCandidateOptions = {},
): ExportCandidate[] {
  const where: string[] = [];
  const args: unknown[] = [];
  const vis = buildVisibilitySql(db, opts.publicOnly === true);
  where.push(vis.clause);

  const filters: TrainingExportFilters = {
    project: opts.project,
    harness: opts.harness,
    model: opts.model,
  };
  if (!appendSessionFilters(db, filters, where, args)) return [];

  const sessions = db.prepare(
    `SELECT s.id, s.session_uuid, COALESCE(s.harness, 'claude-code') AS harness,
            COALESCE(s.created_at, s.updated_at) AS started_at, s.git_branch,
            p.display_name AS project, p.name AS project_name
       FROM sessions s
       JOIN projects p ON p.id = s.project_id
       ${vis.join}
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(s.created_at, s.updated_at) DESC, s.id DESC`,
  ).all(...args) as SessionRow[];

  const alerts = loadSecretAlertCounts(db);
  const rowsStmt = prepareSessionBlocksStmt(db);
  const collectOpts: CollectOptions = { policy: 'keep', withTools: true, withReasoning: false };
  const candidates: ExportCandidate[] = [];

  for (const s of sessions) {
    const collected = collectSessionTurns(rowsStmt.iterate(s.id) as Iterable<BlockRow>, collectOpts);
    const turns = collected.kept.length;
    if (turns === 0) continue;
    let messages = 0;
    for (const turnMsgs of collected.kept) messages += turnMsgs.length;
    const secretAlerts = (alerts.byId.get(s.id) ?? 0) + (alerts.byUuid.get(s.session_uuid) ?? 0);
    const { toolCalls, sycophancyHits } = countToolCallsAndSycophancy(collected.kept);
    const evidenceRatio = Math.round((toolCalls / Math.max(1, turns)) * 100) / 100;
    const proseOnly = toolCalls === 0;
    const { score, recommended, calibrationBucket } = scoreCandidate(
      turns, messages, toolCalls, sycophancyHits, collected.toolErrorCount, collected.recoveredErrors, secretAlerts,
    );
    const models = [...collected.models].sort();
    candidates.push({
      sessionUuid: s.session_uuid,
      project: s.project_name ?? s.project,
      projectDisplay: s.project,
      harness: s.harness,
      model: models[0] ?? null,
      startedAt: s.started_at,
      turns,
      messages,
      toolCalls,
      evidenceRatio,
      proseOnly,
      sycophancyHits,
      calibrationBucket,
      toolErrors: collected.toolErrorCount,
      recoveredErrors: collected.recoveredErrors,
      secretAlerts,
      score,
      recommended,
    });
  }

  candidates.sort((a, b) =>
    b.score - a.score
    || (b.startedAt ?? '').localeCompare(a.startedAt ?? '')
    || a.sessionUuid.localeCompare(b.sessionUuid),
  );

  return opts.limit && opts.limit > 0 ? candidates.slice(0, opts.limit) : candidates;
}

// === Query Parsing ===

function parseListParam(q: URLSearchParams, key: string): string[] | undefined {
  const all = q.getAll(key);
  if (all.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const chunk of all) {
    for (const part of chunk.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseDateFilters(q: URLSearchParams, f: TrainingExportFilters): string | null {
  for (const k of ['from', 'to'] as const) {
    const v = q.get(k)?.trim() || undefined;
    if (v === undefined) continue;
    if (!DATE_ONLY.test(v) && Number.isNaN(Date.parse(v))) return `${k} is not a date: "${v}"`;
    f[k] = v;
  }
  return null;
}

function parseIntFilters(q: URLSearchParams, f: TrainingExportFilters): string | null {
  for (const k of ['minTurns', 'maxTurns', 'toolResultMaxChars', 'limit'] as const) {
    const v = q.get(k)?.trim() || undefined;
    if (v === undefined) continue;
    if (!/^\d+$/.test(v)) return `${k} must be a whole number`;
    f[k] = Number(v);
  }
  return null;
}

function parseBoolParam(q: URLSearchParams, key: string): boolean | undefined {
  const v = q.get(key)?.trim();
  if (!v) return undefined;
  return v === '1' || v === 'true';
}

/**
 * Filters from URL query parameters, as our API route takes them. Returns an
 * error string for a value that cannot mean anything, rather than guessing.
 */
export function parseTrainingExportQuery(q: URLSearchParams): TrainingExportFilters | { error: string } {
  const f: TrainingExportFilters = {};
  const str = (k: string) => q.get(k)?.trim() || undefined;

  const fmt = str('format');
  if (fmt !== undefined) {
    if (fmt !== 'sft' && fmt !== 'agent-traces') return { error: 'format must be sft or agent-traces' };
    f.format = fmt;
  }

  f.project = str('project');
  f.model = str('model');
  f.harness = str('harness');

  const dateErr = parseDateFilters(q, f);
  if (dateErr) return { error: dateErr };

  const te = str('toolErrors');
  if (te !== undefined) {
    if (te !== 'keep' && te !== 'turn' && te !== 'session') return { error: `toolErrors must be keep, turn or session` };
    f.toolErrors = te;
  }

  const intErr = parseIntFilters(q, f);
  if (intErr) return { error: intErr };

  f.reasoning = parseBoolParam(q, 'reasoning');
  f.tools = parseBoolParam(q, 'tools');
  f.metadata = parseBoolParam(q, 'metadata');
  f.obfuscatePaths = parseBoolParam(q, 'obfuscatePaths');
  f.includeSealedThinking = parseBoolParam(q, 'includeSealedThinking');
  f.customTerms = parseListParam(q, 'customTerms');
  f.sessionIds = parseListParam(q, 'sessionIds');

  const lic = str('license');
  if (lic !== undefined) {
    if (!/^[A-Za-z0-9.+-]{2,64}$/.test(lic)) return { error: 'license must be a valid SPDX identifier' };
    f.license = lic;
  }

  for (const k of Object.keys(f) as (keyof TrainingExportFilters)[]) if (f[k] === undefined) delete f[k];
  return f;
}
