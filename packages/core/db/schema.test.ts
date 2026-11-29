import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createTestDb } from '../test/db-helper';

describe('schema migration', () => {
  it('creates all expected tables', () => {
    const db = createTestDb();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all() as { name: string }[];
    const names = tables.map((t) => t.name);

    expect(names).toContain('projects');
    expect(names).toContain('sessions');
    expect(names).toContain('messages');
    expect(names).toContain('content_blocks');
    expect(names).toContain('usage_minutes');
    expect(names).toContain('alerts');
    expect(names).toContain('alert_thresholds');
    expect(names).toContain('ingest_offsets');
    db.close();
  });

  it('creates expected indexes', () => {
    const db = createTestDb();
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name"
    ).all() as { name: string }[];
    const names = indexes.map((i) => i.name);

    expect(names).toContain('idx_messages_session');
    expect(names).toContain('idx_messages_timestamp');
    expect(names).toContain('idx_messages_type');
    expect(names).toContain('idx_messages_model');
    expect(names).toContain('idx_content_blocks_message');
    expect(names).toContain('idx_content_blocks_type');
    expect(names).toContain('idx_usage_minutes_minute');
    expect(names).toContain('idx_alerts_triggered');
    expect(names).toContain('idx_sessions_project');
    expect(names).toContain('idx_messages_uuid_unique');
    db.close();
  });

  it('seeds 11 default alert thresholds', () => {
    const db = createTestDb();
    const count = db.prepare('SELECT COUNT(*) as c FROM alert_thresholds').get() as { c: number };
    expect(count.c).toBe(11);
    db.close();
  });

  it('migration is idempotent (running DDL twice does not error)', () => {
    const db = createTestDb();
    // Run the same DDL again — should not throw
    expect(() => {
      db.exec('CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, path TEXT, first_seen TEXT NOT NULL DEFAULT (datetime(\'now\')))');
    }).not.toThrow();
    db.close();
  });

  it('enforces foreign key constraints', () => {
    const db = createTestDb();
    // Inserting a session with a non-existent project_id should fail
    expect(() => {
      db.prepare('INSERT INTO sessions (session_uuid, project_id) VALUES (?, ?)').run('test', 9999);
    }).toThrow();
    db.close();
  });

  it('enforces unique constraint on messages.message_uuid', () => {
    const db = createTestDb();
    // Setup: project + session
    db.prepare('INSERT INTO projects (name, display_name) VALUES (?, ?)').run('p', 'p');
    db.prepare('INSERT INTO sessions (session_uuid, project_id) VALUES (?, ?)').run('s', 1);
    // First insert
    db.prepare('INSERT INTO messages (session_id, message_uuid, type) VALUES (?, ?, ?)').run(1, 'uuid-1', 'user');
    // Duplicate uuid should fail with INSERT (not INSERT OR IGNORE)
    expect(() => {
      db.prepare('INSERT INTO messages (session_id, message_uuid, type) VALUES (?, ?, ?)').run(1, 'uuid-1', 'user');
    }).toThrow();
    db.close();
  });

  it('allows null message_uuid (no unique constraint on null)', () => {
    const db = createTestDb();
    db.prepare('INSERT INTO projects (name, display_name) VALUES (?, ?)').run('p', 'p');
    db.prepare('INSERT INTO sessions (session_uuid, project_id) VALUES (?, ?)').run('s', 1);
    // Multiple null uuids should be fine
    db.prepare('INSERT INTO messages (session_id, message_uuid, type) VALUES (?, ?, ?)').run(1, null, 'user');
    db.prepare('INSERT INTO messages (session_id, message_uuid, type) VALUES (?, ?, ?)').run(1, null, 'user');
    const count = db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number };
    expect(count.c).toBe(2);
    db.close();
  });

  it('projects table has correct columns', () => {
    const db = createTestDb();
    const cols = db.prepare("PRAGMA table_info('projects')").all() as { name: string }[];
    const names = cols.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['id', 'name', 'display_name', 'path', 'first_seen']));
    db.close();
  });

  it('messages table has token columns', () => {
    const db = createTestDb();
    const cols = db.prepare("PRAGMA table_info('messages')").all() as { name: string }[];
    const names = cols.map((c) => c.name);
    expect(names).toContain('input_tokens');
    expect(names).toContain('output_tokens');
    expect(names).toContain('cache_read_tokens');
    expect(names).toContain('cache_creation_tokens');
    db.close();
  });

  it('enforces 0o700 on UNFIREHOSE_DIR and 0o600 on DB_PATH and triage.jsonl', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'uf-perms-'));
    const dataDir = path.join(base, 'data');
    const dbPath = path.join(dataDir, 'unfirehose.db');
    const prevDir = process.env.UNFIREHOSE_DIR;
    const prevDb = process.env.UNFIREHOSE_DB_PATH;
    process.env.UNFIREHOSE_DIR = dataDir;
    process.env.UNFIREHOSE_DB_PATH = dbPath;
    vi.resetModules();
    let db: { close(): void; pragma(sql: string, opts?: { simple?: boolean }): unknown } | null = null;
    try {
      const schemaMod = await import('./schema');
      db = schemaMod.getDb();
      expect(db.pragma('busy_timeout', { simple: true })).toBe(10_000);
      expect(statSync(dataDir).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);

      const triageMod = await import('./triage');
      triageMod.recordTriage('demo', 'item-1', 'completed');
      expect(statSync(triageMod.TRIAGE_FILE_PATH).mode & 0o777).toBe(0o600);
      triageMod.recordTriageBatch([{ project: 'demo', content: 'item-2', status: 'deleted' }]);
      expect(statSync(triageMod.TRIAGE_FILE_PATH).mode & 0o777).toBe(0o600);
    } finally {
      db?.close();
      if (prevDir === undefined) delete process.env.UNFIREHOSE_DIR; else process.env.UNFIREHOSE_DIR = prevDir;
      if (prevDb === undefined) delete process.env.UNFIREHOSE_DB_PATH; else process.env.UNFIREHOSE_DB_PATH = prevDb;
      vi.resetModules();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
