import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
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

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-memories-'));
    claudeProjectsDir = path.join(tmp, 'claude-projects');
    houseDir = path.join(tmp, 'house');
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
    const before = listMemoryCollections({ claudeProjectsDir, houseDir });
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

    const backed = backupAllMemories({ claudeProjectsDir, houseDir });
    expect(backed).toMatchObject({ projectsBackedUp: 1, filesCopied: 2 });

    const after = listMemoryCollections({ claudeProjectsDir, houseDir });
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
});
