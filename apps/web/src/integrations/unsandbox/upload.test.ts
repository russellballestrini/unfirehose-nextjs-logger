import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const settings: Record<string, string> = {};
vi.mock('@unturf/unfirehose/db/ingest', () => ({
  getSetting: (k: string) => settings[k] ?? null,
}));

const { uploadToUnsandbox } = await import('./upload');

let sent: Array<{ url: string; command: string }> = [];

beforeEach(() => {
  sent = [];
  settings.unsandbox_public_key = 'pk_test';
  settings.unsandbox_secret_key = 'sk_test';
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    sent.push({ url, command: JSON.parse(init.body).command });
    return { ok: true, status: 200, text: async () => '' };
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('uploadToUnsandbox', () => {
  it('creates an empty file for a 0-byte upload instead of running zero iterations', async () => {
    const res = await uploadToUnsandbox('sess-1', 'empty.txt', Buffer.alloc(0));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, path: '/tmp/input/empty.txt', name: 'empty.txt' });
    expect(sent).toHaveLength(1);
    expect(sent[0].command).toBe("mkdir -p /tmp/input && : > '/tmp/input/empty.txt'");
  });

  it('writes non-empty files via base64 heredoc', async () => {
    const res = await uploadToUnsandbox('sess-1', 'hello.txt', Buffer.from('hello'));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].command).toContain(Buffer.from('hello').toString('base64'));
    expect(sent[0].command).toContain("'/tmp/input/hello.txt'");
  });

  it('rejects invalid session ids and oversized files', async () => {
    expect((await uploadToUnsandbox('../bad', 'a.txt', Buffer.from('x'))).status).toBe(400);
    const oversized = { byteLength: 51 * 1024 * 1024 } as Buffer;
    expect((await uploadToUnsandbox('sess-1', 'big.bin', oversized)).status).toBe(413);
    expect(sent).toEqual([]);
  });
});
