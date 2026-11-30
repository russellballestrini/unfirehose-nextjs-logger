import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'fs';
import path from 'path';

export type DocSection = 'Architecture' | 'Schema' | 'Harnesses' | 'API Reference';

export interface DocHeading {
  level: number;
  text: string;
  id: string;
}

export interface DocIndexEntry {
  slug: string;
  title: string;
  section: DocSection;
  sourcePath: string;
  headings: DocHeading[];
  excerpt: string;
  searchText: string;
}

export interface DocDocument extends DocIndexEntry {
  content: string;
}

interface AllowedDocSpec {
  slug: string;
  section: DocSection;
  sourcePath: string;
  absPath: string;
  allowedRoot: string;
}

const SLUG_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SLUG_LENGTH = 160;
const MAX_SLUG_SEGMENTS = 4;

/** Convert a heading string into a deterministic URL fragment id. */
export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';
}

/** Validate a doc slug against path-traversal and malformed segment inputs. */
export function isValidDocSlug(slug: string): boolean {
  if (!slug || slug.length > MAX_SLUG_LENGTH) return false;
  if (slug.includes('\\') || slug.includes('\0') || slug.startsWith('/') || slug.endsWith('/')) {
    return false;
  }
  const segments = slug.split('/');
  if (segments.length > MAX_SLUG_SEGMENTS) return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('..')) return false;
    if (!SLUG_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

/** Resolve the monorepo root from either `apps/web` or the repo root. */
export function resolveRepoRoot(cwd = process.cwd()): string {
  if (existsSync(path.join(cwd, 'docs', 'architecture'))) return cwd;
  const twoUp = path.resolve(cwd, '../..');
  if (existsSync(path.join(twoUp, 'docs', 'architecture'))) return twoUp;
  return twoUp;
}

function isRealRegularFileWithin(absPath: string, allowedRoot: string): boolean {
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const realFile = realpathSync(absPath);
    const realRoot = realpathSync(allowedRoot);
    return realFile === realRoot || realFile.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

function listMarkdownFiles(dir: string, allowedRoot: string, relPrefix = ''): Array<{ rel: string; absPath: string }> {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }

  const out: Array<{ rel: string; absPath: string }> = [];
  for (const name of entries) {
    const absPath = path.join(dir, name);
    try {
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        out.push(...listMarkdownFiles(absPath, allowedRoot, relPrefix ? `${relPrefix}/${name}` : name));
      } else if (lst.isFile() && name.endsWith('.md') && isRealRegularFileWithin(absPath, allowedRoot)) {
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        out.push({ rel, absPath });
      }
    } catch {
      continue;
    }
  }
  return out;
}

function buildAllowedDocSpecs(repoRoot: string): AllowedDocSpec[] {
  const specs: AllowedDocSpec[] = [];

  // 1. docs/architecture/*.md -> architecture/<name>
  const archDir = path.join(repoRoot, 'docs', 'architecture');
  for (const f of listMarkdownFiles(archDir, archDir)) {
    if (f.rel.includes('/')) continue;
    const base = f.rel.slice(0, -3).toLowerCase();
    specs.push({
      slug: `architecture/${base}`,
      section: 'Architecture',
      sourcePath: `docs/architecture/${f.rel}`,
      absPath: f.absPath,
      allowedRoot: archDir,
    });
  }

  // 2. packages/schema/SPEC.md -> schema/spec
  const schemaRoot = path.join(repoRoot, 'packages', 'schema');
  const specFile = path.join(schemaRoot, 'SPEC.md');
  if (isRealRegularFileWithin(specFile, schemaRoot)) {
    specs.push({
      slug: 'schema/spec',
      section: 'Schema',
      sourcePath: 'packages/schema/SPEC.md',
      absPath: specFile,
      allowedRoot: schemaRoot,
    });
  }

  // 3. packages/schema/docs/**/*.md -> schema/<rel>
  const schemaDocsDir = path.join(schemaRoot, 'docs');
  for (const f of listMarkdownFiles(schemaDocsDir, schemaDocsDir)) {
    const relNoExt = f.rel.slice(0, -3).toLowerCase();
    const isHarness = relNoExt.startsWith('harnesses/');
    specs.push({
      slug: `schema/${relNoExt}`,
      section: isHarness ? 'Harnesses' : 'Schema',
      sourcePath: `packages/schema/docs/${f.rel}`,
      absPath: f.absPath,
      allowedRoot: schemaDocsDir,
    });
  }

  // 4. llms.txt (root or apps/web/public/llms.txt) -> llms
  const llmsCandidates = [
    { rel: 'llms.txt', abs: path.join(repoRoot, 'llms.txt'), root: repoRoot },
    {
      rel: 'apps/web/public/llms.txt',
      abs: path.join(repoRoot, 'apps', 'web', 'public', 'llms.txt'),
      root: path.join(repoRoot, 'apps', 'web', 'public'),
    },
  ];
  for (const candidate of llmsCandidates) {
    if (isRealRegularFileWithin(candidate.abs, candidate.root)) {
      specs.push({
        slug: 'llms',
        section: 'API Reference',
        sourcePath: candidate.rel,
        absPath: candidate.abs,
        allowedRoot: candidate.root,
      });
      break;
    }
  }

  return specs;
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function fallbackTitleFromSlug(slug: string): string {
  const last = slug.split('/').pop() ?? slug;
  return last
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Extract title, h1-h3 headings, plain-text excerpt, and search corpus from markdown. */
export function extractDocMetadata(
  content: string,
  slug: string,
): { title: string; headings: DocHeading[]; excerpt: string; searchText: string } {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let title: string | null = null;
  const headings: DocHeading[] = [];
  const usedIds = new Map<string, number>();
  const proseChunks: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = stripInlineMarkdown(hMatch[2]);
      if (!text) continue;
      if (level === 1 && !title) title = text;
      const baseId = slugifyHeading(text);
      const count = usedIds.get(baseId) ?? 0;
      usedIds.set(baseId, count + 1);
      const id = count === 0 ? baseId : `${baseId}-${count + 1}`;
      headings.push({ level, text, id });
      continue;
    }

    if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('---')) continue;
    const plain = stripInlineMarkdown(trimmed.replace(/^>\s*/, '').replace(/^[-*]\s+/, ''));
    if (plain) proseChunks.push(plain);
  }

  const finalTitle = title ?? fallbackTitleFromSlug(slug);
  const fullProse = proseChunks.join(' ');
  const excerpt = fullProse.length > 220 ? `${fullProse.slice(0, 217).trimEnd()}...` : fullProse;
  const searchCorpus = [
    finalTitle,
    slug,
    ...headings.map((h) => h.text),
    fullProse.slice(0, 1600),
  ]
    .join(' ')
    .toLowerCase();

  return {
    title: finalTitle,
    headings,
    excerpt,
    searchText: searchCorpus,
  };
}

function readSpec(spec: AllowedDocSpec): DocDocument | null {
  if (!isRealRegularFileWithin(spec.absPath, spec.allowedRoot)) return null;
  try {
    const content = readFileSync(spec.absPath, 'utf8');
    const meta = extractDocMetadata(content, spec.slug);
    return {
      slug: spec.slug,
      section: spec.section,
      sourcePath: spec.sourcePath,
      ...meta,
      content,
    };
  } catch {
    return null;
  }
}

/** Return metadata index for every allowed in-repo document. */
export function loadDocsIndex(repoRoot = resolveRepoRoot()): DocIndexEntry[] {
  const specs = buildAllowedDocSpecs(repoRoot);
  const out: DocIndexEntry[] = [];
  for (const spec of specs) {
    const doc = readSpec(spec);
    if (!doc) continue;
    out.push({
      slug: doc.slug,
      title: doc.title,
      section: doc.section,
      sourcePath: doc.sourcePath,
      headings: doc.headings,
      excerpt: doc.excerpt,
      searchText: doc.searchText,
    });
  }
  return out;
}

/**
 * Load one document strictly by allowlisted slug.
 * Never resolves arbitrary filesystem paths from user input.
 */
export function loadDocBySlug(slug: string, repoRoot = resolveRepoRoot()): DocDocument | null {
  const normalized = slug.trim().toLowerCase();
  if (!isValidDocSlug(normalized)) return null;
  const specs = buildAllowedDocSpecs(repoRoot);
  const match = specs.find((s) => s.slug === normalized);
  if (!match) return null;
  return readSpec(match);
}
