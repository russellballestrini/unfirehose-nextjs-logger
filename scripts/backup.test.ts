import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { migrate } from '@unturf/unfirehose/db/migrate';
import {
  runBackup, formatBackupTimestamp, parseBackupArgs, LAST_BACKUP_FILE, LAST_BACKUP_SETTING,
} from './backup';
import {
  runRestore, validateArchiveEntries, parseRestoreArgs,
} from './restore';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'unfirehose-backup-test-'));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function createSeededDataDir(name = 'data') {
  const dataDir = path.join(tmpRoot, name);
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'unfirehose.db');
  const db = new Database(dbPath);
  try {
    migrate(db);
    db.pragma('user_version = 42');
    db.prepare("INSERT INTO projects (name, display_name, path) VALUES ('-home-fox-git-demo', 'demo', '/home/fox/git/demo')").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('display_currency', 'EUR')").run();
    db.prepare("INSERT INTO alert_delivery_rules (name, destination, config, enabled) VALUES ('ops-hook', 'webhook', '{\"url\":\"https://example.invalid/hook\"}', 1)").run();
  } finally {
    db.close();
  }
  const attDir = path.join(dataDir, 'attachments');
  mkdirSync(path.join(attDir, 'sub'), { recursive: true });
  writeFileSync(path.join(attDir, 'abc123'), 'attachment-one-bytes');
  writeFileSync(path.join(attDir, 'sub', 'def456'), 'nested-attachment-bytes');
  return { dataDir, dbPath, attDir };
}

describe('backup and restore round-trip', () => {
  it('backs up SQLite, settings, alert destinations and attachments, then restores after wipe/modification', async () => {
    const { dataDir, dbPath, attDir } = createSeededDataDir('src');
    const fixedNow = new Date('2026-11-30T15:04:05Z');
    const logs: string[] = [];

    const res = await runBackup({ dataDir, dbPath, now: fixedNow, log: (l) => logs.push(l) });
    expect(existsSync(res.archivePath)).toBe(true);
    expect(path.basename(res.archivePath)).toBe('unfirehose-backup-2026-11-30-150405.tar.gz');
    expect(res.bytes).toBeGreaterThan(0);
    expect(res.manifest).toEqual({
      version: 1,
      createdAt: '2026-11-30T15:04:05.000Z',
      schemaVersion: 42,
      files: ['unfirehose.db', 'attachments/abc123', 'attachments/sub/def456', 'manifest.json'],
    });

    // Backup recorded last_backup_at in DB settings and last-backup.json.
    const meta = JSON.parse(readFileSync(path.join(dataDir, LAST_BACKUP_FILE), 'utf8'));
    expect(meta.lastBackupAt).toBe('2026-11-30T15:04:05.000Z');
    const dbCheck = new Database(dbPath, { readonly: true });
    try {
      const row = dbCheck.prepare('SELECT value FROM settings WHERE key = ?').get(LAST_BACKUP_SETTING) as { value: string };
      expect(row.value).toBe('2026-11-30T15:04:05.000Z');
    } finally {
      dbCheck.close();
    }

    // Mutate DB and wipe attachments in place.
    const dbMut = new Database(dbPath);
    try {
      dbMut.prepare('DELETE FROM projects').run();
      dbMut.prepare("UPDATE settings SET value = 'USD' WHERE key = 'display_currency'").run();
      dbMut.prepare('DELETE FROM alert_delivery_rules').run();
    } finally {
      dbMut.close();
    }
    rmSync(attDir, { recursive: true, force: true });

    // Dry-run validates without mutating anything.
    const dry = runRestore({ from: res.archivePath, dataDir, dbPath, dryRun: true, log: () => {} });
    expect(dry.dryRun).toBe(true);
    expect(dry.attachmentsRestored).toBe(2);
    expect(dry.backupOfExistingDb).toBeNull();
    expect(existsSync(attDir)).toBe(false);

    // Real restore backs up the existing DB, swaps in the restored DB, and restores attachments.
    const restored = runRestore({
      from: res.archivePath,
      dataDir,
      dbPath,
      now: new Date('2026-11-30T16:00:00Z'),
      log: () => {},
    });
    expect(restored.dryRun).toBe(false);
    expect(restored.attachmentsRestored).toBe(2);
    expect(restored.backupOfExistingDb).toBe(`${dbPath}.pre-restore-2026-11-30-160000`);
    expect(existsSync(restored.backupOfExistingDb!)).toBe(true);

    // Verify restored DB contents and attachments.
    const dbAfter = new Database(dbPath, { readonly: true });
    try {
      const projects = dbAfter.prepare('SELECT display_name FROM projects').all() as Array<{ display_name: string }>;
      expect(projects.map((p) => p.display_name)).toEqual(['demo']);
      const cur = dbAfter.prepare("SELECT value FROM settings WHERE key = 'display_currency'").get() as { value: string };
      expect(cur.value).toBe('EUR');
      const alerts = dbAfter.prepare('SELECT name, destination, config FROM alert_delivery_rules').all() as Array<{ name: string; destination: string; config: string }>;
      expect(alerts).toEqual([{ name: 'ops-hook', destination: 'webhook', config: '{"url":"https://example.invalid/hook"}' }]);
    } finally {
      dbAfter.close();
    }
    expect(readFileSync(path.join(attDir, 'abc123'), 'utf8')).toBe('attachment-one-bytes');
    expect(readFileSync(path.join(attDir, 'sub', 'def456'), 'utf8')).toBe('nested-attachment-bytes');
  });

  it('restores cleanly onto a brand-new empty data directory and supports --out directory/file', async () => {
    const { dataDir, dbPath } = createSeededDataDir('origin');
    const customOutDir = path.join(tmpRoot, 'exports');
    mkdirSync(customOutDir, { recursive: true });
    const res = await runBackup({ dataDir, dbPath, outPath: customOutDir, log: () => {} });
    expect(path.dirname(res.archivePath)).toBe(customOutDir);

    const freshDir = path.join(tmpRoot, 'new-machine');
    const restored = runRestore({ from: res.archivePath, dataDir: freshDir, log: () => {} });
    expect(restored.backupOfExistingDb).toBeNull();
    expect(existsSync(path.join(freshDir, 'unfirehose.db'))).toBe(true);
    expect(readFileSync(path.join(freshDir, 'attachments', 'abc123'), 'utf8')).toBe('attachment-one-bytes');
  });
});

describe('Tar-Slip and integrity guards', () => {
  it('rejects traversal, absolute paths, Windows paths, symlinks, hardlinks, and empty archives', () => {
    expect(() => validateArchiveEntries([])).toThrow(/empty/);
    expect(() => validateArchiveEntries([{ type: '-', name: '../escape.txt' }])).toThrow(/traversal/);
    expect(() => validateArchiveEntries([{ type: '-', name: 'attachments/../../etc/passwd' }])).toThrow(/traversal/);
    expect(() => validateArchiveEntries([{ type: '-', name: '/etc/passwd' }])).toThrow(/absolute/);
    expect(() => validateArchiveEntries([{ type: '-', name: 'C:\\Windows\\win.ini' }])).toThrow(/absolute/);
    expect(() => validateArchiveEntries([{ type: 'l', name: 'attachments/link' }])).toThrow(/unsafe archive entry type/);
    expect(() => validateArchiveEntries([{ type: 'h', name: 'attachments/hardlink' }])).toThrow(/unsafe archive entry type/);
    expect(() => validateArchiveEntries([{ type: '-', name: 'unfirehose.db' }, { type: 'd', name: 'attachments/' }])).not.toThrow();
  });

  it('rejects a real tar.gz containing a path-traversal entry before extracting', () => {
    const evilArchive = path.join(tmpRoot, 'tar-slip.tar.gz');
    execFileSync('python3', [
      '-c',
      `import io, sys, tarfile
with tarfile.open(sys.argv[1], 'w:gz') as tf:
    data = b'pwned'
    info = tarfile.TarInfo(name='../escaped.txt')
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))`,
      evilArchive,
    ]);
    const targetDir = path.join(tmpRoot, 'safe-target');
    expect(() => runRestore({ from: evilArchive, dataDir: targetDir, log: () => {} })).toThrow(/traversal/);
    expect(existsSync(path.join(tmpRoot, 'escaped.txt'))).toBe(false);
  });

  it('rejects a real tar.gz containing a symlink', () => {
    const stage = path.join(tmpRoot, 'sym-stage');
    mkdirSync(stage, { recursive: true });
    symlinkSync('/etc/passwd', path.join(stage, 'evil-link'));
    const symArchive = path.join(tmpRoot, 'symlink.tar.gz');
    execFileSync('tar', ['-czf', symArchive, '-C', stage, 'evil-link']);
    const targetDir = path.join(tmpRoot, 'sym-target');
    expect(() => runRestore({ from: symArchive, dataDir: targetDir, log: () => {} })).toThrow(/unsafe archive entry type/);
  });

  it('rejects a corrupt SQLite database and leaves an existing database untouched', () => {
    const { dataDir, dbPath } = createSeededDataDir('existing');
    const stage = path.join(tmpRoot, 'bad-stage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(path.join(stage, 'unfirehose.db'), 'not a valid sqlite database file at all');
    const badArchive = path.join(tmpRoot, 'corrupt.tar.gz');
    execFileSync('tar', ['-czf', badArchive, '-C', stage, 'unfirehose.db']);

    expect(() => runRestore({ from: badArchive, dataDir, dbPath, log: () => {} })).toThrow();

    // Existing DB still intact and readable.
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT display_name FROM projects').get() as { display_name: string };
      expect(row.display_name).toBe('demo');
    } finally {
      db.close();
    }
  });
});

describe('CLI helpers', () => {
  it('formats UTC backup timestamps and parses backup/restore flags', () => {
    expect(formatBackupTimestamp(new Date('2026-01-09T02:03:04Z'))).toBe('2026-01-09-020304');
    expect(parseBackupArgs(['--out', '/tmp/a.tar.gz', '--data-dir', '/tmp/d', '--db', '/tmp/d/x.db'])).toEqual({
      outPath: '/tmp/a.tar.gz', dataDir: '/tmp/d', dbPath: '/tmp/d/x.db',
    });
    expect(parseRestoreArgs(['--from', '/tmp/a.tar.gz', '--data-dir', '/tmp/d', '--dry-run'])).toEqual({
      from: '/tmp/a.tar.gz', dataDir: '/tmp/d', dbPath: undefined, dryRun: true,
    });
    expect(() => parseRestoreArgs([])).toThrow(/--from/);
  });
});
