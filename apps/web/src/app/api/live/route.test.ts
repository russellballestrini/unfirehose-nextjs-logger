import { describe, it, expect, vi, afterEach } from 'vitest';

const readdirMock = vi.fn().mockResolvedValue([]);
const statMock = vi.fn().mockRejectedValue(new Error('no file'));
const watchClose = vi.fn();
const watchMock = vi.fn<(...args: unknown[]) => { close: typeof watchClose }>(() => ({ close: watchClose }));

vi.mock('fs/promises', () => ({
  readdir: (...args: unknown[]) => readdirMock(...args),
  readFile: vi.fn().mockRejectedValue(new Error('no file')),
  stat: (...args: unknown[]) => statMock(...args),
}));

vi.mock('fs', () => ({
  readdirSync: vi.fn(() => []),
  statSync: vi.fn(() => { throw new Error('no dir'); }),
  watch: (...args: unknown[]) => watchMock(...args),
  createReadStream: vi.fn(),
}));

vi.mock('@unturf/unfirehose/claude-paths', () => ({
  claudePaths: {
    projects: '/mock/projects',
    projectDir: (p: string) => `/mock/projects/${p}`,
    sessionsIndex: (p: string) => `/mock/projects/${p}/sessions-index.json`,
  },
  decodeProjectName: (name: string) => name,
}));

const { GET } = await import('./route');

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('GET /api/live', () => {
  it('returns a Response with text/event-stream content type', async () => {
    const res = await GET();
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    await res.body?.cancel();
  });

  it('returns correct SSE headers', async () => {
    const res = await GET();
    expect(res.headers.get('Cache-Control')).toBe('no-cache, no-transform');
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');
    await res.body?.cancel();
  });

  it('response body is a ReadableStream', async () => {
    const res = await GET();
    expect(res.body).toBeInstanceOf(ReadableStream);
    await res.body?.cancel();
  });

  it('clears all intervals and watchers on request abort and stream cancel idempotently', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const res = await GET({ signal: ac.signal } as never);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    ac.abort();
    expect(vi.getTimerCount()).toBe(0);

    // Calling cancel after abort must be a safe no-op
    await res.body?.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears all intervals when stream is cancelled without signal abort', async () => {
    vi.useFakeTimers();
    const res = await GET();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await res.body?.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
});
