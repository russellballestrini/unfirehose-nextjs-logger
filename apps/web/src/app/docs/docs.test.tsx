// @vitest-environment jsdom
import { Suspense } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { loadDocBySlug, loadDocsIndex, type DocIndexEntry } from '@/lib/docs-loader';
import { DocsSidebar, filterDocsIndex } from './DocsSidebar';
import { DocsShell, DocsViewer, resolveSafeHref } from './DocsViewer';

const notFoundMock = vi.fn();
vi.mock('next/navigation', () => ({
  notFound: () => notFoundMock(),
}));

const DocsIndexPage = (await import('./page')).default;
const DocSlugPage = (await import('./[...slug]/page')).default;

const SAMPLE_INDEX: DocIndexEntry[] = [
  {
    slug: 'architecture/node-score',
    title: 'Permacomputer Node Score (PNS)',
    section: 'Architecture',
    sourcePath: 'docs/architecture/node-score.md',
    headings: [{ level: 1, text: 'Permacomputer Node Score (PNS)', id: 'permacomputer-node-score-pns' }],
    excerpt: 'Hexagonal harmonics on the 7-lattice.',
    searchText: 'permacomputer node score pns architecture/node-score hexagonal harmonics 7-lattice',
  },
  {
    slug: 'schema/spec',
    title: 'unfirehose/1.0 Spec',
    section: 'Schema',
    sourcePath: 'packages/schema/SPEC.md',
    headings: [{ level: 1, text: 'unfirehose/1.0 Spec', id: 'unfirehose-1-0-spec' }],
    excerpt: 'Canonical wire format for session logs.',
    searchText: 'unfirehose/1.0 spec schema/spec canonical wire format session logs',
  },
  {
    slug: 'llms',
    title: 'unfirehose API Reference',
    section: 'API Reference',
    sourcePath: 'apps/web/public/llms.txt',
    headings: [{ level: 1, text: 'unfirehose API Reference', id: 'unfirehose-api-reference' }],
    excerpt: 'Local HTTP endpoints.',
    searchText: 'unfirehose api reference llms local http endpoints fleet',
  },
];

afterEach(() => {
  cleanup();
  notFoundMock.mockReset();
});

describe('DocsSidebar search & navigation', () => {
  it('filters indexed docs client-side and supports clearing the query', () => {
    const { container } = render(
      <DocsSidebar index={SAMPLE_INDEX} activeSlug="architecture/node-score" />,
    );
    const activeLink = container.querySelector('a[href="/docs/architecture/node-score"]');
    expect(activeLink?.getAttribute('aria-current')).toBe('page');

    const search = screen.getByLabelText('Search documentation');
    fireEvent.change(search, { target: { value: 'hexagonal harmonics' } });
    expect(container.querySelector('a[href="/docs/architecture/node-score"]')).not.toBeNull();
    expect(container.querySelector('a[href="/docs/schema/spec"]')).toBeNull();

    fireEvent.change(search, { target: { value: 'zzzz-no-such-doc-token' } });
    expect(screen.getByText(/No docs match/i)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Clear documentation search'));
    expect(screen.queryByText(/No docs match/i)).toBeNull();
    expect(container.querySelector('a[href="/docs/schema/spec"]')).not.toBeNull();
  });

  it('matches multi-term queries across title, headings, and body text', () => {
    const index = loadDocsIndex();
    const hits = filterDocsIndex(index, 'node score');
    expect(hits.some((d) => d.slug === 'architecture/node-score')).toBe(true);
  });
});

describe('DocsViewer safe markdown rendering', () => {
  it('resolves safe relative/internal/external links and blocks javascript: URIs', () => {
    const known = new Set(['architecture/node-score', 'schema/messages', 'schema/harnesses/claude-code']);
    expect(resolveSafeHref('./messages.md', 'schema/spec', known)).toEqual({
      kind: 'internal',
      href: '/docs/schema/messages',
    });
    expect(resolveSafeHref('harnesses/claude-code.md#format', 'schema/messages', known)).toEqual({
      kind: 'internal',
      href: '/docs/schema/harnesses/claude-code#format',
    });
    expect(resolveSafeHref('https://example.com/docs', 'schema/spec', known)).toEqual({
      kind: 'external',
      href: 'https://example.com/docs',
    });
    expect(resolveSafeHref('#overview', 'schema/spec', known)).toEqual({
      kind: 'hash',
      href: '#overview',
    });
    expect(resolveSafeHref('javascript:alert(1)', 'schema/spec', known)).toBeNull();
    expect(resolveSafeHref('data:text/html,<script>alert(1)</script>', 'schema/spec', known)).toBeNull();
  });

  it('renders docs/architecture/node-score.md cleanly without raw HTML execution', () => {
    const doc = loadDocBySlug('architecture/node-score')!;
    const { container } = render(
      <DocsShell
        index={SAMPLE_INDEX}
        doc={{
          ...doc,
          content: `${doc.content}\n\n<script>window.__xss=1</script>\n\n[bad](javascript:alert(1))`,
        }}
      />,
    );

    expect(container.querySelector('h1')?.textContent).toMatch(/Permacomputer Node Score/i);
    expect(container.querySelector('.md-content script')).toBeNull();
    expect(container.querySelectorAll('script:not([type="application/ld+json"])')).toHaveLength(0);
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('table')).not.toBeNull();
  });
});

describe('Docs routes', () => {
  it('renders the /docs overview page with links to indexed documents', () => {
    const { container } = render(<DocsIndexPage />);
    expect(container.querySelector('h1')?.textContent).toBe('Documentation');
    expect(container.querySelector('a[href="/docs/architecture/node-score"]')).not.toBeNull();
    expect(container.querySelector('a[href="/docs/schema/spec"]')).not.toBeNull();
    expect(container.querySelector('a[href="/docs/llms"]')).not.toBeNull();
  });

  it('renders /docs/architecture/node-score directly from docs/architecture/node-score.md', async () => {
    const params = Promise.resolve({ slug: ['architecture', 'node-score'] });
    const { container } = await act(async () =>
      render(
        <Suspense fallback={<div>loading</div>}>
          <DocSlugPage params={params} />
        </Suspense>,
      ),
    );
    expect(container.querySelector('h1')?.textContent).toMatch(/Permacomputer Node Score/i);
    expect(screen.getByText('docs/architecture/node-score.md')).toBeInTheDocument();
  });

  it('calls notFound for unknown or traversal slugs', async () => {
    const params = Promise.resolve({ slug: ['..', 'etc', 'passwd'] });
    await act(async () => {
      render(
        <Suspense fallback={<div>loading</div>}>
          <DocSlugPage params={params} />
        </Suspense>,
      );
    });
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });

  it('renders DocsViewer standalone with heading ids', () => {
    const doc = loadDocBySlug('architecture/node-score')!;
    const { container } = render(<DocsViewer doc={doc} knownSlugs={new Set([doc.slug])} />);
    expect(container.querySelector('h2#design-goals')).not.toBeNull();
  });
});
