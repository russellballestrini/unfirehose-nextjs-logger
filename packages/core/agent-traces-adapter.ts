/**
 * Read-only adapter for CommonTraces / Hugging Face `agent-traces` JSONL.
 *
 * Parses one JSONL trace line (`parseAgentTraceLine`) and normalizes it into
 * canonical `unfirehose/1.0` session + message entries (`agentTraceToUnfirehoseEntries`)
 * so community CC0 traces can be inspected or ingested without writing back to
 * external sources.
 */

export interface AgentTraceToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentTraceMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  reasoning?: string;
  toolCalls?: AgentTraceToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: string;
  model?: string;
}

export interface ParsedAgentTrace {
  traceId: string;
  schema: string;
  license: string | null;
  source: string;
  model: string | null;
  createdAt: string | null;
  messages: AgentTraceMessage[];
  metadata: {
    project?: string;
    gitBranch?: string;
    turns?: number;
    toolErrorCount?: number;
    recoveredErrors?: number;
    sealedThinkingBlocks?: number;
    sealedThinkingBytes?: number;
    extra?: Record<string, unknown>;
  };
}

export interface UnfirehoseContentBlock {
  type: 'text' | 'reasoning' | 'tool-call' | 'tool-result';
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  isError?: boolean;
}

export interface UnfirehoseSessionEntry {
  $schema: 'unfirehose/1.0';
  type: 'session';
  id: string;
  projectId?: string;
  status: 'closed';
  createdAt?: string;
  firstPrompt?: string;
  gitBranch?: string;
  harness: string;
  messageCount: number;
}

export interface UnfirehoseMessageEntry {
  $schema: 'unfirehose/1.0';
  type: 'message';
  id: string;
  sessionId: string;
  parentId: string | null;
  role: 'user' | 'assistant' | 'system' | 'tool';
  timestamp?: string;
  content: UnfirehoseContentBlock[];
  model?: string;
  harness: string;
}

export type UnfirehoseTraceEntry = UnfirehoseSessionEntry | UnfirehoseMessageEntry;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return asRecord(parsed) ?? { value: parsed };
    } catch {
      return { raw };
    }
  }
  return {};
}

function parseToolCall(raw: unknown, idx: number): AgentTraceToolCall | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const fn = asRecord(obj.function);
  const name = asString(fn?.name) ?? asString(obj.name) ?? asString(obj.toolName);
  if (!name) return null;
  const id = asString(obj.id) ?? asString(obj.toolCallId) ?? `call_${idx + 1}`;
  const rawArgs = fn ? fn.arguments : (obj.arguments ?? obj.input);
  return { id, name, arguments: parseArguments(rawArgs) };
}

function normalizeRole(raw: unknown): AgentTraceMessage['role'] | null {
  if (typeof raw !== 'string') return null;
  const r = raw.toLowerCase();
  if (r === 'user' || r === 'human') return 'user';
  if (r === 'assistant' || r === 'gpt' || r === 'model') return 'assistant';
  if (r === 'tool' || r === 'function') return 'tool';
  if (r === 'system') return 'system';
  return null;
}

function extractTextContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') parts.push(item);
    else {
      const obj = asRecord(item);
      if (obj && typeof obj.text === 'string') parts.push(obj.text);
    }
  }
  return parts.join('\n');
}

function parseMessage(raw: unknown): AgentTraceMessage | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const role = normalizeRole(obj.role ?? obj.from);
  if (!role) return null;

  const content = extractTextContent(obj.content ?? obj.value ?? obj.output ?? '');
  const msg: AgentTraceMessage = { role, content };

  const reasoning = asString(obj.reasoning_content) ?? asString(obj.reasoning) ?? asString(obj.thinking);
  if (reasoning) msg.reasoning = reasoning;

  const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : Array.isArray(obj.toolCalls) ? obj.toolCalls : null;
  if (rawCalls) {
    const calls = rawCalls.map(parseToolCall).filter((c): c is AgentTraceToolCall => c !== null);
    if (calls.length > 0) msg.toolCalls = calls;
  }

  const toolCallId = asString(obj.tool_call_id) ?? asString(obj.toolCallId);
  if (toolCallId) msg.toolCallId = toolCallId;

  const toolName = asString(obj.name) ?? asString(obj.tool_name) ?? asString(obj.toolName);
  if (toolName) msg.toolName = toolName;

  if (typeof obj.is_error === 'boolean') msg.isError = obj.is_error;
  else if (typeof obj.isError === 'boolean') msg.isError = obj.isError;

  const ts = asString(obj.timestamp);
  if (ts) msg.timestamp = ts;

  const model = asString(obj.model);
  if (model) msg.model = model;

  return msg;
}

function parseMetadata(raw: unknown): ParsedAgentTrace['metadata'] {
  const obj = asRecord(raw);
  if (!obj) return {};
  const meta: ParsedAgentTrace['metadata'] = {};
  const project = asString(obj.project);
  if (project) meta.project = project;
  const gitBranch = asString(obj.git_branch) ?? asString(obj.gitBranch);
  if (gitBranch) meta.gitBranch = gitBranch;
  const turns = asNumber(obj.turns);
  if (turns !== undefined) meta.turns = turns;
  const errCount = asNumber(obj.tool_error_count) ?? asNumber(obj.toolErrorCount);
  if (errCount !== undefined) meta.toolErrorCount = errCount;
  const recovered = asNumber(obj.recovered_errors) ?? asNumber(obj.recoveredErrors);
  if (recovered !== undefined) meta.recoveredErrors = recovered;
  const sealedBlocks = asNumber(obj.sealed_thinking_blocks) ?? asNumber(obj.sealedThinkingBlocks);
  if (sealedBlocks !== undefined) meta.sealedThinkingBlocks = sealedBlocks;
  const sealedBytes = asNumber(obj.sealed_thinking_bytes) ?? asNumber(obj.sealedThinkingBytes);
  if (sealedBytes !== undefined) meta.sealedThinkingBytes = sealedBytes;
  return meta;
}

/**
 * Parse a single JSONL line from a CommonTraces / Hugging Face `agent-traces`
 * dataset. Returns null on blank lines, invalid JSON, or records without valid
 * messages.
 */
export function parseAgentTraceLine(raw: string): ParsedAgentTrace | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const obj = asRecord(parsed);
  if (!obj) return null;

  const rawMsgs = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.conversations)
      ? obj.conversations
      : null;
  if (!rawMsgs) return null;

  const messages = rawMsgs.map(parseMessage).filter((m): m is AgentTraceMessage => m !== null);
  if (messages.length === 0) return null;

  const traceId = asString(obj.trace_id) ?? asString(obj.id) ?? asString(obj.session_id) ?? 'trace-unknown';
  const schema = asString(obj.schema) ?? 'agent-traces/v1';
  const license = asString(obj.license) ?? null;
  const source = asString(obj.source) ?? asString(obj.harness) ?? 'agent-traces';
  const model = asString(obj.model) ?? null;
  const createdAt = asString(obj.created_at) ?? asString(obj.timestamp) ?? null;
  const metadata = parseMetadata(obj.metadata);

  return { traceId, schema, license, source, model, createdAt, messages, metadata };
}

function buildMessageBlocks(
  msg: AgentTraceMessage,
  toolNamesById: Map<string, string>,
): UnfirehoseContentBlock[] {
  if (msg.role === 'tool') {
    const toolCallId = msg.toolCallId ?? 'unknown';
    const toolName = msg.toolName ?? toolNamesById.get(toolCallId) ?? 'unknown';
    const block: UnfirehoseContentBlock = {
      type: 'tool-result',
      toolCallId,
      toolName,
      output: msg.content,
    };
    if (msg.isError !== undefined) block.isError = msg.isError;
    return [block];
  }

  const blocks: UnfirehoseContentBlock[] = [];
  if (msg.reasoning) blocks.push({ type: 'reasoning', text: msg.reasoning });
  if (msg.content) blocks.push({ type: 'text', text: msg.content });
  for (const call of msg.toolCalls ?? []) {
    toolNamesById.set(call.id, call.name);
    blocks.push({
      type: 'tool-call',
      toolCallId: call.id,
      toolName: call.name,
      input: call.arguments,
    });
  }
  return blocks;
}

/**
 * Convert a parsed `agent-traces` record into canonical `unfirehose/1.0`
 * session + message entries (read-only normalization).
 */
export function agentTraceToUnfirehoseEntries(trace: ParsedAgentTrace): UnfirehoseTraceEntry[] {
  const firstUser = trace.messages.find((m) => m.role === 'user' && m.content.trim().length > 0);
  const session: UnfirehoseSessionEntry = {
    $schema: 'unfirehose/1.0',
    type: 'session',
    id: trace.traceId,
    status: 'closed',
    harness: trace.source,
    messageCount: trace.messages.length,
  };
  if (trace.metadata.project) session.projectId = trace.metadata.project;
  if (trace.createdAt) session.createdAt = trace.createdAt;
  if (firstUser) session.firstPrompt = firstUser.content.slice(0, 500);
  if (trace.metadata.gitBranch) session.gitBranch = trace.metadata.gitBranch;

  const entries: UnfirehoseTraceEntry[] = [session];
  const toolNamesById = new Map<string, string>();
  let prevId: string | null = null;

  for (let i = 0; i < trace.messages.length; i++) {
    const msg = trace.messages[i];
    const id = `${trace.traceId}-m${i + 1}`;
    const entry: UnfirehoseMessageEntry = {
      $schema: 'unfirehose/1.0',
      type: 'message',
      id,
      sessionId: trace.traceId,
      parentId: prevId,
      role: msg.role,
      content: buildMessageBlocks(msg, toolNamesById),
      harness: trace.source,
    };
    const ts = msg.timestamp ?? trace.createdAt;
    if (ts) entry.timestamp = ts;
    const model = msg.model ?? (msg.role === 'assistant' ? trace.model : null);
    if (model) entry.model = model;
    entries.push(entry);
    prevId = id;
  }

  return entries;
}
