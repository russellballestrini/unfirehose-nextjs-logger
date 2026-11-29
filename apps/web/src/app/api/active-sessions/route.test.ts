import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestDb, seedProject, seedSession, seedMessage } from '@unturf/unfirehose/test/db-helper';

const db = createTestDb();
vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));

const { GET } = await import('./route');

const req = (qs = '') => new NextRequest(new URL(`http://localhost:3000/api/active-sessions${qs}`));

beforeEach(() => {
  db.exec('DELETE FROM messages; DELETE FROM sessions; DELETE FROM projects;');
});

describe('GET /api/active-sessions', () => {
  it('returns active sessions within the requested minute window', async () => {
    const pid = seedProject(db, 'proj-active', 'Active');
    const sid = seedSession(db, pid, 'sess-1');
    seedMessage(db, sid, { timestamp: new Date().toISOString() });

    const res = await GET(req('?minutes=10'));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.count).toBe(1);
    expect(data.sessions[0].sessionUuid).toBe('sess-1');
  });

  it('clamps non-numeric and huge minutes values without throwing RangeError', async () => {
    for (const qs of ['?minutes=abc', '?minutes=999999999999999', '?minutes=-5']) {
      const res = await GET(req(qs));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(Array.isArray(data.sessions)).toBe(true);
    }
  });
});
