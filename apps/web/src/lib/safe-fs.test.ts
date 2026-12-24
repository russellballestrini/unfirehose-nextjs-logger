import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { readUntrackedPreview, resolveSafeLocalSessionPath } from './safe-fs';

describe('readUntrackedPreview', () => {
  it('reads regular files inside repoPath and caps bytes read', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'uf-safe-repo-'));
    try {
      writeFileSync(path.join(repo, 'big.txt'), 'A'.repeat(5000));
      const preview = await readUntrackedPreview(repo, 'big.txt', 100);
      expect(preview).toBe('A'.repeat(100));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects symlinks and parent-traversal paths outside repoPath', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'uf-safe-repo-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'uf-safe-outside-'));
    try {
      const secret = path.join(outside, 'id_rsa');
      writeFileSync(secret, 'PRIVATE_KEY_SECRET');
      symlinkSync(secret, path.join(repo, 'leaked.txt'));

      expect(await readUntrackedPreview(repo, 'leaked.txt')).toBeNull();
      expect(await readUntrackedPreview(repo, '../' + path.basename(outside) + '/id_rsa')).toBeNull();
      expect(await readUntrackedPreview(repo, secret)).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('resolveSafeLocalSessionPath', () => {
  const isHarnessJsonl = (p: string) =>
    /^\/(?:[A-Za-z0-9_.-]+\/)*\.[A-Za-z0-9_-]+\/(?:projects|unfirehose)\/[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+\.jsonl$/.test(p);

  it('allows regular session files matching the harness pattern and rejects symlinks', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'uf-tail-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'uf-tail-outside-'));
    try {
      const sessDir = path.join(root, '.claude', 'projects', 'demo');
      mkdirSync(sessDir, { recursive: true });
      const realSession = path.join(sessDir, 's1.jsonl');
      writeFileSync(realSession, '{"type":"user"}\n');

      const secretFile = path.join(outside, 'secret.jsonl');
      writeFileSync(secretFile, '{"secret":true}\n');
      const symSession = path.join(sessDir, 'sym.jsonl');
      symlinkSync(secretFile, symSession);

      expect(await resolveSafeLocalSessionPath(realSession, isHarnessJsonl)).toBeTruthy();
      expect(await resolveSafeLocalSessionPath(symSession, isHarnessJsonl)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
