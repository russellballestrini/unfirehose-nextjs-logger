import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type Database from 'better-sqlite3';
import { createTestDb } from '@unturf/unfirehose/test/db-helper';

let db: Database.Database;
vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));

import { GET } from './route';

function req(qs = ''): NextRequest {
  return new NextRequest(`http://localhost:3000/api/active-sessions${qs ? `?${qs}` : ''}`);
}

describe('GET /api/active-sessions', () => {
  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it('returns empty list and hasAnySessions=false on an empty database', async () => {
    const res = await GET(req('minutes=15'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ sessions: [], count: 0, hasAnySessions: false });
  });

  it('returns active sessions with token totals, reasoning counts, and sidechain filters', async () => {
    const now = new Date().toISOString();
    const pid = Number(
      db.prepare("INSERT INTO projects (name, display_name, path) VALUES ('p1', 'Proj 1', '/tmp/p1')").run().lastInsertRowid,
    );
    const s1 = Number(
      db.prepare(
        "INSERT INTO sessions (session_uuid, project_id, display_name, git_branch, is_sidechain, harness, created_at, status) VALUES ('uuid-1111-aaaa', ?, NULL, 'main', 0, 'claude-code', ?, 'active')",
      ).run(pid, now).lastInsertRowid,
    );
    const s2 = Number(
      db.prepare(
        "INSERT INTO sessions (session_uuid, project_id, first_prompt, is_sidechain, delegated_from, harness, created_at, status) VALUES ('uuid-2222-bbbb', ?, 'Subagent task', 1, 'uuid-1111-aaaa', 'agy', ?, 'active')",
      ).run(pid, now).lastInsertRowid,
    );

    const m1 = Number(
      db.prepare(
        "INSERT INTO messages (session_id, message_uuid, type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, timestamp) VALUES (?, 'm1', 'assistant', 'claude-opus-5-5', 100, 50, 900, 20, ?)",
      ).run(s1, now).lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO content_blocks (message_id, position, block_type, text_content) VALUES (?, 0, 'thinking', 'step by step'), (?, 1, 'thinking', '')",
    ).run(m1, m1);

    db.prepare(
      "INSERT INTO messages (session_id, message_uuid, type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, timestamp) VALUES (?, 'm2', 'assistant', 'gemini-4-neon-high', 200, 30, 0, 0, ?)",
    ).run(s2, now);

    const allBody = await (await GET(req('minutes=30&sidechain=all'))).json();
    expect(allBody.count).toBe(2);
    expect(allBody.hasAnySessions).toBe(true);

    const topBody = await (await GET(req('minutes=30&sidechain=false'))).json();
    expect(topBody.count).toBe(1);
    expect(topBody.sessions[0]).toMatchObject({
      sessionUuid: 'uuid-1111-aaaa',
      displayName: 'uuid-111',
      isSidechain: false,
      harness: 'claude-code',
      recentTokens: 1070,
      recentInput: 100,
      recentOutput: 50,
      recentCacheRead: 900,
      recentCacheWrite: 20,
      lastModel: 'claude-opus-5-5',
      reasoningCount: 2,
      readableReasoningCount: 1,
    });

    const subBody = await (await GET(req('minutes=30&sidechain=true'))).json();
    expect(subBody.count).toBe(1);
    expect(subBody.sessions[0]).toMatchObject({
      sessionUuid: 'uuid-2222-bbbb',
      displayName: 'Subagent task',
      isSidechain: true,
      delegatedFrom: 'uuid-1111-aaaa',
      harness: 'agy',
      recentTokens: 230,
    });
  });

  it('returns 500 if the database query throws', async () => {
    db.close();
    const res = await GET(req());
    expect(res.status).toBe(500);
    // Re-open so afterEach close is a clean no-op
    db = createTestDb();
  });
});
