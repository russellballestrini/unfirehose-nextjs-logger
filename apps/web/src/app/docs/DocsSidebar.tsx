'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import type { DocIndexEntry, DocSection } from '@/lib/docs-loader';

const SECTION_ORDER: readonly DocSection[] = [
  'Architecture',
  'Schema',
  'Harnesses',
  'API Reference',
];

export function filterDocsIndex(docs: readonly DocIndexEntry[], rawQuery: string): DocIndexEntry[] {
  const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...docs];
  return docs.filter((doc) => terms.every((term) => doc.searchText.includes(term)));
}

export function DocsSidebar({
  index,
  activeSlug,
}: {
  index: readonly DocIndexEntry[];
  activeSlug: string | null;
}) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => filterDocsIndex(index, query), [index, query]);

  const grouped = useMemo(() => {
    const bySection = new Map<DocSection, DocIndexEntry[]>();
    for (const doc of filtered) {
      const list = bySection.get(doc.section) ?? [];
      list.push(doc);
      bySection.set(doc.section, list);
    }
    return SECTION_ORDER.map((section) => ({
      section,
      docs: bySection.get(section) ?? [],
    })).filter((g) => g.docs.length > 0);
  }, [filtered]);

  return (
    <aside
      aria-label="Documentation navigation"
      className="w-full md:w-64 shrink-0 border-b md:border-b-0 md:border-r border-[var(--color-border)] bg-[var(--color-surface)]/40 p-3 space-y-4"
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Link
            href="/docs"
            className="text-sm font-bold tracking-wide hover:text-[var(--color-accent)]"
          >
            Docs
          </Link>
          <span className="text-xs text-[var(--color-muted)] font-mono">
            {filtered.length}/{index.length}
          </span>
        </div>
        <div className="relative">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search docs..."
            aria-label="Search documentation"
            className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-2.5 py-1.5 text-sm"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear documentation search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-[var(--color-muted)] hover:text-[var(--color-foreground)] cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {grouped.length === 0 ? (
        <p className="text-sm text-[var(--color-muted)] px-1">
          No docs match &ldquo;{query.trim()}&rdquo;.
        </p>
      ) : (
        <nav aria-label="Documentation sections" className="space-y-4">
          {grouped.map(({ section, docs }) => (
            <div key={section} className="space-y-1">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--color-muted)] px-2">
                {section}
              </h2>
              <ul className="space-y-0.5">
                {docs.map((doc) => {
                  const active = doc.slug === activeSlug;
                  return (
                    <li key={doc.slug}>
                      <Link
                        href={`/docs/${doc.slug}`}
                        aria-current={active ? 'page' : undefined}
                        className={`block px-2 py-1.5 rounded text-sm transition-colors ${
                          active
                            ? 'bg-[var(--color-surface-hover)] text-[var(--color-accent)] font-bold'
                            : 'text-[var(--color-foreground)]/85 hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-foreground)]'
                        }`}
                      >
                        <div className="truncate">{doc.title}</div>
                        {query.trim() && doc.excerpt && (
                          <div className="text-xs text-[var(--color-muted)] line-clamp-2 mt-0.5 font-normal">
                            {doc.excerpt}
                          </div>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>
      )}
    </aside>
  );
}
