import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  createTestDb,
  seedProject,
  seedSession,
  seedMessage,
  seedContentBlock,
} from '@unturf/unfirehose/test/db-helper';
import { drainLedger } from '@unturf/unfirehose/db/action-ledger';

const db = createTestDb();
vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));
const { GET, escapeLikePattern, makeSnippet } = await import('./route');

const req = (qs = '') => new NextRequest(new URL(`http://localhost:3000/api/search${qs}`));

beforeEach(() => {
  db.exec(`
    DELETE FROM action_ledger;
    DELETE FROM content_blocks;
    DELETE FROM messages;
    DELETE FROM todos;
    DELETE FROM sessions;
    DELETE FROM projects;
    DELETE FROM mesh_node_facts;
    DELETE FROM settings WHERE key LIKE 'action_ledger_%';
  `);

  const pAlpha = seedProject(db, '-home-fox-git-alpha', 'alpha');
  const pBeta = seedProject(db, '-home-fox-git-beta', 'beta_100%');
  db.prepare(`UPDATE projects SET path = ? WHERE id = ?`).run('/home/fox/git/alpha', pAlpha);

  const s1 = seedSession(db, pAlpha, 'sess-alpha-1');
  db.prepare(`UPDATE sessions SET display_name = ?, first_prompt = ?, git_branch = ?, harness = ?, updated_at = ? WHERE id = ?`)
    .run('Refactor auth middleware', 'Please refactor auth', 'feat/auth', 'claude-code', '2026-11-29T12:00:00Z', s1);

  const s2 = seedSession(db, pBeta, 'sess-beta-2');
  db.prepare(`UPDATE sessions SET first_prompt = ?, updated_at = ? WHERE id = ?`)
    .run('Investigate 100% disk alert', '2026-11-30T10:00:00Z', s2);

  // Messages: normal text, thinking block, and tool call for action_ledger
  const m1 = seedMessage(db, s1, { uuid: 'm-1', type: 'assistant', timestamp: '2026-11-29T12:01:00Z' });
  seedContentBlock(db, m1, { blockType: 'thinking', textContent: 'We should inspect the quantum scheduler before changing locks.' });
  seedContentBlock(db, m1, { blockType: 'text', textContent: 'Updated the authentication middleware cleanly.' });

  const m2 = seedMessage(db, s1, { uuid: 'm-2', type: 'assistant', timestamp: '2026-11-29T12:02:00Z' });
  seedContentBlock(db, m2, {
    blockType: 'tool-call',
    toolName: 'Bash',
    toolInput: JSON.stringify({ command: 'git push --force origin main' }),
    toolUseId: 'toolu_force_1',
  });
  drainLedger(db);

  // Mesh nodes
  db.prepare(`INSERT INTO mesh_node_facts (hostname, facts, ssh_alias, observed_at) VALUES (?, ?, ?, ?)`)
    .run('guile.foxhop.net', '{"gpu":"RTX 4090"}', 'guile', '2026-11-30T11:00:00Z');
  db.prepare(`INSERT INTO mesh_node_facts (hostname, facts, ssh_alias, observed_at) VALUES (?, ?, ?, ?)`)
    .run('cammy.foxhop.net', '{"gpu":"RTX 3090"}', null, '2026-11-30T09:00:00Z');

  // Todos (open and completed)
  db.prepare(`INSERT INTO todos (project_id, content, status, updated_at) VALUES (?, ?, ?, ?)`)
    .run(pAlpha, 'Add keyboard navigation to command palette', 'pending', '2026-11-30T08:00:00Z');
  db.prepare(`INSERT INTO todos (project_id, content, status, updated_at) VALUES (?, ?, ?, ?)`)
    .run(pAlpha, 'Already shipped palette task', 'completed', '2026-11-30T09:00:00Z');
});

describe('search helpers', () => {
  it('escapes SQL LIKE metacharacters safely', () => {
    expect(escapeLikePattern('100%_\\test')).toBe('%100\\%\\_\\\\test%');
  });

  it('builds a snippet centered around a match', () => {
    const long = `${'a'.repeat(80)} quantum scheduler ${'b'.repeat(80)}`;
    const snippet = makeSnippet(long, 'quantum', 50);
    expect(snippet).toContain('quantum');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });
});

describe('GET /api/search', () => {
  it('returns recent projects, sessions, nodes, open todos, and actions when query is empty', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(data.query).toBe('');
    expect(data.limit).toBe(5);
    expect(data.groups.projects).toHaveLength(2);
    expect(data.groups.sessions).toHaveLength(2);
    expect(data.groups.sessions[0].id).toBe('session:sess-beta-2');
    expect(data.groups.nodes).toHaveLength(2);
    expect(data.groups.nodes[0]).toMatchObject({
      title: 'guile.foxhop.net',
      href: '/permacomputer/guile',
    });
    // Completed todo excluded
    expect(data.groups.todos).toHaveLength(1);
    expect(data.groups.todos[0].title).toContain('keyboard navigation');
    expect(data.groups.actions).toHaveLength(1);
    expect(data.groups.actions[0].href).toBe('/projects/-home-fox-git-alpha/sess-alpha-1#tool-toolu_force_1');
    // Messages skipped when query is empty
    expect(data.groups.messages).toEqual([]);
  });

  it('searches across projects, sessions, nodes, open todos, actions, and thinking/text messages', async () => {
    const projRes = await (await GET(req('?q=alpha'))).json();
    expect(projRes.groups.projects).toHaveLength(1);
    expect(projRes.groups.projects[0].href).toBe('/projects/-home-fox-git-alpha');
    expect(projRes.groups.sessions).toHaveLength(1);

    const nodeRes = await (await GET(req('?q=4090'))).json();
    expect(nodeRes.groups.nodes).toHaveLength(1);
    expect(nodeRes.groups.nodes[0].title).toBe('guile.foxhop.net');

    const todoRes = await (await GET(req('?q=palette'))).json();
    expect(todoRes.groups.todos).toHaveLength(1);
    expect(todoRes.groups.todos[0].meta).toBe('pending');

    const actionRes = await (await GET(req('?q=force'))).json();
    expect(actionRes.groups.actions).toHaveLength(1);
    expect(actionRes.groups.actions[0].meta).toContain('force-push');

    const thinkingRes = await (await GET(req('?q=quantum'))).json();
    expect(thinkingRes.groups.messages).toHaveLength(1);
    expect(thinkingRes.groups.messages[0]).toMatchObject({
      meta: 'thinking',
      href: '/projects/-home-fox-git-alpha/sess-alpha-1',
    });
    expect(thinkingRes.groups.messages[0].title).toContain('quantum scheduler');
  });

  it('escapes LIKE wildcards so searching for "100%" only matches literal 100%', async () => {
    const data = await (await GET(req('?q=100%25'))).json();
    expect(data.groups.projects.map((p: { title: string }) => p.title)).toEqual(['beta_100%']);
    expect(data.groups.sessions.map((s: { id: string }) => s.id)).toEqual(['session:sess-beta-2']);
  });

  it('bounds limit to [1, 20] and skips message scan for single-char queries', async () => {
    const clamped = await (await GET(req('?limit=999'))).json();
    expect(clamped.limit).toBe(20);

    const one = await (await GET(req('?q=a&limit=1'))).json();
    expect(one.limit).toBe(1);
    expect(one.groups.projects.length).toBeLessThanOrEqual(1);
    expect(one.groups.messages).toEqual([]);
  });
});
