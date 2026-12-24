import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { decodeProjectName } from '@unturf/unfirehose/claude-paths';
import { isSafePathSegment } from '@/lib/sql-filters';

export type MemoryScope = 'claude' | 'uncloseai' | 'codex' | 'gemini' | 'house';

export interface MemoryFile {
  file: string;
  content: string;
  bytes: number;
  updatedAt: string;
  readOnly?: boolean;
}

export interface MemoryCollectionSummary {
  scope: MemoryScope;
  name: string;
  label: string;
  originalPath?: string;
  fileCount: number;
  totalBytes: number;
  updatedAt: string | null;
  houseName?: string;
  backedUp?: boolean;
}

export interface MemoryRoots {
  claudeProjectsDir?: string;
  uncloseaiMemoryDir?: string;
  codexDbPath?: string;
  geminiDir?: string;
  houseDir?: string;
}

const SAFE_MD_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.md$/;

export function isSafeMemoryFile(name: string): boolean {
  return SAFE_MD_FILE.test(name) && !name.includes('..');
}

export function resolveMemoryRoots(opts?: MemoryRoots): {
  claudeProjectsDir: string;
  uncloseaiMemoryDir: string;
  codexDbPath: string;
  geminiDir: string;
  houseDir: string;
} {
  const home = os.homedir();
  return {
    claudeProjectsDir: opts?.claudeProjectsDir ?? path.join(home, '.claude', 'projects'),
    uncloseaiMemoryDir: opts?.uncloseaiMemoryDir ?? path.join(home, '.uncloseai', 'memory'),
    codexDbPath: opts?.codexDbPath ?? path.join(home, '.codex', 'memories_1.sqlite'),
    geminiDir: opts?.geminiDir ?? path.join(home, '.gemini'),
    houseDir: opts?.houseDir ?? path.join(home, '.unfirehose', 'memories'),
  };
}

function assertInside(root: string, target: string): string {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t !== r && !t.startsWith(r + path.sep)) {
    throw new Error('Path escapes memory root');
  }
  return t;
}

/**
 * Verify that `target` does not escape `root` via symlinks.
 * Rejects symlink targets directly and verifies canonical realpaths of existing
 * ancestor directories remain within the canonical root.
 */
function assertRealInside(root: string, target: string): string {
  const resolved = assertInside(root, target);
  if (fs.existsSync(root)) {
    const realRoot = fs.realpathSync(root);

    // Walk up to the nearest existing ancestor and verify its realpath is inside realRoot.
    let cur = resolved;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (fs.existsSync(cur)) {
      const realCur = fs.realpathSync(cur);
      if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) {
        throw new Error('Path escapes memory root via symlink');
      }
    }
  } else {
    try {
      if (fs.lstatSync(root).isSymbolicLink()) {
        throw new Error('Symlinks are not permitted in memory storage');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }

  // Reject a symlink at the target itself (even if pointing inside or dangling).
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) {
      throw new Error('Symlinks are not permitted in memory storage');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  return resolved;
}

function readOriginalPath(projDir: string, slug: string): string {
  try {
    const raw = fs.readFileSync(path.join(projDir, 'sessions-index.json'), 'utf8');
    const parsed = JSON.parse(raw) as { originalPath?: string };
    if (typeof parsed.originalPath === 'string' && parsed.originalPath.trim()) {
      return parsed.originalPath.trim();
    }
  } catch { /* fallback to decoded slug */ }
  return decodeProjectName(slug);
}

export function defaultHouseName(originalPath: string | undefined, slug: string): string {
  const base = originalPath ? path.basename(originalPath.replace(/\/+$/, '')) : slug;
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 80);
  return clean || slug.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '') || 'default';
}

function listMdEntries(dir: string): { file: string; bytes: number; mtimeMs: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: { file: string; bytes: number; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!isSafeMemoryFile(name)) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      out.push({ file: name, bytes: st.size, mtimeMs: st.mtimeMs });
    } catch { /* skip unreadable */ }
  }
  out.sort((a, b) => {
    if (a.file === 'MEMORY.md') return -1;
    if (b.file === 'MEMORY.md') return 1;
    return a.file.localeCompare(b.file);
  });
  return out;
}

function isBackedUpInHouse(srcDir: string, houseDir: string, entries: { file: string }[]): boolean {
  if (entries.length === 0 || !fs.existsSync(houseDir)) return false;
  for (const e of entries) {
    const dst = path.join(houseDir, e.file);
    try {
      const a = fs.readFileSync(path.join(srcDir, e.file));
      const b = fs.readFileSync(dst);
      if (!a.equals(b)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function renderUncloseaiMemoryMarkdown(slug: string, rawJsonl: string): { markdown: string; count: number } {
  const lines = rawJsonl.split('\n').map((l) => l.trim()).filter(Boolean);
  const parts: string[] = [`# uncloseai-cli Memories: ${slug}`, ''];
  let count = 0;
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as {
        timestamp?: string;
        task?: string;
        result_summary?: string;
        keywords?: string[];
      };
      count++;
      const ts = row.timestamp ? ` (${row.timestamp})` : '';
      parts.push(`## ${row.task || `Entry ${count}`}${ts}`, '');
      if (row.result_summary) parts.push(row.result_summary, '');
      if (Array.isArray(row.keywords) && row.keywords.length) {
        parts.push(`*Keywords:* ${row.keywords.join(', ')}`, '');
      }
    } catch { /* skip malformed line */ }
  }
  return { markdown: parts.join('\n'), count };
}

interface CodexMemoryRow {
  thread_id: string;
  source_updated_at: number;
  raw_memory: string;
  rollout_summary: string;
  rollout_slug: string | null;
}

function readCodexRows(dbPath: string): CodexMemoryRow[] {
  if (!fs.existsSync(dbPath)) return [];
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db.prepare(
      'SELECT thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug FROM stage1_outputs ORDER BY source_updated_at DESC LIMIT 200',
    ).all() as CodexMemoryRow[];
    return rows;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

const EPHEMERAL_UNCLOSE_MEM_RE = /^(?:selfplay-repo-|agent_worker_|tmp-|pytest-)/i;

function listUncloseaiCollections(uncloseaiMemoryDir: string, houseDir: string): MemoryCollectionSummary[] {
  const out: MemoryCollectionSummary[] = [];
  let dirs: string[];
  try {
    dirs = fs.readdirSync(uncloseaiMemoryDir);
  } catch {
    return out;
  }
  for (const slug of dirs) {
    if (!isSafePathSegment(slug) || EPHEMERAL_UNCLOSE_MEM_RE.test(slug)) continue;
    let filePath: string;
    let st: fs.Stats;
    try {
      filePath = assertRealInside(uncloseaiMemoryDir, path.join(uncloseaiMemoryDir, slug, 'memory.jsonl'));
      st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
    } catch {
      continue;
    }
    const label = slug.replace(/-[0-9a-f]{6}$/i, '') || slug;
    const houseName = defaultHouseName(undefined, `uncloseai-${label}`);
    const backedUp = fs.existsSync(path.join(houseDir, houseName, 'MEMORY.md'));
    out.push({
      scope: 'uncloseai',
      name: slug,
      label,
      originalPath: filePath,
      fileCount: 1,
      totalBytes: st.size,
      updatedAt: new Date(st.mtimeMs).toISOString(),
      houseName,
      backedUp,
    });
  }
  return out.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 200);
}

function listCodexCollections(codexDbPath: string, houseDir: string): MemoryCollectionSummary[] {
  const rows = readCodexRows(codexDbPath);
  if (rows.length === 0) return [];
  const totalBytes = rows.reduce((s, r) => s + (r.raw_memory?.length ?? 0) + (r.rollout_summary?.length ?? 0), 0);
  const maxTs = Math.max(...rows.map((r) => r.source_updated_at || 0));
  const updatedAt = maxTs > 0 ? new Date(maxTs * 1000).toISOString() : null;
  const backedUp = fs.existsSync(path.join(houseDir, 'codex', 'MEMORY.md'));
  return [{
    scope: 'codex',
    name: 'codex',
    label: 'Codex memories',
    originalPath: codexDbPath,
    fileCount: rows.length,
    totalBytes,
    updatedAt,
    houseName: 'codex',
    backedUp,
  }];
}

function listGeminiCollections(geminiDir: string, houseDir: string): MemoryCollectionSummary[] {
  let globalMd: string;
  let st: fs.Stats;
  try {
    globalMd = assertRealInside(geminiDir, path.join(geminiDir, 'GEMINI.md'));
    st = fs.lstatSync(globalMd);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return [];
  } catch {
    return [];
  }
  const backedUp = isBackedUpInHouse(geminiDir, path.join(houseDir, 'gemini'), [{ file: 'GEMINI.md' }]);
  return [{
    scope: 'gemini',
    name: 'gemini',
    label: 'Gemini / Antigravity',
    originalPath: globalMd,
    fileCount: 1,
    totalBytes: st.size,
    updatedAt: new Date(st.mtimeMs).toISOString(),
    houseName: 'gemini',
    backedUp,
  }];
}

export function listMemoryCollections(opts?: MemoryRoots): {
  claudeProjects: MemoryCollectionSummary[];
  otherHarnesses: MemoryCollectionSummary[];
  houses: MemoryCollectionSummary[];
  backupDir: string;
} {
  const { claudeProjectsDir, uncloseaiMemoryDir, codexDbPath, geminiDir, houseDir } = resolveMemoryRoots(opts);
  const claudeProjects: MemoryCollectionSummary[] = [];

  try {
    for (const slug of fs.readdirSync(claudeProjectsDir)) {
      if (!isSafePathSegment(slug)) continue;
      const projDir = assertInside(claudeProjectsDir, path.join(claudeProjectsDir, slug));
      const memDir = path.join(projDir, 'memory');
      const entries = listMdEntries(memDir);
      if (entries.length === 0) continue;
      const originalPath = readOriginalPath(projDir, slug);
      const houseName = defaultHouseName(originalPath, slug);
      const maxMtime = Math.max(...entries.map((e) => e.mtimeMs));
      claudeProjects.push({
        scope: 'claude',
        name: slug,
        label: path.basename(originalPath.replace(/\/+$/, '')) || slug,
        originalPath,
        fileCount: entries.length,
        totalBytes: entries.reduce((s, e) => s + e.bytes, 0),
        updatedAt: new Date(maxMtime).toISOString(),
        houseName,
        backedUp: isBackedUpInHouse(memDir, path.join(houseDir, houseName), entries),
      });
    }
  } catch { /* no ~/.claude/projects */ }

  const otherHarnesses: MemoryCollectionSummary[] = [
    ...listUncloseaiCollections(uncloseaiMemoryDir, houseDir),
    ...listCodexCollections(codexDbPath, houseDir),
    ...listGeminiCollections(geminiDir, houseDir),
  ];

  const houses: MemoryCollectionSummary[] = [];
  try {
    for (const name of fs.readdirSync(houseDir)) {
      if (!isSafePathSegment(name)) continue;
      const dir = assertInside(houseDir, path.join(houseDir, name));
      const entries = listMdEntries(dir);
      if (entries.length === 0) continue;
      const maxMtime = Math.max(...entries.map((e) => e.mtimeMs));
      houses.push({
        scope: 'house',
        name,
        label: name,
        fileCount: entries.length,
        totalBytes: entries.reduce((s, e) => s + e.bytes, 0),
        updatedAt: new Date(maxMtime).toISOString(),
      });
    }
  } catch { /* no ~/.unfirehose/memories yet */ }

  claudeProjects.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  otherHarnesses.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  houses.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return { claudeProjects, otherHarnesses, houses, backupDir: houseDir };
}

function collectionDir(scope: 'claude' | 'house' | 'gemini', name: string, opts?: MemoryRoots): string {
  if (!isSafePathSegment(name)) throw new Error('Invalid memory collection name');
  const { claudeProjectsDir, geminiDir, houseDir } = resolveMemoryRoots(opts);
  if (scope === 'claude') {
    return assertRealInside(claudeProjectsDir, path.join(claudeProjectsDir, name, 'memory'));
  }
  if (scope === 'gemini') {
    return path.resolve(geminiDir);
  }
  return assertRealInside(houseDir, path.join(houseDir, name));
}

export function readMemoryFiles(scope: MemoryScope, name: string, opts?: MemoryRoots): MemoryFile[] {
  const roots = resolveMemoryRoots(opts);
  if (scope === 'uncloseai') {
    if (!isSafePathSegment(name)) throw new Error('Invalid memory collection name');
    const filePath = assertRealInside(roots.uncloseaiMemoryDir, path.join(roots.uncloseaiMemoryDir, name, 'memory.jsonl'));
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('Invalid memory file');
    const raw = fs.readFileSync(filePath, 'utf8');
    const { markdown } = renderUncloseaiMemoryMarkdown(name, raw);
    return [{
      file: 'MEMORY.md',
      content: markdown,
      bytes: Buffer.byteLength(markdown, 'utf8'),
      updatedAt: new Date(st.mtimeMs).toISOString(),
      readOnly: true,
    }];
  }
  if (scope === 'codex') {
    const rows = readCodexRows(roots.codexDbPath);
    if (rows.length === 0) return [];
    const parts = ['# Codex Memories', ''];
    for (const r of rows) {
      const heading = r.rollout_slug || r.thread_id;
      const ts = r.source_updated_at ? ` (${new Date(r.source_updated_at * 1000).toISOString()})` : '';
      parts.push(`## ${heading}${ts}`, '');
      if (r.raw_memory?.trim()) parts.push(r.raw_memory.trim(), '');
      if (r.rollout_summary?.trim()) parts.push(`### Summary\n\n${r.rollout_summary.trim()}`, '');
      parts.push('---', '');
    }
    const content = parts.join('\n');
    const maxTs = Math.max(...rows.map((r) => r.source_updated_at || 0));
    return [{
      file: 'MEMORY.md',
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      updatedAt: maxTs > 0 ? new Date(maxTs * 1000).toISOString() : new Date().toISOString(),
      readOnly: true,
    }];
  }
  if (scope === 'gemini') {
    const globalMd = assertRealInside(roots.geminiDir, path.join(roots.geminiDir, 'GEMINI.md'));
    if (!fs.existsSync(globalMd)) return [];
    const st = fs.lstatSync(globalMd);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    const content = fs.readFileSync(globalMd, 'utf8');
    return [{ file: 'GEMINI.md', content, bytes: st.size, updatedAt: new Date(st.mtimeMs).toISOString() }];
  }

  const dir = collectionDir(scope, name, opts);
  const entries = listMdEntries(dir);
  return entries.map((e) => {
    const filePath = assertRealInside(dir, path.join(dir, e.file));
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      file: e.file,
      content,
      bytes: e.bytes,
      updatedAt: new Date(e.mtimeMs).toISOString(),
    };
  });
}

export function saveMemoryFile(
  scope: MemoryScope,
  name: string,
  file: string,
  content: string,
  opts?: MemoryRoots,
): MemoryFile {
  if (scope === 'uncloseai' || scope === 'codex') {
    throw new Error(`Back up ${scope} memories to house first to edit as Markdown`);
  }
  if (!isSafeMemoryFile(file)) throw new Error('Filename must be a safe .md name');
  if (scope === 'gemini' && file !== 'GEMINI.md') {
    throw new Error('Only GEMINI.md can be edited in gemini scope');
  }
  const dir = collectionDir(scope, name, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = assertRealInside(dir, path.join(dir, file));
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, target);
  const st = fs.lstatSync(target);
  return { file, content, bytes: st.size, updatedAt: new Date(st.mtimeMs).toISOString() };
}

export function backupProjectMemories(
  projectSlug: string,
  houseName?: string,
  opts?: MemoryRoots,
  scope: Exclude<MemoryScope, 'house'> = 'claude',
): { houseName: string; filesCopied: number; destination: string } {
  const files = readMemoryFiles(scope, projectSlug, opts);
  if (files.length === 0) throw new Error('No memory files found');
  const roots = resolveMemoryRoots(opts);
  let targetHouse = houseName && isSafePathSegment(houseName) ? houseName : '';
  if (!targetHouse) {
    if (scope === 'claude') {
      const projDir = assertInside(roots.claudeProjectsDir, path.join(roots.claudeProjectsDir, projectSlug));
      targetHouse = defaultHouseName(readOriginalPath(projDir, projectSlug), projectSlug);
    } else if (scope === 'uncloseai') {
      targetHouse = defaultHouseName(undefined, `uncloseai-${projectSlug.replace(/-[0-9a-f]{6}$/i, '')}`);
    } else {
      targetHouse = scope;
    }
  }
  const dstDir = collectionDir('house', targetHouse, opts);
  for (const f of files) {
    saveMemoryFile('house', targetHouse, f.file, f.content, opts);
  }
  return { houseName: targetHouse, filesCopied: files.length, destination: dstDir };
}

export function backupAllMemories(opts?: MemoryRoots): {
  projectsBackedUp: number;
  filesCopied: number;
  destination: string;
} {
  const { claudeProjects, otherHarnesses, backupDir } = listMemoryCollections(opts);
  let projectsBackedUp = 0;
  let filesCopied = 0;
  for (const p of [...claudeProjects, ...otherHarnesses]) {
    if (p.scope === 'house') continue;
    const res = backupProjectMemories(p.name, p.houseName, opts, p.scope);
    projectsBackedUp++;
    filesCopied += res.filesCopied;
  }
  return { projectsBackedUp, filesCopied, destination: backupDir };
}

export function bundleMemoriesMarkdown(title: string, files: MemoryFile[]): string {
  const lines = [`# Memories: ${title}`, ''];
  for (const f of files) {
    lines.push(`## ${f.file}`, '', f.content.trim(), '', '---', '');
  }
  return lines.join('\n');
}
