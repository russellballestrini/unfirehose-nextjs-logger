import { describe, it, expect } from 'vitest';
import { foldGeminiRecording, geminiRecordToMessages, geminiUsage } from './gemini-adapter';

describe('foldGeminiRecording', () => {
  it('folds $patch updates, removeIds, orderIds, $rewindTo, $set, and inline messages', () => {
    const jsonl = [
      JSON.stringify({
        sessionId: 's-1',
        messages: [
          { id: 'm1', type: 'user', content: 'first' },
          { id: 'm2', type: 'gemini', content: 'draft', toolCalls: [{ id: 'tc1', name: 'bash', args: {} }] },
          { id: 'm3', type: 'user', content: 'drop me' },
        ],
      }),
      JSON.stringify({
        $patch: {
          updates: [{ id: 'm2', content: 'final', toolCalls: [{ id: 'tc1', result: [{ functionResponse: { response: { error: 'boom' } } }] }] }],
          removeIds: ['m3'],
          orderIds: ['m2', 'm1'],
        },
      }),
      JSON.stringify({ id: 'm4', type: 'info', content: [{ text: 'note' }] }),
      JSON.stringify({ $rewindTo: 'm4' }),
      JSON.stringify({ $rewindTo: 'missing-id' }),
      JSON.stringify({
        $set: {
          summary: 'Reset history',
          messages: [
            { id: 'r1', type: 'user', content: ['hi', { text: 'there' }] },
            { id: 'r2', type: 'warning', content: { text: 'careful' } },
          ],
        },
      }),
      'not-json',
      '123',
    ].join('\n');

    const folded = foldGeminiRecording(jsonl);
    expect(folded).toMatchObject({ sessionId: 's-1', summary: 'Reset history' });
    expect(folded?.messages.map((m) => m.id)).toEqual(['r1', 'r2']);
    expect(foldGeminiRecording('{"noSession":true}')).toBeNull();
  });

  it('maps info/warning/error, thought parts, and non-string tool responses', () => {
    const ctx = { sessionId: 's-1', cwd: '/tmp/repo' };
    const msgs = geminiRecordToMessages({
      id: 'g1', type: 'gemini', timestamp: '2026-10-20T09:00:00Z', model: 'gemini-2.5-pro',
      content: [{ text: 'think', thought: true }, { text: 'answer' }],
      toolCalls: [
        { id: 't1', name: 'fn', status: 'error', result: [{ functionResponse: { response: { code: 500 } } }, { text: 'extra' }] },
      ],
      tokens: { input: 100, tool: 20, cached: 50, output: 10, thoughts: 5 },
    }, ctx);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].content.map((b) => b.type)).toEqual(['reasoning', 'text', 'tool-call']);
    expect(msgs[0].usage).toEqual({
      inputTokens: 70, outputTokens: 15,
      inputTokenDetails: { cacheReadTokens: 50, cacheWriteTokens: 0 },
      outputTokenDetails: { reasoningTokens: 5 },
    });
    expect(msgs[1].content[0]).toMatchObject({ type: 'tool-result', isError: true, output: '{"code":500}\nextra' });

    const sys = geminiRecordToMessages({ id: 'w1', type: 'warning', content: 'heads up' }, ctx);
    expect(sys).toMatchObject([{ role: 'system', subtype: 'warning', content: [{ type: 'text', text: 'heads up' }] }]);
    expect(geminiRecordToMessages({ id: 'x1', type: 'unknown', content: 'x' }, ctx)).toEqual([]);
    expect(geminiUsage(null)).toBeUndefined();
    expect(geminiUsage({ input: 0, output: 0, cached: 0 })).toBeUndefined();
  });
});
