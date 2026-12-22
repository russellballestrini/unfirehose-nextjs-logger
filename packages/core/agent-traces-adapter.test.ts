import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import Ajv2020 from 'ajv/dist/2020';
import {
  parseAgentTraceLine,
  agentTraceToUnfirehoseEntries,
} from './agent-traces-adapter';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaDir = path.resolve(__dirname, '../schema/json-schema');

function loadSchema(name: string) {
  return JSON.parse(readFileSync(path.join(schemaDir, name), 'utf8'));
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addFormat('date-time', true);
ajv.addSchema(loadSchema('content-block.json'), 'content-block.json');
ajv.addSchema(loadSchema('usage.json'), 'usage.json');
const validateSession = ajv.compile(loadSchema('session.json'));
const validateMessage = ajv.compile(loadSchema('message.json'));

describe('parseAgentTraceLine', () => {
  it('returns null for blank lines, malformed JSON, or objects without messages', () => {
    expect(parseAgentTraceLine('')).toBeNull();
    expect(parseAgentTraceLine('   \n')).toBeNull();
    expect(parseAgentTraceLine('{bad json')).toBeNull();
    expect(parseAgentTraceLine('[]')).toBeNull();
    expect(parseAgentTraceLine(JSON.stringify({ trace_id: 'empty' }))).toBeNull();
    expect(parseAgentTraceLine(JSON.stringify({ messages: [] }))).toBeNull();
    expect(parseAgentTraceLine(JSON.stringify({ messages: [{ role: 'alien', content: 'hi' }] }))).toBeNull();
  });

  it('parses an agent-traces/v1 line with tool calls, tool results, reasoning, and metadata', () => {
    const raw = JSON.stringify({
      trace_id: 'trace-001',
      schema: 'agent-traces/v1',
      license: 'cc0-1.0',
      source: 'claude-code',
      model: 'claude-sonnet-4-6',
      created_at: '2026-10-20T10:00:00.000Z',
      messages: [
        { role: 'user', content: 'Fix the failing test' },
        {
          role: 'assistant',
          content: 'Checking the test file first.',
          reasoning_content: 'Read test file before editing.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'Read', arguments: '{"file_path":"src/app.test.ts"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'expect(1).toBe(2)' },
        { role: 'assistant', content: 'Fixed the assertion.' },
      ],
      metadata: {
        project: 'demo-app',
        git_branch: 'fix/tests',
        turns: 1,
        tool_error_count: 0,
        recovered_errors: 0,
        sealed_thinking_blocks: 1,
        sealed_thinking_bytes: 32,
      },
    });

    const parsed = parseAgentTraceLine(raw);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      traceId: 'trace-001',
      schema: 'agent-traces/v1',
      license: 'cc0-1.0',
      source: 'claude-code',
      model: 'claude-sonnet-4-6',
      createdAt: '2026-10-20T10:00:00.000Z',
      metadata: {
        project: 'demo-app',
        gitBranch: 'fix/tests',
        turns: 1,
        toolErrorCount: 0,
        recoveredErrors: 0,
        sealedThinkingBlocks: 1,
        sealedThinkingBytes: 32,
      },
    });
    expect(parsed!.messages).toHaveLength(4);
    expect(parsed!.messages[1]).toMatchObject({
      role: 'assistant',
      reasoning: 'Read test file before editing.',
      toolCalls: [{ id: 'call_1', name: 'Read', arguments: { file_path: 'src/app.test.ts' } }],
    });
  });

  it('handles ShareGPT/conversations variants and malformed tool arguments gracefully', () => {
    const raw = JSON.stringify({
      id: 'conv-42',
      harness: 'opencode',
      timestamp: '2026-10-21T08:00:00.000Z',
      conversations: [
        { from: 'human', value: 'List files' },
        {
          from: 'gpt',
          value: [{ text: 'Running ls' }],
          toolCalls: [{ id: 'tc1', name: 'Bash', arguments: 'not-valid-json' }],
        },
        { from: 'tool', toolCallId: 'tc1', output: 'exit 1', isError: true },
      ],
    });

    const parsed = parseAgentTraceLine(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.traceId).toBe('conv-42');
    expect(parsed!.source).toBe('opencode');
    expect(parsed!.messages[0]).toEqual({ role: 'user', content: 'List files' });
    expect(parsed!.messages[1].toolCalls?.[0]).toEqual({
      id: 'tc1',
      name: 'Bash',
      arguments: { raw: 'not-valid-json' },
    });
    expect(parsed!.messages[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'tc1',
      content: 'exit 1',
      isError: true,
    });
  });
});

describe('agentTraceToUnfirehoseEntries', () => {
  it('emits valid unfirehose/1.0 session and message entries conforming to JSON Schema', () => {
    const trace = parseAgentTraceLine(JSON.stringify({
      trace_id: 'hf-trace-99',
      schema: 'agent-traces/v1',
      license: 'cc0-1.0',
      source: 'codex',
      model: 'gpt-5-codex',
      created_at: '2026-10-22T15:30:00.000Z',
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Add a healthcheck endpoint' },
        {
          role: 'assistant',
          content: 'Inspecting server.ts',
          reasoning_content: 'Check existing routes first.',
          tool_calls: [
            {
              id: 'call_abc',
              type: 'function',
              function: { name: 'Read', arguments: '{"path":"server.ts"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_abc', content: 'app.get("/ok", ...)', is_error: false },
        { role: 'assistant', content: 'Added GET /healthz.' },
      ],
      metadata: {
        project: 'api-service',
        git_branch: 'feat/healthz',
      },
    }))!;

    const entries = agentTraceToUnfirehoseEntries(trace);
    expect(entries).toHaveLength(6); // 1 session + 5 messages

    const session = entries[0];
    expect(session.type).toBe('session');
    expect(validateSession(session), JSON.stringify(validateSession.errors)).toBe(true);
    expect(session).toMatchObject({
      $schema: 'unfirehose/1.0',
      type: 'session',
      id: 'hf-trace-99',
      projectId: 'api-service',
      gitBranch: 'feat/healthz',
      harness: 'codex',
      firstPrompt: 'Add a healthcheck endpoint',
      messageCount: 5,
    });

    const messages = entries.slice(1);
    for (const msg of messages) {
      expect(msg.type).toBe('message');
      expect(validateMessage(msg), JSON.stringify(validateMessage.errors)).toBe(true);
    }

    // Parent linkage forms a linear chain
    expect(messages[0]).toMatchObject({ id: 'hf-trace-99-m1', parentId: null, role: 'system' });
    expect(messages[1]).toMatchObject({ id: 'hf-trace-99-m2', parentId: 'hf-trace-99-m1', role: 'user' });
    expect(messages[2]).toMatchObject({
      id: 'hf-trace-99-m3',
      parentId: 'hf-trace-99-m2',
      role: 'assistant',
      model: 'gpt-5-codex',
      content: [
        { type: 'reasoning', text: 'Check existing routes first.' },
        { type: 'text', text: 'Inspecting server.ts' },
        { type: 'tool-call', toolCallId: 'call_abc', toolName: 'Read', input: { path: 'server.ts' } },
      ],
    });
    // Tool result resolves toolName from the prior tool-call
    expect(messages[3]).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_abc',
          toolName: 'Read',
          output: 'app.get("/ok", ...)',
          isError: false,
        },
      ],
    });
  });
});
