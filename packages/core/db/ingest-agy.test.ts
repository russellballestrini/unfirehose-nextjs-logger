import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cpSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, appendFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { createTestDb } from '../test/db-helper';
import { FIXTURES, CLAUDE_FIXTURE_SESSION, blockShape, claudeFixtureLines, sessionTexts, sessionTokens } from '../test/harness-shape';
import { classifyToolCall } from '../action-ledger';

let db = createTestDb();
vi.mock('./schema', () => ({ getDb: () => db, UNFIREHOSE_DIR: '/tmp/unfirehose-test' }));

const { ingestForeignSource } = await import('./ingest-foreign');
const { ingestJsonlLines } = await import('./ingest');

const SESSION = 'a4c8e210-1b2c-4d3e-8f9a-0123456789ab';
const REL = path.join(SESSION, '.system_generated', 'logs', 'transcript_full.jsonl');

function createSummariesDb(agyHome: string, rows: Array<{
  id: string; title?: string; ws?: string; parent?: string; agent?: string; depth?: number;
}>) {
  const sdb = new Database(path.join(agyHome, 'conversation_summaries.db'));
  sdb.exec(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY,
    title text NOT NULL DEFAULT "",
    workspace_uris text NOT NULL DEFAULT "[]",
    parent_conversation_id text NOT NULL DEFAULT "",
    agent_name text NOT NULL DEFAULT "",
    nesting_depth integer NOT NULL DEFAULT 0
  )`);
  const ins = sdb.prepare(
    `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    ins.run(r.id, r.title ?? '', r.ws ?? '[]', r.parent ?? '', r.agent ?? '', r.depth ?? 0);
  }
  sdb.close();
}

function agyHome(withDb = true) {
  const dir = mkdtempSync(path.join(tmpdir(), 'uf-agy-'));
  cpSync(path.join(FIXTURES, 'agy'), dir, { recursive: true });
  if (withDb) {
    createSummariesDb(dir, [
      { id: SESSION, title: 'Orders pagination', ws: '["file:///home/demo/git/demo-api"]' },
    ]);
  }
  const root = path.join(dir, 'brain');
  return { dir, root, file: path.join(root, REL) };
}

const source = (root: string) => ({ harness: 'agy', format: 'agy-transcript' as const, root });

beforeEach(() => { db = createTestDb(); });

describe('Antigravity CLI (agy) transcripts read in place', () => {
  it('land the same rows a Claude Code session of the same turn does', () => {
    ingestJsonlLines(db, claudeFixtureLines(), '-home-demo-git-demo-api', CLAUDE_FIXTURE_SESSION);
    const a = agyHome();
    try {
      const counts = ingestForeignSource(db, source(a.root));
      expect(counts).toMatchObject({ sessionsAdded: 1, projectsAdded: 1, filesScanned: 1 });
      expect(blockShape(db, SESSION)).toEqual(blockShape(db, CLAUDE_FIXTURE_SESSION));
      expect(sessionTexts(db, SESSION)).toEqual(sessionTexts(db, CLAUDE_FIXTURE_SESSION));
      expect(sessionTokens(db, SESSION)).toEqual(sessionTokens(db, CLAUDE_FIXTURE_SESSION));

      const session = db.prepare(`SELECT s.harness, s.created_at, s.cli_version, s.first_prompt, s.is_sidechain, p.name, p.path
                                    FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.session_uuid = ?`).get(SESSION);
      expect(session).toEqual({
        harness: 'agy', created_at: '2026-10-20T09:15:02Z', cli_version: 'agy',
        first_prompt: 'Add pagination to the /orders endpoint', is_sidechain: 0,
        name: 'agy:-home-demo-git-demo-api', path: '/home/demo/git/demo-api',
      });

      const models = db.prepare(`SELECT DISTINCT model, provider FROM messages m JOIN sessions s ON s.id = m.session_id
                                  WHERE s.session_uuid = ? AND m.type = 'assistant'`).all(SESSION);
      expect(models).toEqual([{ model: 'gemini-4-neon-high', provider: 'google' }]);

      // Decoded tool input classifies cleanly in the action ledger.
      const tc = db.prepare(`SELECT tool_name, tool_input FROM content_blocks WHERE block_type = 'tool-call' LIMIT 1`).get() as {
        tool_name: string; tool_input: string;
      };
      expect(classifyToolCall(tc.tool_name, tc.tool_input)).toMatchObject({
        kind: 'fs-read',
        command: 'grep -rn orders src/routes.ts',
      });
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('resumes incrementally from byte offset, waits out a partial line, and dedupes after a shrink', () => {
    const a = agyHome();
    try {
      const full = readFileSync(a.file, 'utf8');
      const lines = full.trim().split('\n');
      const cut = lines.slice(0, 2).join('\n').length + 1 + 15;
      writeFileSync(a.file, full.slice(0, cut));

      const first = ingestForeignSource(db, source(a.root));
      expect(first.messagesAdded).toBe(2);
      const offset = (db.prepare('SELECT byte_offset FROM ingest_offsets WHERE file_path = ?').get(a.file) as { byte_offset: number }).byte_offset;
      expect(full[offset - 1]).toBe('\n');
      expect(offset).toBeLessThan(cut);
      expect(ingestForeignSource(db, source(a.root)).messagesAdded).toBe(0);

      appendFileSync(a.file, full.slice(cut));
      const second = ingestForeignSource(db, source(a.root));
      expect(second.sessionsAdded).toBe(0);
      expect(second.messagesAdded).toBe(2);
      expect(sessionTokens(db, SESSION)).toEqual({ input: 2600, output: 140, cacheRead: 6200 });
      expect(ingestForeignSource(db, source(a.root)).filesScanned).toBe(0);

      // Simulate a compacted/rewritten smaller file: restarts at 0 without duplicating rows.
      writeFileSync(a.file, lines.slice(0, 2).join('\n') + '\n');
      const shrunk = ingestForeignSource(db, source(a.root));
      expect(shrunk.filesScanned).toBe(1);
      expect(shrunk.messagesAdded).toBe(0);
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('skips agy-proxy raw sessions, marks subagents as sidechains, and records checkpoint tokens', () => {
    const a = agyHome(false);
    try {
      const proxyRaw = '11111111-1111-4111-8111-111111111111';
      const proxyWs = '22222222-2222-4222-8222-222222222222';
      const subId = '33333333-3333-4333-8333-333333333333';

      for (const id of [proxyRaw, proxyWs, subId]) {
        const logDir = path.join(a.root, id, '.system_generated', 'logs');
        mkdirSync(logDir, { recursive: true });
        if (id === subId) {
          // Exercise fallback to transcript.jsonl when transcript_full.jsonl is absent, plus CHECKPOINT.
          writeFileSync(path.join(logDir, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-10-20T09:20:00Z', content: 'Audit routes' }),
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-20T09:20:05Z', model: 'gemini-4-neon-low', input_tokens: 500, cache_read_tokens: 1000, output_tokens: 40, content: 'Looks good.' }),
            JSON.stringify({ step_index: 2, type: 'CHECKPOINT', created_at: '2026-10-20T09:21:00Z', input_tokens: 200, cache_read_tokens: 5000, output_tokens: 100, content: '# Resuming' }),
          ].join('\n') + '\n');
        } else {
          writeFileSync(path.join(logDir, 'transcript_full.jsonl'), [
            JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-10-20T09:25:00Z', content: 'proxy call' }),
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-20T09:25:02Z', model: 'gemini-4-neon-high', input_tokens: 9999, cache_read_tokens: 0, output_tokens: 99, content: 'ok' }),
          ].join('\n') + '\n');
        }
      }

      createSummariesDb(a.dir, [
        { id: SESSION, title: 'Orders pagination', ws: '["file:///home/demo/git/demo-api"]' },
        { id: proxyRaw, agent: 'raw', ws: '["file:///home/demo/git/demo-api"]' },
        { id: proxyWs, agent: '', ws: '["file:///tmp/agy-proxy-ws-ypd3t39w"]' },
        { id: subId, agent: 'research', parent: SESSION, depth: 1, ws: '["file:///home/demo/git/demo-api"]' },
      ]);

      const counts = ingestForeignSource(db, source(a.root));
      expect(counts.sessionsAdded).toBe(2);
      const uuids = (db.prepare('SELECT session_uuid FROM sessions ORDER BY session_uuid').all() as Array<{ session_uuid: string }>).map((r) => r.session_uuid);
      expect(uuids).toEqual([subId, SESSION]);

      const sub = db.prepare('SELECT is_sidechain, delegated_from FROM sessions WHERE session_uuid = ?').get(subId);
      expect(sub).toEqual({ is_sidechain: 1, delegated_from: SESSION });
      // Both PLANNER_RESPONSE and CHECKPOINT tokens land under gemini-4-neon-low.
      expect(sessionTokens(db, subId)).toEqual({ input: 700, output: 140, cacheRead: 6000 });
      const cp = db.prepare(`SELECT model, subtype FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.session_uuid = ? AND m.subtype = 'checkpoint'`).get(subId);
      expect(cp).toEqual({ model: 'gemini-4-neon-low', subtype: 'checkpoint' });
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('still ingests transcripts when conversation_summaries.db is absent', () => {
    const a = agyHome(false);
    try {
      const counts = ingestForeignSource(db, source(a.root));
      expect(counts.sessionsAdded).toBe(1);
      const proj = db.prepare('SELECT name FROM projects LIMIT 1').get();
      expect(proj).toEqual({ name: 'agy:agy' });
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('fails closed when conversation_summaries.db exists but cannot be queried', () => {
    const a = agyHome(false);
    try {
      writeFileSync(path.join(a.dir, 'conversation_summaries.db'), 'not a sqlite db');
      const counts = ingestForeignSource(db, source(a.root));
      expect(counts.sessionsAdded).toBe(0);
      expect(counts.filesScanned).toBe(0);
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('waits a pass for a newly-touched transcript missing from an existing summaries DB', () => {
    const a = agyHome(false);
    try {
      createSummariesDb(a.dir, []);
      const now = Date.now();
      // Freshly written transcript with no summary row yet: wait out SETTLE_MS.
      expect(ingestForeignSource(db, source(a.root), { now }).sessionsAdded).toBe(0);
      // Once settled past SETTLE_MS, it ingests cleanly.
      expect(ingestForeignSource(db, source(a.root), { now: now + 60_000 }).sessionsAdded).toBe(1);
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('sanitizes PII in backfilled first_prompt, skips sidechain usage rollups, and recovers from corrupt reader_state', () => {
    const a = agyHome(false);
    try {
      const subId = '44444444-4444-4444-8444-444444444444';
      const logDir = path.join(a.root, subId, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      const transcript = path.join(logDir, 'transcript.jsonl');
      writeFileSync(transcript, [
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-10-20T09:20:00Z', model: 'gemini-4-neon-low', input_tokens: 500, output_tokens: 40, content: 'starting' }),
      ].join('\n') + '\n');
      createSummariesDb(a.dir, [
        { id: SESSION, title: 'Orders pagination', ws: '["file:///home/demo/git/demo-api"]' },
        { id: subId, agent: 'research', parent: SESSION, depth: 1, ws: '["file:///home/demo/git/demo-api"]' },
      ]);
      ingestForeignSource(db, source(a.root));
      // Sidechain session must not write usage_minutes rows for its own tokens.
      const subUsage = db.prepare('SELECT SUM(output_tokens) AS out FROM usage_minutes').get() as { out: number };
      expect(subUsage.out).toBe(140); // only main SESSION's 140 output tokens, not subId's 40
      // Corrupt reader_state on disk offset row, then append a user prompt containing an email.
      db.prepare("UPDATE ingest_offsets SET reader_state = '{bad json' WHERE file_path = ?").run(transcript);
      appendFileSync(transcript, JSON.stringify({
        step_index: 1, type: 'USER_INPUT', created_at: '2026-10-20T09:21:00Z', content: 'Contact alice@example.com about billing',
      }) + '\n');
      ingestForeignSource(db, source(a.root));
      const row = db.prepare('SELECT first_prompt FROM sessions WHERE session_uuid = ?').get(subId) as { first_prompt: string };
      expect(row.first_prompt).not.toContain('alice@example.com');
      expect(row.first_prompt).toContain('billing');
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });

  it('captures git_branch from workspace .git/HEAD and falls back to SYSTEM_MESSAGE for subagent first_prompt', () => {
    const a = agyHome(false);
    try {
      const repoDir = path.join(a.dir, 'repo');
      mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/parity\n');
      const subId = '55555555-5555-4555-8555-555555555555';
      const logDir = path.join(a.root, subId, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(path.join(logDir, 'transcript.jsonl'), [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-10-20T09:20:00Z',
          content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\nAudit agy parity in live stream.',
        }),
      ].join('\n') + '\n');
      createSummariesDb(a.dir, [
        { id: subId, agent: 'research', parent: SESSION, depth: 1, ws: JSON.stringify([`file://${repoDir}`]) },
      ]);
      ingestForeignSource(db, source(a.root));
      const row = db.prepare('SELECT git_branch, first_prompt FROM sessions WHERE session_uuid = ?').get(subId) as {
        git_branch: string | null;
        first_prompt: string | null;
      };
      expect(row.git_branch).toBe('feat/parity');
      expect(row.first_prompt).toContain('Audit agy parity in live stream.');
    } finally { rmSync(a.dir, { recursive: true, force: true }); }
  });
});
