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

describe('injectIntoUnsandbox — error and multi-chunk paths', () => {
  it('throws when unsandbox public or secret keys are missing', async () => {
    delete settings.unsandbox_public_key;
    await expect(uploadToUnsandbox('sess-1', 'a.txt', Buffer.from('hi'))).rejects.toThrow(
      'No unsandbox keys configured',
    );

    settings.unsandbox_public_key = 'pk_test';
    delete settings.unsandbox_secret_key;
    await expect(uploadToUnsandbox('sess-1', 'a.txt', Buffer.from('hi'))).rejects.toThrow(
      'No unsandbox keys configured',
    );
    expect(sent).toEqual([]);
  });

  it('throws with status and response body when unsandbox execute returns a non-OK response', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 502,
      text: async () => 'bad gateway',
    }));

    await expect(uploadToUnsandbox('sess-1', 'fail.txt', Buffer.from('data'))).rejects.toThrow(
      'unsandbox execute failed: 502 bad gateway',
    );
  });

  it('splits payloads larger than 9 MB into multiple chunks using > then >>', async () => {
    const size = 9 * 1024 * 1024 + 3;
    const big = Buffer.alloc(size, 0x41);
    const res = await uploadToUnsandbox('sess-1', 'large.bin', big);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, path: '/tmp/input/large.bin', name: 'large.bin' });
    expect(sent).toHaveLength(2);
    expect(sent[0].command).toContain("mkdir -p /tmp/input\nbase64 -d << 'UNSB_EOF' > '/tmp/input/large.bin'");
    expect(sent[1].command).not.toContain('mkdir -p');
    expect(sent[1].command).toContain("base64 -d << 'UNSB_EOF' >> '/tmp/input/large.bin'");
    expect(sent[1].command).toContain(Buffer.from('AAA').toString('base64'));
  });
});
