'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import type { DocDocument, DocIndexEntry, DocSection } from '@/lib/docs-loader';
import { DocsSidebar } from './DocsSidebar';

const MD_PLUGINS = [remarkGfm];

const SECTION_ORDER: readonly DocSection[] = [
  'Architecture',
  'Schema',
  'Harnesses',
  'API Reference',
];

function headingSlug(children: ReactNode): string {
  const text = extractText(children);
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractText(props?.children);
  }
  return '';
}

function normalizePosixSegments(parts: string[]): string[] {
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack;
}

/** Resolve a markdown link href to a safe in-app route, external URL, or null (blocked). */
export function resolveSafeHref(
  rawHref: string | undefined,
  currentSlug: string,
  knownSlugs: ReadonlySet<string>,
): { kind: 'internal' | 'external' | 'hash'; href: string } | null {
  if (!rawHref) return null;
  const href = rawHref.trim();
  if (!href) return null;

  if (href.startsWith('#')) {
    return { kind: 'hash', href };
  }

  if (/^https?:\/\//i.test(href)) {
    return { kind: 'external', href };
  }

  // Block dangerous URI schemes (javascript:, data:, vbscript:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return null;
  }

  if (href.startsWith('/')) {
    return { kind: 'internal', href };
  }

  // Resolve relative markdown links like ./messages.md or harnesses/claude-code.md
  const [pathPart, hashPart] = href.split('#');
  const hashSuffix = hashPart ? `#${hashPart}` : '';
  const cleanedPath = pathPart.replace(/\.md$/i, '');
  const baseDir = currentSlug.includes('/')
    ? currentSlug.split('/').slice(0, -1)
    : [];
  const candidate = normalizePosixSegments([...baseDir, ...cleanedPath.split('/')])
    .join('/')
    .toLowerCase();

  if (knownSlugs.has(candidate)) {
    return { kind: 'internal', href: `/docs/${candidate}${hashSuffix}` };
  }
  return null;
}

function stripLeadingH1(content: string): string {
  return content.replace(/^\s*#\s+[^\r\n]+\r?\n?/, '');
}

export function DocsViewer({
  doc,
  knownSlugs,
}: {
  doc: DocDocument;
  knownSlugs: ReadonlySet<string>;
}) {
  const outline = doc.headings.filter((h) => h.level === 2);
  const bodyContent = doc.headings.some((h) => h.level === 1)
    ? stripLeadingH1(doc.content)
    : doc.content;

  return (
    <article className="max-w-4xl space-y-5">
      <header className="border-b border-[var(--color-border)] pb-4 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
          <Link href="/docs" className="hover:text-[var(--color-accent)]">
            Docs
          </Link>
          <span aria-hidden="true">/</span>
          <span className="px-1.5 py-0.5 rounded border border-[var(--color-border)] font-mono">
            {doc.section}
          </span>
          <span className="font-mono ml-auto">{doc.sourcePath}</span>
        </div>
        <h1 className="text-2xl font-bold">{doc.title}</h1>
        {outline.length > 1 && (
          <nav aria-label="On this page" className="flex flex-wrap gap-x-3 gap-y-1 pt-1 text-xs">
            {outline.map((h) => (
              <a
                key={h.id}
                href={`#${h.id}`}
                className="text-[var(--color-muted)] hover:text-[var(--color-accent)] hover:underline"
              >
                {h.text}
              </a>
            ))}
          </nav>
        )}
      </header>

      <div className="md-content">
        <Markdown
          remarkPlugins={MD_PLUGINS}
          components={{
            h1: ({ children }) => (
              <h1 id={headingSlug(children)}>{children}</h1>
            ),
            h2: ({ children }) => (
              <h2 id={headingSlug(children)}>{children}</h2>
            ),
            h3: ({ children }) => (
              <h3 id={headingSlug(children)}>{children}</h3>
            ),
            a: ({ href, children }) => {
              const resolved = resolveSafeHref(href, doc.slug, knownSlugs);
              if (!resolved) {
                return <span>{children}</span>;
              }
              if (resolved.kind === 'internal') {
                return <Link href={resolved.href}>{children}</Link>;
              }
              if (resolved.kind === 'hash') {
                return <a href={resolved.href}>{children}</a>;
              }
              return (
                <a href={resolved.href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              );
            },
          }}
        >
          {bodyContent}
        </Markdown>
      </div>
    </article>
  );
}

function DocsOverview({ index }: { index: readonly DocIndexEntry[] }) {
  return (
    <div className="max-w-4xl space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-bold">Documentation</h1>
        <p className="text-[var(--color-muted)]">
          Architecture notes, the unfirehose/1.0 schema specification, harness adapters, and our local HTTP API reference.
        </p>
      </div>

      {SECTION_ORDER.map((section) => {
        const docs = index.filter((d) => d.section === section);
        if (docs.length === 0) return null;
        return (
          <section key={section} className="space-y-3">
            <h2 className="text-base font-bold text-[var(--color-muted)] border-b border-[var(--color-border)] pb-1">
              {section}
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {docs.map((doc) => (
                <Link
                  key={doc.slug}
                  href={`/docs/${doc.slug}`}
                  className="block bg-[var(--color-surface)] rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] p-3.5 transition-colors space-y-1"
                >
                  <div className="text-sm font-bold">{doc.title}</div>
                  {doc.excerpt && (
                    <p className="text-xs text-[var(--color-muted)] line-clamp-2">{doc.excerpt}</p>
                  )}
                  <div className="text-xs font-mono text-[var(--color-muted)]/80 pt-1">
                    {doc.sourcePath}
                  </div>
                </Link>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function DocsShell({
  index,
  doc,
}: {
  index: readonly DocIndexEntry[];
  doc: DocDocument | null;
}) {
  const knownSlugs = new Set(index.map((d) => d.slug));

  return (
    <div className="flex flex-col md:flex-row min-h-[calc(100vh-4rem)] -m-4 md:-m-6">
      <PageContext
        pageType="docs"
        summary={
          doc
            ? `Docs: ${doc.title} (${doc.sourcePath}). ${index.length} indexed documents.`
            : `Docs index: ${index.length} indexed documents.`
        }
        metrics={{ docs: index.length, slug: doc?.slug ?? 'index' }}
      />

      <DocsSidebar index={index} activeSlug={doc?.slug ?? null} />

      <div className="flex-1 min-w-0 p-4 md:p-6 overflow-x-auto">
        {doc ? <DocsViewer doc={doc} knownSlugs={knownSlugs} /> : <DocsOverview index={index} />}
      </div>
    </div>
  );
}
