/**
 * Antigravity CLI (`agy`) transcript lines → unfirehose/1.0 messages.
 *
 * `agy` writes one append-only JSONL transcript per conversation under
 *
 *   ~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl
 *   ~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
 *
 * alongside a SQLite index at `~/.gemini/antigravity-cli/conversation_summaries.db`
 * carrying each conversation's workspace URI, title, agent name, and parent id.
 *
 * Each line is one completed step with a monotonically increasing `step_index`:
 *   USER_INPUT       — user prompt (often wrapped in <USER_REQUEST>...</USER_REQUEST>)
 *   PLANNER_RESPONSE — assistant turn: model, thinking, content, tool_calls[], and
 *                      non-cached input_tokens, cache_read_tokens, output_tokens
 *   GENERIC          — tool execution result, paired in order with the prior
 *                      PLANNER_RESPONSE's tool_calls[]
 *   CHECKPOINT       — compaction summary (carries token usage, inherits last model)
 *   SYSTEM_MESSAGE   — system notice
 *   ERROR_MESSAGE    — API/transport error
 *
 * Sessions spawned by agy-proxy (`agent_name === 'raw'` or workspace under
 * `/tmp/agy-proxy-ws-*`) are skipped at ingest because the upstream caller
 * (e.g. uncloseai-cli) already logs those turns under its own harness.
 */
import type { UfMessage } from './session-paths';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface AgyPendingTool {
  toolCallId: string;
  toolName: string;
}

export interface AgyState {
  model?: string;
  pendingTools?: AgyPendingTool[];
}

export interface AgySummaryMeta {
  cwd: string | null;
  title: string | null;
  agentName: string | null;
  parentConversationId: string | null;
  nestingDepth: number;
}

export interface AgyStepContext {
  sessionId: string;
  cwd?: string | null;
  sidechain?: boolean;
  /** Byte offset fallback when a line carries no numeric step_index. */
  offset?: number;
}

const AGY_PROXY_WS_RE = /(?:^|\/)tmp\/agy-proxy-ws-/;
const TRAILING_ENVELOPE_TAGS = ['ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE'] as const;
const USER_REQUEST_OPEN = '<USER_REQUEST>';
const USER_REQUEST_CLOSE = '</USER_REQUEST>';
const UNSAFE_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PENDING_TOOLS = 64;
const ERROR_STATUSES = new Set(['ERROR', 'INVALID']);

/** True when a conversation is an agy-proxy raw turn rather than an interactive/subagent session. */
export function isAgyProxySession(meta: Pick<AgySummaryMeta, 'agentName' | 'cwd'> | null | undefined): boolean {
  if (!meta) return false;
  if (meta.agentName === 'raw') return true;
  if (meta.cwd && AGY_PROXY_WS_RE.test(meta.cwd)) return true;
  return false;
}

/** Extract the first workspace filesystem path from conversation_summaries.workspace_uris. */
export function parseAgyWorkspaceUri(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let first: unknown;
  try {
    const parsed = JSON.parse(raw);
    first = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    first = raw;
  }
  if (typeof first !== 'string' || !first.trim()) return null;
  const trimmed = first.trim();
  if (trimmed.startsWith('file://')) {
    try {
      const u = new URL(trimmed);
      return u.protocol === 'file:' ? decodeURIComponent(u.pathname) : null;
    } catch {
      return null;
    }
  }
  return trimmed.startsWith('/') ? trimmed : null;
}

function stripTrailingEnvelopes(text: string): string {
  let s = text.trim();
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const tag of TRAILING_ENVELOPE_TAGS) {
      const close = `</${tag}>`;
      if (!s.endsWith(close)) continue;
      const open = s.lastIndexOf(`<${tag}>`);
      if (open === -1) continue;
      s = s.slice(0, open).trimEnd();
      stripped = true;
    }
  }
  return s;
}

/** Remove agy's <USER_REQUEST> / <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> envelopes from a user prompt. */
export function stripAgyUserWrapper(text: string): string {
  const s = stripTrailingEnvelopes(text);
  if (s.startsWith(USER_REQUEST_OPEN) && s.endsWith(USER_REQUEST_CLOSE)) {
    return s.slice(USER_REQUEST_OPEN.length, -USER_REQUEST_CLOSE.length).trim();
  }
  return s;
}

/**
 * agy serializes each tool argument value as a JSON-encoded string
 * (e.g. `{"CommandLine": "\"ls -la\"", "WaitMsBeforeAsync": "5000"}`).
 * Decode each string value back to its JS value, keeping raw strings on failure.
 */
export function decodeAgyToolArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args as Record<string, unknown>)) {
    if (UNSAFE_ARG_KEYS.has(key)) continue;
    if (typeof val === 'string') {
      try {
        out[key] = JSON.parse(val);
      } catch {
        out[key] = val;
      }
    } else {
      out[key] = val;
    }
  }
  return out;
}

/** Cloud provider inferred from a logged model id. */
export function inferAgyProvider(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  if (/^gemini-/i.test(model)) return 'google';
  if (/^claude-/i.test(model)) return 'anthropic';
  if (/^(gpt-|o[134]-|codex)/i.test(model)) return 'openai';
  return undefined;
}

/**
 * Extract usage from an agy step. `input_tokens` is already non-cached prompt
 * tokens (subsequent steps' `cache_read_tokens` equals prior `input + cache_read`).
 */
export function agyUsage(raw: any): UfMessage['usage'] | undefined {
  const input = Number(raw?.input_tokens) || 0;
  const output = Number(raw?.output_tokens) || 0;
  const cacheRead = Number(raw?.cache_read_tokens) || 0;
  const cacheWrite = Number(raw?.cache_write_tokens ?? raw?.cache_creation_tokens) || 0;
  if (!input && !output && !cacheRead && !cacheWrite) return undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    inputTokenDetails: { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
  };
}

function stepId(ctx: AgyStepContext, raw: any): string {
  const idx = typeof raw.step_index === 'number' ? raw.step_index : (ctx.offset ?? 0);
  return `agy:${ctx.sessionId}:${idx}`;
}

function plannerMessage(raw: any, state: AgyState, ctx: AgyStepContext, base: Omit<UfMessage, 'role' | 'content'>): UfMessage | null {
  const model = typeof raw.model === 'string' && raw.model ? raw.model : (state.model ?? null);
  if (model) state.model = model;
  const content: any[] = [];
  if (typeof raw.thinking === 'string' && raw.thinking) {
    content.push({ type: 'reasoning', text: raw.thinking });
  }
  if (typeof raw.content === 'string' && raw.content) {
    content.push({ type: 'text', text: raw.content });
  }
  const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];
  if (calls.length) {
    const queue: AgyPendingTool[] = [];
    calls.forEach((tc: any, i: number) => {
      const toolName = typeof tc?.name === 'string' && tc.name ? tc.name : 'unknown';
      const toolCallId = `${base.id}:tc:${i}`;
      content.push({ type: 'tool-call', toolCallId, toolName, input: decodeAgyToolArgs(tc?.args) });
      queue.push({ toolCallId, toolName });
    });
    state.pendingTools = queue.length > MAX_PENDING_TOOLS ? queue.slice(-MAX_PENDING_TOOLS) : queue;
  }
  const usage = agyUsage(raw);
  if (!content.length && !usage) return null;
  const provider = inferAgyProvider(model);
  return {
    ...base,
    role: 'assistant',
    model,
    ...(provider ? { provider } : {}),
    ...(usage ? { usage } : {}),
    content,
  };
}

function toolResultMessage(raw: any, state: AgyState, base: Omit<UfMessage, 'role' | 'content'>): UfMessage | null {
  const pending = state.pendingTools?.shift();
  const output = typeof raw.content === 'string' && raw.content
    ? raw.content
    : (typeof raw.error === 'string' ? raw.error : '');
  const isError = ERROR_STATUSES.has(raw.status) || Boolean(raw.error);
  if (!output && !pending && !isError) return null;
  return {
    ...base,
    role: 'user',
    content: [{
      type: 'tool-result',
      toolCallId: pending?.toolCallId ?? `${base.id}:tr`,
      toolName: pending?.toolName ?? 'tool',
      output,
      isError,
    }],
  };
}

function checkpointMessage(raw: any, state: AgyState, base: Omit<UfMessage, 'role' | 'content'>): UfMessage | null {
  const usage = agyUsage(raw);
  const text = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!text && !usage) return null;
  const model = typeof raw.model === 'string' && raw.model ? raw.model : (state.model ?? null);
  const provider = inferAgyProvider(model);
  return {
    ...base,
    role: 'system',
    subtype: 'checkpoint',
    model,
    ...(provider ? { provider } : {}),
    ...(usage ? { usage } : {}),
    content: text ? [{ type: 'text', text }] : [],
  };
}

/** Convert one agy transcript step line into an unfirehose/1.0 message, or null to skip. */
export function normalizeAgyEntry(raw: any, state: AgyState, ctx: AgyStepContext): UfMessage | null {
  if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string') return null;
  const base: Omit<UfMessage, 'role' | 'content'> = {
    $schema: 'unfirehose/1.0',
    type: 'message',
    id: stepId(ctx, raw),
    sessionId: ctx.sessionId,
    timestamp: typeof raw.created_at === 'string' ? raw.created_at : null,
    harness: 'agy',
    ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
    ...(ctx.sidechain ? { sidechain: true } : {}),
  };
  switch (raw.type) {
    case 'USER_INPUT': {
      state.pendingTools = [];
      const text = typeof raw.content === 'string' ? stripAgyUserWrapper(raw.content) : '';
      return text ? { ...base, role: 'user', content: [{ type: 'text', text }] } : null;
    }
    case 'PLANNER_RESPONSE':
      return plannerMessage(raw, state, ctx, base);
    case 'GENERIC':
      return toolResultMessage(raw, state, base);
    case 'CHECKPOINT':
      return checkpointMessage(raw, state, base);
    case 'SYSTEM_MESSAGE':
    case 'ERROR_MESSAGE': {
      const text = typeof raw.content === 'string' && raw.content.trim()
        ? raw.content.trim()
        : (typeof raw.error === 'string' ? raw.error.trim() : '');
      if (!text) return null;
      return {
        ...base,
        role: 'system',
        subtype: raw.type === 'ERROR_MESSAGE' ? 'error' : 'system',
        content: [{ type: 'text', text }],
      };
    }
    default:
      return null;
  }
}
