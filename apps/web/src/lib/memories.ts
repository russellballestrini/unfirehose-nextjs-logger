import fs from 'fs';
import os from 'os';
import path from 'path';
import { decodeProjectName } from '@unturf/unfirehose/claude-paths';
import { isSafePathSegment } from '@/lib/sql-filters';

export type MemoryScope = 'claude' | 'house';

export interface MemoryFile {
  file: string;
  content: string;
  bytes: number;
  updatedAt: string;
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
  houseDir?: string;
}

const SAFE_MD_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.md$/;

export function isSafeMemoryFile(name: string): boolean {
  return SAFE_MD_FILE.test(name) && !name.includes('..');
}

export function resolveMemoryRoots(opts?: MemoryRoots): { claudeProjectsDir: string; houseDir: string } {
  const home = os.homedir();
  return {
    claudeProjectsDir: opts?.claudeProjectsDir ?? path.join(home, '.claude', 'projects'),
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
      const st = fs.statSync(path.join(dir, name));
      if (!st.isFile()) continue;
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

export function listMemoryCollections(opts?: MemoryRoots): {
  claudeProjects: MemoryCollectionSummary[];
  houses: MemoryCollectionSummary[];
  backupDir: string;
} {
  const { claudeProjectsDir, houseDir } = resolveMemoryRoots(opts);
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
  houses.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return { claudeProjects, houses, backupDir: houseDir };
}

function collectionDir(scope: MemoryScope, name: string, opts?: MemoryRoots): string {
  if (!isSafePathSegment(name)) throw new Error('Invalid memory collection name');
  const { claudeProjectsDir, houseDir } = resolveMemoryRoots(opts);
  if (scope === 'claude') {
    return assertInside(claudeProjectsDir, path.join(claudeProjectsDir, name, 'memory'));
  }
  return assertInside(houseDir, path.join(houseDir, name));
}

export function readMemoryFiles(scope: MemoryScope, name: string, opts?: MemoryRoots): MemoryFile[] {
  const dir = collectionDir(scope, name, opts);
  const entries = listMdEntries(dir);
  return entries.map((e) => {
    const content = fs.readFileSync(path.join(dir, e.file), 'utf8');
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
  if (!isSafeMemoryFile(file)) throw new Error('Filename must be a safe .md name');
  const dir = collectionDir(scope, name, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = assertInside(dir, path.join(dir, file));
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, target);
  const st = fs.statSync(target);
  return { file, content, bytes: st.size, updatedAt: new Date(st.mtimeMs).toISOString() };
}

export function backupProjectMemories(
  projectSlug: string,
  houseName?: string,
  opts?: MemoryRoots,
): { houseName: string; filesCopied: number; destination: string } {
  const files = readMemoryFiles('claude', projectSlug, opts);
  if (files.length === 0) throw new Error('No memory files found for project');
  const { claudeProjectsDir } = resolveMemoryRoots(opts);
  const projDir = assertInside(claudeProjectsDir, path.join(claudeProjectsDir, projectSlug));
  const targetHouse = houseName && isSafePathSegment(houseName)
    ? houseName
    : defaultHouseName(readOriginalPath(projDir, projectSlug), projectSlug);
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
  const { claudeProjects, backupDir } = listMemoryCollections(opts);
  let projectsBackedUp = 0;
  let filesCopied = 0;
  for (const p of claudeProjects) {
    const res = backupProjectMemories(p.name, p.houseName, opts);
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
