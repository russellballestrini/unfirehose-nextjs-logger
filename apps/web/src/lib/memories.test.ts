import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import {
  listMemoryCollections,
  readMemoryFiles,
  saveMemoryFile,
  backupProjectMemories,
  backupAllMemories,
  bundleMemoriesMarkdown,
  isSafeMemoryFile,
} from './memories';

describe('memories discovery, backup, and editing', () => {
  let tmp: string;
  let claudeProjectsDir: string;
  let houseDir: string;
  let baseRoots: { claudeProjectsDir: string; uncloseaiMemoryDir: string; codexDbPath: string; geminiDir: string; houseDir: string };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-memories-'));
    claudeProjectsDir = path.join(tmp, 'claude-projects');
    houseDir = path.join(tmp, 'house');
    baseRoots = {
      claudeProjectsDir,
      uncloseaiMemoryDir: path.join(tmp, 'empty-uncloseai'),
      codexDbPath: path.join(tmp, 'missing-codex.sqlite'),
      geminiDir: path.join(tmp, 'empty-gemini'),
      houseDir,
    };
    fs.mkdirSync(path.join(claudeProjectsDir, '-home-fox-git-demo', 'memory'), { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjectsDir, '-home-fox-git-demo', 'sessions-index.json'),
      JSON.stringify({ originalPath: '/home/fox/git/demo', entries: [] }),
    );
    fs.writeFileSync(
      path.join(claudeProjectsDir, '-home-fox-git-demo', 'memory', 'MEMORY.md'),
      '# Index\n- Always prefer small diffs.\n',
    );
    fs.writeFileSync(
      path.join(claudeProjectsDir, '-home-fox-git-demo', 'memory', 'style.md'),
      'Use crisp error messages.\n',
    );
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('discovers Claude project memories and reports backup status', () => {
    const before = listMemoryCollections(baseRoots);
    expect(before.claudeProjects).toHaveLength(1);
    expect(before.claudeProjects[0]).toMatchObject({
      scope: 'claude',
      name: '-home-fox-git-demo',
      label: 'demo',
      fileCount: 2,
      houseName: 'demo',
      backedUp: false,
    });
    expect(before.houses).toEqual([]);

    const backed = backupAllMemories(baseRoots);
    expect(backed).toMatchObject({ projectsBackedUp: 1, filesCopied: 2 });

    const after = listMemoryCollections(baseRoots);
    expect(after.claudeProjects[0].backedUp).toBe(true);
    expect(after.houses).toHaveLength(1);
    expect(after.houses[0]).toMatchObject({ scope: 'house', name: 'demo', fileCount: 2 });
  });

  it('reads MEMORY.md first, edits atomically, and bundles into portable Markdown', () => {
    const files = readMemoryFiles('claude', '-home-fox-git-demo', { claudeProjectsDir, houseDir });
    expect(files.map((f) => f.file)).toEqual(['MEMORY.md', 'style.md']);

    backupProjectMemories('-home-fox-git-demo', 'shared-demo', { claudeProjectsDir, houseDir });
    saveMemoryFile('house', 'shared-demo', 'notes.md', 'Extra context', { claudeProjectsDir, houseDir });

    const houseFiles = readMemoryFiles('house', 'shared-demo', { claudeProjectsDir, houseDir });
    expect(houseFiles.map((f) => f.file)).toEqual(['MEMORY.md', 'notes.md', 'style.md']);

    const md = bundleMemoriesMarkdown('shared-demo', houseFiles);
    expect(md).toContain('# Memories: shared-demo');
    expect(md).toContain('## MEMORY.md');
    expect(md).toContain('Extra context');
  });

  it('rejects unsafe filenames and path traversal', () => {
    expect(isSafeMemoryFile('MEMORY.md')).toBe(true);
    expect(isSafeMemoryFile('../evil.md')).toBe(false);
    expect(isSafeMemoryFile('sub/file.md')).toBe(false);
    expect(isSafeMemoryFile('notes.txt')).toBe(false);
    expect(() => saveMemoryFile('house', '../escape', 'a.md', 'x', { claudeProjectsDir, houseDir })).toThrow();
    expect(() => saveMemoryFile('house', 'demo', '../a.md', 'x', { claudeProjectsDir, houseDir })).toThrow();
  });

  it('discovers, renders, and backs up uncloseai, Codex SQLite, and Gemini memories', () => {
    const uncloseaiMemoryDir = path.join(tmp, 'uncloseai-mem');
    fs.mkdirSync(path.join(uncloseaiMemoryDir, '2048-cf41f4'), { recursive: true });
    fs.writeFileSync(
      path.join(uncloseaiMemoryDir, '2048-cf41f4', 'memory.jsonl'),
      JSON.stringify({
        timestamp: '2026-08-09T18:39:19Z',
        task: 'Create docs/rules.md',
        result_summary: 'Wrote complete 2048 rules.',
        keywords: ['docs', 'rules'],
      }) + '\n',
    );

    const codexDbPath = path.join(tmp, 'memories_1.sqlite');
    const cdb = new Database(codexDbPath);
    cdb.exec(`CREATE TABLE stage1_outputs (
      thread_id TEXT PRIMARY KEY,
      source_updated_at INTEGER NOT NULL,
      raw_memory TEXT NOT NULL,
      rollout_summary TEXT NOT NULL,
      rollout_slug TEXT
    )`);
    cdb.prepare('INSERT INTO stage1_outputs VALUES (?, ?, ?, ?, ?)').run(
      't-1', 1786000000, 'Prefers minimal diffs', 'Fixed tests cleanly', 'fix-tests',
    );
    cdb.close();

    const geminiDir = path.join(tmp, 'gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(path.join(geminiDir, 'GEMINI.md'), '# Global Gemini instructions\n');

    const roots = { claudeProjectsDir, uncloseaiMemoryDir, codexDbPath, geminiDir, houseDir };
    const listed = listMemoryCollections(roots);
    expect(listed.otherHarnesses.map((h) => h.scope).sort()).toEqual(['codex', 'gemini', 'uncloseai']);

    const uFiles = readMemoryFiles('uncloseai', '2048-cf41f4', roots);
    expect(uFiles[0].content).toContain('Create docs/rules.md');
    expect(uFiles[0].readOnly).toBe(true);

    const cFiles = readMemoryFiles('codex', 'codex', roots);
    expect(cFiles[0].content).toContain('Prefers minimal diffs');
    expect(cFiles[0].readOnly).toBe(true);

    const gFiles = readMemoryFiles('gemini', 'gemini', roots);
    expect(gFiles[0].file).toBe('GEMINI.md');

    const backed = backupAllMemories(roots);
    expect(backed.projectsBackedUp).toBe(4);
    expect(readMemoryFiles('house', 'codex', roots)[0].content).toContain('Prefers minimal diffs');
    expect(readMemoryFiles('house', 'uncloseai-2048', roots)[0].content).toContain('Wrote complete 2048 rules.');
    expect(readMemoryFiles('house', 'gemini', roots)[0].file).toBe('GEMINI.md');
  });
});
