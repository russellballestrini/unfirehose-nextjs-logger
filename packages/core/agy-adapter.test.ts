import { describe, it, expect } from 'vitest';
import {
  agyUsage,
  decodeAgyToolArgs,
  inferAgyProvider,
  isAgyProxySession,
  normalizeAgyEntry,
  parseAgyWorkspaceUri,
  stripAgyUserWrapper,
  type AgyState,
} from './agy-adapter';

const CTX = { sessionId: 'conv-1', cwd: '/home/demo/git/demo-api' };

describe('agy-adapter helpers', () => {
  it('identifies agy-proxy sessions by agentName or tmp workspace prefix', () => {
    expect(isAgyProxySession(null)).toBe(false);
    expect(isAgyProxySession(undefined)).toBe(false);
    expect(isAgyProxySession({ agentName: null, cwd: '/home/fox/git/repo' })).toBe(false);
    expect(isAgyProxySession({ agentName: 'self', cwd: '/home/fox/git/repo' })).toBe(false);
    expect(isAgyProxySession({ agentName: 'raw', cwd: '/home/fox/git/repo' })).toBe(true);
    expect(isAgyProxySession({ agentName: null, cwd: '/tmp/agy-proxy-ws-ypd3t39w' })).toBe(true);
  });

  it('parses workspace_uris JSON arrays and bare paths', () => {
    expect(parseAgyWorkspaceUri('["file:///home/fox/git/demo"]')).toBe('/home/fox/git/demo');
    expect(parseAgyWorkspaceUri('["file:///home/fox/my%20repo"]')).toBe('/home/fox/my repo');
    expect(parseAgyWorkspaceUri('"/home/fox/git/direct"')).toBe('/home/fox/git/direct');
    expect(parseAgyWorkspaceUri('/home/fox/git/plain')).toBe('/home/fox/git/plain');
    expect(parseAgyWorkspaceUri('["https://example.com"]')).toBeNull();
    expect(parseAgyWorkspaceUri('["file://[bad"]')).toBeNull();
    expect(parseAgyWorkspaceUri('[]')).toBeNull();
    expect(parseAgyWorkspaceUri('')).toBeNull();
    expect(parseAgyWorkspaceUri(null)).toBeNull();
  });

  it('strips <USER_REQUEST> envelopes and preserves plain prompts and inner closing tags', () => {
    expect(stripAgyUserWrapper('<USER_REQUEST>\nFix the build\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>')).toBe('Fix the build');
    expect(stripAgyUserWrapper('  plain question  ')).toBe('plain question');
    expect(stripAgyUserWrapper(
      '<USER_REQUEST>\nPlease fix prompts containing </USER_REQUEST> literally\n</USER_REQUEST>\n'
      + '<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>cfg</USER_SETTINGS_CHANGE>',
    )).toBe('Please fix prompts containing </USER_REQUEST> literally');
    expect(stripAgyUserWrapper(
      '<USER_REQUEST>\nQuoted <ADDITIONAL_METADATA>sample</ADDITIONAL_METADATA> stays\n</USER_REQUEST>\n'
      + '<USER_SETTINGS_CHANGE>s</USER_SETTINGS_CHANGE>\n<ADDITIONAL_METADATA>real</ADDITIONAL_METADATA>',
    )).toBe('Quoted <ADDITIONAL_METADATA>sample</ADDITIONAL_METADATA> stays');
  });

  it('decodes JSON-encoded string values in tool_calls args and blocks prototype keys', () => {
    expect(decodeAgyToolArgs({
      CommandLine: '"ls -la"',
      WaitMsBeforeAsync: '5000',
      Flag: 'true',
      Raw: 'not-json',
      AlreadyNum: 42,
    })).toEqual({
      CommandLine: 'ls -la',
      WaitMsBeforeAsync: 5000,
      Flag: true,
      Raw: 'not-json',
      AlreadyNum: 42,
    });
    const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","Safe":"\\"ok\\""}');
    const decoded = decodeAgyToolArgs(malicious);
    expect(decoded).toEqual({ Safe: 'ok' });
    expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(decoded, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(decoded, 'prototype')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(decodeAgyToolArgs(null)).toEqual({});
    expect(decodeAgyToolArgs(['a'])).toEqual({});
  });

  it('infers cloud provider from model family', () => {
    expect(inferAgyProvider('gemini-4-neon-high')).toBe('google');
    expect(inferAgyProvider('claude-opus-5')).toBe('anthropic');
    expect(inferAgyProvider('gpt-5-codex')).toBe('openai');
    expect(inferAgyProvider('o3-mini')).toBe('openai');
    expect(inferAgyProvider('custom-local')).toBeUndefined();
    expect(inferAgyProvider(null)).toBeUndefined();
  });

  it('extracts non-cached input, output, cache read and optional cache write tokens', () => {
    expect(agyUsage({ input_tokens: 100, output_tokens: 20, cache_read_tokens: 500 })).toEqual({
      inputTokens: 100, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 500, cacheWriteTokens: 0 },
    });
    expect(agyUsage({ input_tokens: 10, cache_creation_tokens: 40 })).toEqual({
      inputTokens: 10, outputTokens: 0, inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 40 },
    });
    expect(agyUsage({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 })).toBeUndefined();
    expect(agyUsage(null)).toBeUndefined();
  });
});

describe('normalizeAgyEntry', () => {
  it('maps USER_INPUT, PLANNER_RESPONSE, GENERIC tool result, CHECKPOINT, SYSTEM_MESSAGE and ERROR_MESSAGE', () => {
    const state: AgyState = {};

    const u = normalizeAgyEntry({
      step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T10:00:00Z',
      content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
    }, state, CTX);
    expect(u).toMatchObject({
      role: 'user', id: 'agy:conv-1:0', harness: 'agy', cwd: CTX.cwd,
      content: [{ type: 'text', text: 'Hello' }],
    });

    const a = normalizeAgyEntry({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-29T10:00:02Z',
      model: 'gemini-4-neon-high', input_tokens: 300, cache_read_tokens: 1000, output_tokens: 50,
      thinking: 'Plan it.', content: 'Running ls.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }],
    }, state, { ...CTX, sidechain: true });
    expect(a).toMatchObject({
      role: 'assistant', id: 'agy:conv-1:1', model: 'gemini-4-neon-high', provider: 'google', sidechain: true,
      usage: { inputTokens: 300, outputTokens: 50, inputTokenDetails: { cacheReadTokens: 1000, cacheWriteTokens: 0 } },
      content: [
        { type: 'reasoning', text: 'Plan it.' },
        { type: 'text', text: 'Running ls.' },
        { type: 'tool-call', toolCallId: 'agy:conv-1:1:tc:0', toolName: 'run_command', input: { CommandLine: 'ls' } },
      ],
    });
    expect(state.model).toBe('gemini-4-neon-high');
    expect(state.pendingTools).toEqual([{ toolCallId: 'agy:conv-1:1:tc:0', toolName: 'run_command' }]);

    const tr = normalizeAgyEntry({
      step_index: 2, type: 'GENERIC', status: 'INVALID', error: 'bad flag', created_at: '2026-11-29T10:00:03Z',
    }, state, CTX);
    expect(tr).toMatchObject({
      role: 'user', id: 'agy:conv-1:2',
      content: [{ type: 'tool-result', toolCallId: 'agy:conv-1:1:tc:0', toolName: 'run_command', output: 'bad flag', isError: true }],
    });
    expect(state.pendingTools).toEqual([]);

    const cp = normalizeAgyEntry({
      step_index: 3, type: 'CHECKPOINT', created_at: '2026-11-29T10:01:00Z',
      input_tokens: 400, cache_read_tokens: 500000, output_tokens: 5000, content: '# Resuming from a compaction',
    }, state, CTX);
    expect(cp).toMatchObject({
      role: 'system', subtype: 'checkpoint', model: 'gemini-4-neon-high', provider: 'google',
      usage: { inputTokens: 400, outputTokens: 5000, inputTokenDetails: { cacheReadTokens: 500000, cacheWriteTokens: 0 } },
      content: [{ type: 'text', text: '# Resuming from a compaction' }],
    });

    const sys = normalizeAgyEntry({
      step_index: 4, type: 'SYSTEM_MESSAGE', created_at: '2026-11-29T10:02:00Z', content: 'System notice',
    }, state, CTX);
    expect(sys).toMatchObject({ role: 'system', subtype: 'system', content: [{ type: 'text', text: 'System notice' }] });

    const err = normalizeAgyEntry({
      step_index: 5, type: 'ERROR_MESSAGE', created_at: '2026-11-29T10:02:05Z', error: 'HTTP 503', content: '',
    }, state, CTX);
    expect(err).toMatchObject({ role: 'system', subtype: 'error', content: [{ type: 'text', text: 'HTTP 503' }] });
  });

  it('handles empty, orphan, malformed and offset-fallback steps cleanly', () => {
    const state: AgyState = {};
    expect(normalizeAgyEntry(null, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'UNKNOWN' }, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'USER_INPUT', content: '   ' }, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'PLANNER_RESPONSE' }, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'GENERIC', status: 'DONE', content: '' }, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'CHECKPOINT', content: '' }, state, CTX)).toBeNull();
    expect(normalizeAgyEntry({ type: 'SYSTEM_MESSAGE', content: '' }, state, CTX)).toBeNull();

    // Offset fallback when step_index is absent, and orphan GENERIC fallback id
    const orphan = normalizeAgyEntry({ type: 'GENERIC', status: 'DONE', content: 'bg output' }, state, { ...CTX, offset: 42 });
    expect(orphan).toMatchObject({
      id: 'agy:conv-1:42',
      content: [{ type: 'tool-result', toolCallId: 'agy:conv-1:42:tr', toolName: 'tool', output: 'bg output', isError: false }],
    });

    // Pending tool queue stays bounded even across a burst of unmatched calls
    const manyCalls = Array.from({ length: 70 }, (_, i) => ({ name: i === 0 ? '' : `t${i}` }));
    normalizeAgyEntry({ step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: manyCalls }, state, CTX);
    expect(state.pendingTools?.length).toBe(64);
  });

  it('resets pendingTools on USER_INPUT and before new PLANNER_RESPONSE tool calls', () => {
    const state: AgyState = {};
    // Turn 1 issues a tool call that is interrupted (never emits GENERIC)
    normalizeAgyEntry({
      step_index: 0, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'old_tool', args: {} }],
    }, state, CTX);
    expect(state.pendingTools).toEqual([{ toolCallId: 'agy:conv-1:0:tc:0', toolName: 'old_tool' }]);

    // New USER_INPUT clears stale pending tool calls
    normalizeAgyEntry({ step_index: 1, type: 'USER_INPUT', content: 'next turn' }, state, CTX);
    expect(state.pendingTools).toEqual([]);

    // Interrupted PLANNER_RESPONSE followed directly by another PLANNER_RESPONSE resets before pushing
    normalizeAgyEntry({
      step_index: 2, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'stale_tool', args: {} }],
    }, state, CTX);
    normalizeAgyEntry({
      step_index: 3, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'fresh_tool', args: {} }],
    }, state, CTX);
    const res = normalizeAgyEntry({
      step_index: 4, type: 'GENERIC', status: 'DONE', content: 'ok',
    }, state, CTX);
    expect(res).toMatchObject({
      content: [{ type: 'tool-result', toolCallId: 'agy:conv-1:3:tc:0', toolName: 'fresh_tool', output: 'ok' }],
    });
  });
});
