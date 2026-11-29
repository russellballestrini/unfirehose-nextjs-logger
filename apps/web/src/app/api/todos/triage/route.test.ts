import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb, seedProject, seedSession, seedTodo } from '@unturf/unfirehose/test/db-helper';

let db = createTestDb();
vi.mock('@unturf/unfirehose/db/schema', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getDb: () => db,
}));

const { GET } = await import('./route');

const get = (query = '') =>
  GET({ nextUrl: { searchParams: new URLSearchParams(query) } } as never);

describe('GET /api/todos/triage', () => {
  let projectId: number;

  beforeEach(() => {
    db = createTestDb();
    projectId = seedProject(db, '-home-fox-git-demo', 'demo');
  });

  it('returns 400 when project query param is missing', async () => {
    const res = await get();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'project param required' });
  });

  it('groups todos by session, includes orphans, sorts stalest first, and truncates long prompts', async () => {
    const oldSessionId = seedSession(db, projectId, 'sess-old');
    db.prepare('UPDATE sessions SET first_prompt = ?, created_at = ?, updated_at = ? WHERE id = ?')
      .run('A'.repeat(400), '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', oldSessionId);

    const recentSessionId = seedSession(db, projectId, 'sess-recent');
    db.prepare('UPDATE sessions SET first_prompt = ?, created_at = ?, updated_at = ? WHERE id = ?')
      .run('Recent mission', '2026-11-28T00:00:00Z', '2026-11-29T00:00:00Z', recentSessionId);

    seedTodo(db, projectId, 'Orphan task', { status: 'pending' });
    const oldTodo1 = seedTodo(db, projectId, 'Old task 1', {
      status: 'pending',
      sessionId: oldSessionId,
      blockedBy: JSON.stringify([99]),
    });
    seedTodo(db, projectId, 'Old task 2', {
      status: 'in_progress',
      sessionId: oldSessionId,
    });
    seedTodo(db, projectId, 'Recent task', {
      status: 'pending',
      sessionId: recentSessionId,
    });
    seedTodo(db, projectId, 'Already done', {
      status: 'completed',
      sessionId: recentSessionId,
    });

    const res = await get('project=-home-fox-git-demo');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.project).toBe('-home-fox-git-demo');
    expect(body.sessionCount).toBe(3);
    expect(body.todoCount).toBe(4);

    // Orphan has staleDays=999, so it sorts first, followed by oldSession, then recentSession
    expect(body.sessions[0].sessionUuid).toBeNull();
    expect(body.sessions[0].staleDays).toBe(999);
    expect(body.sessions[0].firstPrompt).toBeNull();
    expect(body.sessions[0].todos[0].blockedBy).toEqual([]);

    expect(body.sessions[1].sessionUuid).toBe('sess-old');
    expect(body.sessions[1].firstPrompt).toHaveLength(300);
    expect(body.sessions[1].todos).toHaveLength(2);
    const blockedTodo = body.sessions[1].todos.find((t: { id: number }) => t.id === oldTodo1);
    expect(blockedTodo.blockedBy).toEqual([99]);

    expect(body.sessions[2].sessionUuid).toBe('sess-recent');
    expect(body.sessions[2].todos).toHaveLength(1);
  });

  it('respects custom status filter and limit parameter', async () => {
    const s1 = seedSession(db, projectId, 's1');
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00Z', s1);
    const s2 = seedSession(db, projectId, 's2');
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run('2026-11-29T00:00:00Z', s2);

    seedTodo(db, projectId, 'Done 1', { status: 'completed', sessionId: s1 });
    seedTodo(db, projectId, 'Done 2', { status: 'completed', sessionId: s2 });
    seedTodo(db, projectId, 'Pending 1', { status: 'pending', sessionId: s2 });

    const res = await get('project=-home-fox-git-demo&status=completed&limit=1');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.todoCount).toBe(2);
    expect(body.sessionCount).toBe(1);
    expect(body.sessions[0].sessionUuid).toBe('s1');
  });

  it('returns 500 when the database query fails', async () => {
    db.prepare('DROP TABLE todos').run();
    const res = await get('project=-home-fox-git-demo');
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/no such table/i);
  });
});
