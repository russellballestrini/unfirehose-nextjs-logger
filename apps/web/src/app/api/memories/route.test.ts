import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  listMemoryCollections: vi.fn(),
  readMemoryFiles: vi.fn(),
  saveMemoryFile: vi.fn(),
  backupProjectMemories: vi.fn(),
  backupAllMemories: vi.fn(),
  bundleMemoriesMarkdown: vi.fn(),
}));

vi.mock('@/lib/memories', () => mocks);

const { GET, POST } = await import('./route');

function getReq(qs = '') {
  return new NextRequest(`http://localhost:3000/api/memories${qs}`);
}
function postReq(body: unknown) {
  return new NextRequest('http://localhost:3000/api/memories', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('/api/memories', () => {
  it('lists all collections on bare GET and validates partial scope/name', async () => {
    mocks.listMemoryCollections.mockReturnValue({ claudeProjects: [], houses: [], backupDir: '/home/u/.unfirehose/memories' });
    const res = await GET(getReq());
    expect(res.status).toBe(200);
    expect((await res.json()).backupDir).toBe('/home/u/.unfirehose/memories');

    expect((await GET(getReq('?scope=claude'))).status).toBe(400);
  });

  it('reads files and streams Markdown attachment on download=1', async () => {
    mocks.readMemoryFiles.mockReturnValue([{ file: 'MEMORY.md', content: 'hi', bytes: 2, updatedAt: '2026-12-24T00:00:00Z' }]);
    mocks.bundleMemoriesMarkdown.mockReturnValue('# Memories: demo\n\n## MEMORY.md\n\nhi\n');

    const jsonRes = await GET(getReq('?scope=claude&name=demo'));
    expect((await jsonRes.json()).files).toHaveLength(1);

    const dlRes = await GET(getReq('?scope=claude&name=demo&download=1'));
    expect(dlRes.headers.get('Content-Disposition')).toBe('attachment; filename="demo-memories.md"');
    expect(await dlRes.text()).toContain('# Memories: demo');
  });

  it('handles backup-all, backup, save, and rejects unknown actions', async () => {
    mocks.backupAllMemories.mockReturnValue({ projectsBackedUp: 2, filesCopied: 5, destination: '/h' });
    expect((await (await POST(postReq({ action: 'backup-all' }))).json()).filesCopied).toBe(5);

    mocks.backupProjectMemories.mockReturnValue({ houseName: 'demo', filesCopied: 2, destination: '/h/demo' });
    expect((await (await POST(postReq({ action: 'backup', project: '-home-u-demo', house: 'demo' }))).json()).houseName).toBe('demo');

    mocks.saveMemoryFile.mockReturnValue({ file: 'MEMORY.md', content: 'new', bytes: 3, updatedAt: '2026-12-24T00:00:00Z' });
    expect((await (await POST(postReq({ action: 'save', scope: 'house', name: 'demo', file: 'MEMORY.md', content: 'new' }))).json()).ok).toBe(true);

    expect((await POST(postReq({ action: 'nope' }))).status).toBe(400);
  });
});
