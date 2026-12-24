import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@unturf/unfirehose/session-paths', () => ({
  harnessFor: () => ({
    adapter: {
      name: 'mock',
      sessionFile: (slug: string, sessionId: string) => `/mock/${slug}/${sessionId}.jsonl`,
      normalize: (raw: unknown) => raw,
    },
    slug: 'proj',
  }),
}));

const statMock = vi.fn().mockResolvedValue({ size: 1024 });
vi.mock('fs/promises', () => ({
  stat: (...args: unknown[]) => statMock(...args),
}));

vi.mock('@unturf/unfirehose/jsonl-reader', () => ({
  streamJsonl: async function* () {
    yield { type: 'message', role: 'user', content: [{ type: 'text', text: 'hello' }] };
    yield { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
  },
}));

const { GET } = await import('./route');

function req(url: string) {
  return new NextRequest(new URL(url, 'http://localhost:3000'));
}

describe('GET /api/sessions/:sessionId', () => {
  it('returns 400 when project param is missing', async () => {
    const res = await GET(req('/api/sessions/abc'), { params: Promise.resolve({ sessionId: 'abc' }) });
    expect(res.status).toBe(400);
  });

  it('returns canonical unfirehose/1.0 entries with count, offset, limit', async () => {
    const res = await GET(
      req('/api/sessions/abc?project=proj'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    );
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0].role).toBe('user');
    expect(data.entries[1].role).toBe('assistant');
    expect(data.count).toBe(2);
    expect(data.offset).toBe(0);
  });

  it('filters by role via the types= query param', async () => {
    const res = await GET(
      req('/api/sessions/abc?project=proj&types=assistant'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    );
    const data = await res.json();
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0].role).toBe('assistant');
  });

  it('returns NDJSON stream when stream=true', async () => {
    const res = await GET(
      req('/api/sessions/abc?project=proj&stream=true'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    );
    expect(res.headers.get('Content-Type')).toBe('application/x-ndjson');
  });

  it('streams full session downloads as .jsonl or .md without the 500-entry cap', async () => {
    const jsonlRes = await GET(
      req('/api/sessions/abc?project=proj&download=jsonl&limit=1'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    );
    expect(jsonlRes.headers.get('Content-Disposition')).toBe('attachment; filename="abc.jsonl"');
    const jsonlLines = (await jsonlRes.text()).trim().split('\n');
    expect(jsonlLines).toHaveLength(2);

    const mdRes = await GET(
      req('/api/sessions/abc?project=proj&download=md'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    );
    expect(mdRes.headers.get('Content-Disposition')).toBe('attachment; filename="abc.md"');
    const mdText = await mdRes.text();
    expect(mdText).toContain('# Session abc');
    expect(mdText).toContain('hello');
    expect(mdText).toContain('hi');
  });

  it('rejects path-traversal project or sessionId with 400', async () => {
    for (const badProject of ['../etc', 'a/b', 'a\\b', 'proj\0x']) {
      const res = await GET(
        req(`/api/sessions/abc?project=${encodeURIComponent(badProject)}`),
        { params: Promise.resolve({ sessionId: 'abc' }) },
      );
      expect(res.status).toBe(400);
    }
    for (const badSession of ['../secret', 'a/b', 'a\\b', 's\0x']) {
      const res = await GET(
        req('/api/sessions/x?project=proj'),
        { params: Promise.resolve({ sessionId: badSession }) },
      );
      expect(res.status).toBe(400);
    }
  });

  it('omits raw filesystem paths from 404 responses', async () => {
    statMock.mockRejectedValueOnce(new Error('ENOENT'));
    const res = await GET(
      req('/api/sessions/missing?project=proj'),
      { params: Promise.resolve({ sessionId: 'missing' }) },
    );
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.error).toBe('Session file not found');
    expect(data).not.toHaveProperty('path');
  });

  it('clamps negative or NaN limit so it cannot bypass the cap', async () => {
    const neg = await (await GET(
      req('/api/sessions/abc?project=proj&limit=-1'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    )).json();
    expect(neg.limit).toBe(1);
    expect(neg.entries).toHaveLength(1);
    expect(neg.hasMore).toBe(true);

    const nan = await (await GET(
      req('/api/sessions/abc?project=proj&limit=notanumber'),
      { params: Promise.resolve({ sessionId: 'abc' }) },
    )).json();
    expect(nan.limit).toBe(500);
    expect(nan.entries).toHaveLength(2);
    expect(nan.hasMore).toBe(false);
  });
});
