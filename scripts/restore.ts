/**
 * `make restore`: validate and restore an unfirehose backup archive
 * (ticket 4012 item 6).
 *
 * Defends against Tar-Slip (rejects `..`, absolute paths, symlinks, hardlinks,
 * and special files before extraction), extracts into a staging directory,
 * checks SQLite integrity with `PRAGMA quick_check`, backs up any existing
 * database before swapping into place, and restores attachments.
 *
 *   make restore FROM=/path/to/unfirehose-backup-2026-11-30-120000.tar.gz
 *   make restore FROM=... DRY_RUN=1
 *   npx tsx scripts/restore.ts --from <archive> --data-dir <dir> [--dry-run]
 */
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmSync, statSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { UNFIREHOSE_DIR } from '@unturf/unfirehose/db/data-dir';
import { formatBackupTimestamp, type BackupManifest } from './backup';

export interface ArchiveEntry {
  /** First character from `tar -tv` mode string: '-' file, 'd' dir, 'l' symlink, 'h' hardlink, etc. */
  type: string;
  name: string;
}

export interface RestoreOptions {
  from: string;
  dataDir?: string;
  dbPath?: string;
  dryRun?: boolean;
  now?: Date;
  log?: (line: string) => void;
}

export interface RestoreResult {
  archivePath: string;
  manifest: BackupManifest | null;
  dbPath: string;
  attachmentsRestored: number;
  backupOfExistingDb: string | null;
  dryRun: boolean;
}

const ALLOWED_TYPES = new Set(['-', 'd']);

/** Validate a single archive entry path against Tar-Slip and unsafe file types. */
export function validateArchiveEntry(entry: ArchiveEntry): void {
  if (!ALLOWED_TYPES.has(entry.type)) {
    throw new Error(`unsafe archive entry type "${entry.type}" for "${entry.name}" (links and special files are rejected)`);
  }
  const name = entry.name;
  if (!name || name.includes('\0')) {
    throw new Error(`invalid archive entry name: "${name}"`);
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`unsafe absolute path in archive: "${name}"`);
  }
  const segments = name.split(/[/\\]+/);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`unsafe path traversal in archive: "${name}"`);
  }
}

/** Validate every entry in a tar archive before extracting anything. */
export function validateArchiveEntries(entries: ArchiveEntry[]): void {
  if (entries.length === 0) throw new Error('archive is empty');
  for (const entry of entries) validateArchiveEntry(entry);
}

function listArchiveEntries(archivePath: string): ArchiveEntry[] {
  const names = execFileSync('tar', ['-tPzf', archivePath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
  const verbose = execFileSync('tar', ['-tvPzf', archivePath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((l) => l.length > 0);

  if (names.length !== verbose.length) {
    throw new Error(`archive listing mismatch (${names.length} names vs ${verbose.length} verbose entries)`);
  }
  return names.map((name, idx) => ({ type: verbose[idx][0] ?? '?', name }));
}

/** Belt-and-suspenders check on extracted staging directory: no symlinks anywhere. */
function assertNoSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`symlink found after extraction: ${name}`);
    }
    if (st.isDirectory()) assertNoSymlinks(full);
  }
}

function verifySqliteQuickCheck(dbFile: string): void {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma('quick_check') as Array<{ quick_check: string }>;
    const ok = rows.length === 1 && rows[0]?.quick_check === 'ok';
    if (!ok) {
      const detail = rows.map((r) => r.quick_check).join('; ') || 'no result';
      throw new Error(`SQLite quick_check failed: ${detail}`);
    }
  } finally {
    db.close();
  }
}

function countFiles(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) n += countFiles(full);
    else if (st.isFile()) n++;
  }
  return n;
}

function copyTree(srcDir: string, dstDir: string): number {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  let count = 0;
  for (const name of readdirSync(srcDir)) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    const st = lstatSync(src);
    if (st.isDirectory()) {
      count += copyTree(src, dst);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      count++;
    }
  }
  return count;
}

function readManifest(stageDir: string): BackupManifest | null {
  const manifestPath = path.join(stageDir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  } catch {
    throw new Error('corrupt manifest.json in backup archive');
  }
}

function swapDatabaseIntoPlace(stagedDb: string, dbPath: string, now: Date): string | null {
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  let backupOfExistingDb: string | null = null;
  if (existsSync(dbPath)) {
    backupOfExistingDb = `${dbPath}.pre-restore-${formatBackupTimestamp(now)}`;
    copyFileSync(dbPath, backupOfExistingDb);
    chmodSync(backupOfExistingDb, 0o600);
  }
  // Drop stale WAL/SHM sidecars so SQLite never replays old frames onto the restored DB.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) rmSync(sidecar, { force: true });
  }
  const tmpDest = `${dbPath}.restore-tmp-${process.pid}`;
  copyFileSync(stagedDb, tmpDest);
  chmodSync(tmpDest, 0o600);
  renameSync(tmpDest, dbPath);
  return backupOfExistingDb;
}

export function runRestore(opts: RestoreOptions): RestoreResult {
  const log = opts.log ?? console.log;
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const archivePath = path.resolve(opts.from);
  const dataDir = path.resolve(opts.dataDir ?? UNFIREHOSE_DIR);
  const dbPath = path.resolve(opts.dbPath ?? path.join(dataDir, 'unfirehose.db'));

  if (!existsSync(archivePath)) {
    throw new Error(`backup archive not found: ${archivePath}`);
  }

  const entries = listArchiveEntries(archivePath);
  validateArchiveEntries(entries);

  const stageDir = mkdtempSync(path.join(os.tmpdir(), 'unfirehose-restore-'));
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', stageDir, '--no-same-owner']);
    assertNoSymlinks(stageDir);

    const manifest = readManifest(stageDir);
    const stagedDb = path.join(stageDir, 'unfirehose.db');
    if (!existsSync(stagedDb) || !statSync(stagedDb).isFile()) {
      throw new Error('backup archive does not contain unfirehose.db');
    }
    verifySqliteQuickCheck(stagedDb);

    const stagedAttachments = path.join(stageDir, 'attachments');
    const hasAttachments = existsSync(stagedAttachments) && statSync(stagedAttachments).isDirectory();
    const attachmentCount = hasAttachments ? countFiles(stagedAttachments) : 0;

    if (dryRun) {
      log(`dry run OK: ${archivePath} -> ${dbPath} (${attachmentCount} attachment(s) validated; quick_check ok)`);
      return { archivePath, manifest, dbPath, attachmentsRestored: attachmentCount, backupOfExistingDb: null, dryRun: true };
    }

    const backupOfExistingDb = swapDatabaseIntoPlace(stagedDb, dbPath, now);
    const attachmentsRestored = hasAttachments
      ? copyTree(stagedAttachments, path.join(dataDir, 'attachments'))
      : 0;

    log(`restore complete: ${dbPath} (${attachmentsRestored} attachment(s) restored${backupOfExistingDb ? `; previous DB saved to ${backupOfExistingDb}` : ''})`);
    return { archivePath, manifest, dbPath, attachmentsRestored, backupOfExistingDb, dryRun: false };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function parseRestoreArgs(argv: string[]): RestoreOptions {
  let from = '';
  let dataDir: string | undefined;
  let dbPath: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from' && argv[i + 1]) from = argv[++i];
    else if (a === '--data-dir' && argv[i + 1]) dataDir = argv[++i];
    else if (a === '--db' && argv[i + 1]) dbPath = argv[++i];
    else if (a === '--dry-run') dryRun = true;
  }
  if (!from) throw new Error('missing required --from <archive> argument');
  return { from, dataDir, dbPath, dryRun };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runRestore(parseRestoreArgs(process.argv.slice(2)));
  } catch (e) {
    console.error('restore failed:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
