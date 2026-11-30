import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createTestDb } from './test/db-helper';
import {
  parseProxyEvent,
  proxyEventToMessage,
  normalizeProxyEntry,
  proxyNodeEndpoint,
  parseProxyTimeMs,
  type ProxyRequestEvent,
} from './proxy-adapter';
import { ingestForeignSource } from './db/ingest-foreign';

const FIXTURE_EVENTS: ProxyRequestEvent[] = [
  {
    id: 'req-owner-1',
    lane: 'owner',
    keyId: 'fox-main',
    model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
    node: '4090-ai.foxhop.net',
    start: '2026-10-26T12:00:00.000Z',
    firstTokenAt: '2026-10-26T12:00:00.500Z',
    end: '2026-10-26T12:00:05.500Z',
    promptTokens: 4000,
    generatedTokens: 350,
    cacheHits: 3200,
    finishReason: 'stop',
    status: 200,
  },
  {
    id: 'req-keyed-2',
    lane: 'keyed',
    keyId: 'portal-alpha',
    model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
    node: '4090-ai.foxhop.net',
    start: '2026-10-26T12:00:01.000Z',
    firstTokenAt: '2026-10-26T12:00:01.200Z',
    end: '2026-10-26T12:00:04.200Z',
    promptTokens: 1500,
    generatedTokens: 210,
    cacheHits: 500,
    finishReason: 'stop',
    status: 200,
  },
  {
    id: 'req-anon-3',
    lane: 'anonymous',
    keyId: null,
    model: 'solidrust/Hermes-3-Llama-3.1-8B-AWQ',
    node: '3090-ai.foxhop.net',
    start: '2026-10-26T12:00:02.000Z',
    firstTokenAt: null,
    end: '2026-10-26T12:00:02.150Z',
    promptTokens: 600,
    generatedTokens: 0,
    cacheHits: 0,
    finishReason: 'error',
    status: 429,
  },
];

describe('proxy-adapter', () => {
  it('parses camelCase and snake_case proxy request events and clamps cacheHits <= promptTokens', () => {
    const snake = parseProxyEvent({
      request_id: 'req-snake-1',
      lane: 'keyed',
      key_id: 'k-99',
      model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
      node: '4090-ai.foxhop.net',
      started_at: '2026-10-26T12:00:00.000Z',
      first_token_at: '2026-10-26T12:00:00.250Z',
      ended_at: '2026-10-26T12:00:02.250Z',
      prompt_tokens: 1000,
      generated_tokens: 140,
      cache_hits: 1500, // clamped to promptTokens
      finish_reason: 'stop',
      status: 200,
    });
    expect(snake).toEqual({
      id: 'req-snake-1',
      lane: 'keyed',
      keyId: 'k-99',
      model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
      node: '4090-ai.foxhop.net',
      start: '2026-10-26T12:00:00.000Z',
      firstTokenAt: '2026-10-26T12:00:00.250Z',
      end: '2026-10-26T12:00:02.250Z',
      promptTokens: 1000,
      generatedTokens: 140,
      cacheHits: 1000,
      finishReason: 'stop',
      status: 200,
    });

    // Anonymous lane always forces keyId to null.
    const anon = parseProxyEvent({ ...FIXTURE_EVENTS[2], keyId: 'ignored' });
    expect(anon?.keyId).toBeNull();
  });

  it('rejects malformed events (bad lane, missing fields, end < start, negative tokens)', () => {
    expect(parseProxyEvent(null)).toBeNull();
    expect(parseProxyEvent({ ...FIXTURE_EVENTS[0], lane: 'bogus' })).toBeNull();
    expect(parseProxyEvent({ ...FIXTURE_EVENTS[0], id: '' })).toBeNull();
    expect(parseProxyEvent({ ...FIXTURE_EVENTS[0], end: '2026-10-26T11:59:59.000Z' })).toBeNull();
    expect(parseProxyEvent({ ...FIXTURE_EVENTS[0], promptTokens: -5 })).toBeNull();
    expect(parseProxyEvent({ ...FIXTURE_EVENTS[0], firstTokenAt: 'not-a-date' })).toBeNull();
  });

  it('parses epoch seconds, epoch ms, and ISO strings', () => {
    expect(parseProxyTimeMs(1761480000)).toBe(1761480000000);
    expect(parseProxyTimeMs(1761480000500)).toBe(1761480000500);
    expect(parseProxyTimeMs('2026-10-26T12:00:00Z')).toBe(Date.parse('2026-10-26T12:00:00Z'));
    expect(parseProxyTimeMs(-1)).toBeNull();
  });

  it('normalizes proxy events into canonical unfirehose/1.0 messages under harness proxy', () => {
    const msg = proxyEventToMessage(FIXTURE_EVENTS[0]);
    expect(msg).toMatchObject({
      $schema: 'unfirehose/1.0',
      type: 'message',
      role: 'assistant',
      id: 'proxy:req-owner-1',
      sessionId: 'proxy-owner-fox-main-2026-10-26',
      timestamp: '2026-10-26T12:00:05.500Z',
      model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
      provider: 'proxy',
      endpoint: 'http://4090-ai.foxhop.net/v1',
      harness: 'proxy',
      durationMs: 5500,
      usage: {
        inputTokens: 800,
        outputTokens: 350,
        inputTokenDetails: { cacheReadTokens: 3200, cacheWriteTokens: 0 },
      },
      proxy: {
        id: 'req-owner-1',
        lane: 'owner',
        keyId: 'fox-main',
        node: '4090-ai.foxhop.net',
        ttftMs: 500,
        decodeMs: 5000,
        status: 200,
        finishReason: 'stop',
      },
    });
    expect(normalizeProxyEntry({ bad: true })).toBeNull();
    expect(proxyNodeEndpoint('https://ai.foxhop.net/v1')).toBe('https://ai.foxhop.net/v1');
    expect(proxyNodeEndpoint('4090-ai.foxhop.net', 'https://ai.foxhop.net/v1')).toBe('https://ai.foxhop.net/v1');
  });
});

describe('ingestForeignSource for proxy harness', () => {
  let db = createTestDb();
  beforeEach(() => { db = createTestDb(); });

  it('ingests proxy JSONL into messages and proxy_request_energy and resumes incrementally', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'uf-proxy-'));
    try {
      const sub = path.join(root, '2026', '10');
      mkdirSync(sub, { recursive: true });
      const file = path.join(sub, 'events.jsonl');
      writeFileSync(file, FIXTURE_EVENTS.slice(0, 2).map((e) => JSON.stringify(e)).join('\n') + '\n');

      const src = { harness: 'proxy', format: 'proxy-events' as const, root };
      const first = ingestForeignSource(db, src);
      expect(first).toMatchObject({ filesScanned: 1, sessionsAdded: 2, messagesAdded: 2 });

      const msgs = db.prepare(`
        SELECT m.message_uuid, m.model, m.provider, m.endpoint, m.input_tokens, m.output_tokens, m.cache_read_tokens, s.harness
          FROM messages m JOIN sessions s ON s.id = m.session_id
         ORDER BY m.message_uuid
      `).all();
      expect(msgs).toEqual([
        {
          message_uuid: 'proxy:req-keyed-2',
          model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
          provider: 'proxy',
          endpoint: 'http://4090-ai.foxhop.net/v1',
          input_tokens: 1000,
          output_tokens: 210,
          cache_read_tokens: 500,
          harness: 'proxy',
        },
        {
          message_uuid: 'proxy:req-owner-1',
          model: 'Lorbus/Qwen3.6-27B-int4-AutoRound',
          provider: 'proxy',
          endpoint: 'http://4090-ai.foxhop.net/v1',
          input_tokens: 800,
          output_tokens: 350,
          cache_read_tokens: 3200,
          harness: 'proxy',
        },
      ]);

      // Raw timing rows are persisted in proxy_request_energy.
      const timingRows = db.prepare('SELECT request_id, lane, key_id, node FROM proxy_request_energy ORDER BY request_id').all();
      expect(timingRows).toEqual([
        { request_id: 'req-keyed-2', lane: 'keyed', key_id: 'portal-alpha', node: '4090-ai.foxhop.net' },
        { request_id: 'req-owner-1', lane: 'owner', key_id: 'fox-main', node: '4090-ai.foxhop.net' },
      ]);

      // Re-running with no new bytes is a no-op; appending the 3rd event adds only 1 message.
      expect(ingestForeignSource(db, src).filesScanned).toBe(0);
      appendFileSync(file, JSON.stringify(FIXTURE_EVENTS[2]) + '\n');
      const second = ingestForeignSource(db, src);
      expect(second).toMatchObject({ filesScanned: 1, sessionsAdded: 1, messagesAdded: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM proxy_request_energy').get()).toEqual({ n: 3 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
