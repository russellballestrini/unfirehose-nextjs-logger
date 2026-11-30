/**
 * `make backup`: online consistent SQLite backup + attachments + manifest
 * into a single dated `.tar.gz` archive (ticket 4012 item 6).
 *
 * Uses better-sqlite3's online backup API (`db.backup`) so it is safe to run
 * beside an active worker without stopping ingestion. Settings and alert
 * destinations live inside SQLite and travel with the database snapshot;
 * content-addressed todo attachments (`<dataDir>/attachments/`) are copied
 * alongside it when present.
 *
 *   make backup
 *   make backup OUT=/path/to/archive.tar.gz
 *   npx tsx scripts/backup.ts --data-dir ~/.unfirehose --out /mnt/nas/backups
 */
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { UNFIREHOSE_DIR } from '@unturf/unfirehose/db/data-dir';

export const BACKUP_PREFIX = 'unfirehose-backup-';
export const BACKUP_EXT = '.tar.gz';
export const LAST_BACKUP_SETTING = 'last_backup_at';
export const LAST_BACKUP_FILE = 'last-backup.json';

export interface BackupManifest {
  version: 1;
  createdAt: string;
  schemaVersion: number;
  files: string[];
}

export interface BackupOptions {
  dataDir?: string;
  dbPath?: string;
  outPath?: string;
  now?: Date;
  log?: (line: string) => void;
}

export interface BackupResult {
  archivePath: string;
  manifest: BackupManifest;
  bytes: number;
}

/** UTC timestamp suitable for a backup archive filename: YYYY-MM-DD-HHMMSS. */
export function formatBackupTimestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function resolveArchivePath(dataDir: string, outPath: string | undefined, now: Date): string {
  const filename = `${BACKUP_PREFIX}${formatBackupTimestamp(now)}${BACKUP_EXT}`;
  if (!outPath) return path.join(dataDir, 'backups', filename);
  const resolved = path.resolve(outPath);
  if (outPath.endsWith(path.sep) || (existsSync(resolved) && statSync(resolved).isDirectory())) {
    return path.join(resolved, filename);
  }
  return resolved;
}

/** Recursively copy regular files from `srcDir` into `dstDir`, returning archive-relative paths. */
function copyRegularTree(srcDir: string, dstDir: string, relPrefix: string, files: string[]): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(srcDir).sort()) {
    const src = path.join(srcDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    const dst = path.join(dstDir, name);
    const rel = `${relPrefix}/${name}`;
    if (st.isDirectory()) {
      copyRegularTree(src, dst, rel, files);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      files.push(rel);
    }
  }
}

function recordLastBackup(db: Database.Database, dataDir: string, createdAt: string, archivePath: string): void {
  const hasSettings = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'",
  ).get();
  if (hasSettings) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(LAST_BACKUP_SETTING, createdAt);
  }
  const metaPath = path.join(dataDir, LAST_BACKUP_FILE);
  writeFileSync(metaPath, JSON.stringify({ lastBackupAt: createdAt, archive: archivePath }, null, 2) + '\n', { mode: 0o600 });
}

export async function runBackup(opts: BackupOptions = {}): Promise<BackupResult> {
  const log = opts.log ?? console.log;
  const now = opts.now ?? new Date();
  const createdAt = now.toISOString();
  const dataDir = path.resolve(opts.dataDir ?? UNFIREHOSE_DIR);
  const dbPath = path.resolve(opts.dbPath ?? process.env.UNFIREHOSE_DB_PATH ?? path.join(dataDir, 'unfirehose.db'));

  if (!existsSync(dbPath)) {
    throw new Error(`database not found at ${dbPath}`);
  }

  const archivePath = resolveArchivePath(dataDir, opts.outPath, now);
  mkdirSync(path.dirname(archivePath), { recursive: true, mode: 0o700 });

  const stageDir = mkdtempSync(path.join(os.tmpdir(), 'unfirehose-backup-'));
  const tmpArchive = `${archivePath}.tmp-${process.pid}`;
  try {
    const db = new Database(dbPath);
    let schemaVersion = 0;
    try {
      db.pragma('busy_timeout = 10000');
      const uv = db.pragma('user_version', { simple: true });
      if (typeof uv === 'number') schemaVersion = uv;
      recordLastBackup(db, dataDir, createdAt, archivePath);
      await db.backup(path.join(stageDir, 'unfirehose.db'));
    } finally {
      db.close();
    }

    const files: string[] = ['unfirehose.db'];
    const topEntries: string[] = ['unfirehose.db', 'manifest.json'];
    const attachmentsDir = path.join(dataDir, 'attachments');
    if (existsSync(attachmentsDir) && statSync(attachmentsDir).isDirectory()) {
      copyRegularTree(attachmentsDir, path.join(stageDir, 'attachments'), 'attachments', files);
      topEntries.push('attachments');
    }

    const manifest: BackupManifest = {
      version: 1,
      createdAt,
      schemaVersion,
      files: [...files, 'manifest.json'],
    };
    writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    execFileSync('tar', ['-czf', tmpArchive, '-C', stageDir, ...topEntries]);
    chmodSync(tmpArchive, 0o600);
    renameSync(tmpArchive, archivePath);

    const bytes = statSync(archivePath).size;
    log(`backup written: ${archivePath} (${bytes} bytes, ${files.length} data file(s))`);
    return { archivePath, manifest, bytes };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    if (existsSync(tmpArchive)) rmSync(tmpArchive, { force: true });
  }
}

export function parseBackupArgs(argv: string[]): BackupOptions {
  const opts: BackupOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) opts.outPath = argv[++i];
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.dbPath = argv[++i];
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runBackup(parseBackupArgs(process.argv.slice(2))).catch((e) => {
    console.error('backup failed:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
