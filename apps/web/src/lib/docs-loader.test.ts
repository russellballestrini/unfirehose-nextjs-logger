import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  extractDocMetadata,
  isValidDocSlug,
  loadDocBySlug,
  loadDocsIndex,
  resolveRepoRoot,
  slugifyHeading,
} from './docs-loader';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createFixtureRepo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'docs-loader-'));
  tempDirs.push(root);

  mkdirSync(path.join(root, 'docs', 'architecture'), { recursive: true });
  mkdirSync(path.join(root, 'docs', 'tickets'), { recursive: true });
  mkdirSync(path.join(root, 'packages', 'schema', 'docs', 'harnesses'), { recursive: true });
  mkdirSync(path.join(root, 'apps', 'web', 'public'), { recursive: true });

  writeFileSync(
    path.join(root, 'docs', 'architecture', 'node-score.md'),
    '# Permacomputer Node Score\n\nHexagonal harmonics formula.\n\n## Components\n\nDetails here.\n',
  );
  writeFileSync(
    path.join(root, 'docs', 'tickets', 'secret.md'),
    '# Not Allowlisted\n\nShould never be served.\n',
  );
  writeFileSync(
    path.join(root, 'packages', 'schema', 'SPEC.md'),
    '# unfirehose/1.0 Spec\n\nCanonical wire format.\n',
  );
  writeFileSync(
    path.join(root, 'packages', 'schema', 'docs', 'messages.md'),
    '# Messages\n\nMessage envelope fields.\n',
  );
  writeFileSync(
    path.join(root, 'packages', 'schema', 'docs', 'harnesses', 'claude-code.md'),
    '# Claude Code Adapter\n\nReads JSONL files.\n',
  );
  writeFileSync(
    path.join(root, 'apps', 'web', 'public', 'llms.txt'),
    '# unfirehose API\n\n### GET /api/fleet\nFleet view endpoint.\n',
  );

  // Symlink escape attempt inside allowed directory
  const outsideFile = path.join(root, 'outside.md');
  writeFileSync(outsideFile, '# Outside Secret\n');
  symlinkSync(outsideFile, path.join(root, 'docs', 'architecture', 'escape.md'));

  return root;
}

describe('docs-loader security & validation', () => {
  it('validates doc slugs strictly and rejects traversal attempts', () => {
    expect(isValidDocSlug('architecture/node-score')).toBe(true);
    expect(isValidDocSlug('schema/spec')).toBe(true);
    expect(isValidDocSlug('schema/harnesses/claude-code')).toBe(true);
    expect(isValidDocSlug('llms')).toBe(true);

    expect(isValidDocSlug('')).toBe(false);
    expect(isValidDocSlug('../etc/passwd')).toBe(false);
    expect(isValidDocSlug('architecture/../tickets/secret')).toBe(false);
    expect(isValidDocSlug('architecture/..%2fsecret')).toBe(false);
    expect(isValidDocSlug('/architecture/node-score')).toBe(false);
    expect(isValidDocSlug('architecture\\node-score')).toBe(false);
    expect(isValidDocSlug('architecture/node\0score')).toBe(false);
    expect(isValidDocSlug('a/b/c/d/e')).toBe(false);
  });

  it('indexes only allowlisted docs and skips symlinks or unindexed directories', () => {
    const root = createFixtureRepo();
    const index = loadDocsIndex(root);
    const slugs = index.map((d) => d.slug).sort();

    expect(slugs).toEqual([
      'architecture/node-score',
      'llms',
      'schema/harnesses/claude-code',
      'schema/messages',
      'schema/spec',
    ]);

    expect(loadDocBySlug('architecture/escape', root)).toBeNull();
    expect(loadDocBySlug('tickets/secret', root)).toBeNull();
    expect(loadDocBySlug('architecture/../tickets/secret', root)).toBeNull();
    expect(loadDocBySlug('../../etc/passwd', root)).toBeNull();
  });

  it('extracts title, headings (skipping fenced code blocks), and plain-text excerpt', () => {
    const md = [
      '# Main Title',
      '',
      'Intro paragraph with **bold** and `code` and [a link](https://example.com).',
      '',
      '```bash',
      '# Not a heading inside fence',
      '```',
      '',
      '## Section One',
      '### Detail',
      '## Section One',
    ].join('\n');

    const meta = extractDocMetadata(md, 'architecture/test');
    expect(meta.title).toBe('Main Title');
    expect(meta.headings).toEqual([
      { level: 1, text: 'Main Title', id: 'main-title' },
      { level: 2, text: 'Section One', id: 'section-one' },
      { level: 3, text: 'Detail', id: 'detail' },
      { level: 2, text: 'Section One', id: 'section-one-2' },
    ]);
    expect(meta.excerpt).toContain('Intro paragraph with bold and code and a link.');
    expect(meta.searchText).toContain('section one');
    expect(slugifyHeading('Permacomputer Node Score (PNS)')).toBe('permacomputer-node-score-pns');
  });
});

describe('docs-loader against real repository', () => {
  it('resolves /docs/architecture/node-score directly to docs/architecture/node-score.md', () => {
    const root = resolveRepoRoot();
    const doc = loadDocBySlug('architecture/node-score', root);
    expect(doc).not.toBeNull();
    expect(doc!.sourcePath).toBe('docs/architecture/node-score.md');
    expect(doc!.title).toContain('Permacomputer Node Score');
    expect(doc!.content).toContain('Hexagonal harmonics');
  });

  it('indexes architecture, schema spec, schema docs, harnesses, and llms.txt', () => {
    const root = resolveRepoRoot();
    const index = loadDocsIndex(root);
    const slugs = new Set(index.map((d) => d.slug));

    expect(slugs.has('architecture/node-score')).toBe(true);
    expect(slugs.has('architecture/project-identity')).toBe(true);
    expect(slugs.has('schema/spec')).toBe(true);
    expect(slugs.has('schema/messages')).toBe(true);
    expect(slugs.has('schema/harnesses/claude-code')).toBe(true);
    expect(slugs.has('llms')).toBe(true);
  });
});
