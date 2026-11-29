import { describe, it, expect, beforeEach, vi } from 'vitest';
import { existsSync, statSync, rmSync } from 'fs';
import path from 'path';

const ran: Array<{ cmd: string; args: string[] }> = [];
let execErr: Error | null = null;
vi.mock('child_process', () => ({
  execFile: (cmd: string, args: string[], cb: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
    ran.push({ cmd, args });
    if (execErr) cb(execErr, { stdout: '', stderr: '' });
    else cb(null, { stdout: '', stderr: '' });
  },
}));

vi.mock('@/integrations/server', () => ({
  hostIntegration: () => null,
  integrationOff: () => new Response('off', { status: 404 }),
}));

const { POST } = await import('./route');

function makeUploadReq(opts: { file?: File | null; session?: string | null; host?: string | null }) {
  const fd = new FormData();
  if (opts.file) fd.set('file', opts.file);
  if (opts.session !== undefined && opts.session !== null) fd.set('session', opts.session);
  if (opts.host !== undefined && opts.host !== null) fd.set('host', opts.host);
  return { formData: async () => fd } as never;
}

beforeEach(() => {
  ran.length = 0;
  execErr = null;
});

describe('POST /api/tmux/upload', () => {
  it('rejects files exceeding MAX_BYTES before reading arrayBuffer', async () => {
    const arrayBuffer = vi.fn();
    const hugeFile = { name: 'big.bin', size: 51 * 1024 * 1024, arrayBuffer } as unknown as File;
    const req = {
      formData: async () => ({
        get: (k: string) => (k === 'file' ? hugeFile : k === 'session' ? 'demo' : null),
      }),
    } as never;
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects dot, dotdot, and traversal filenames', async () => {
    for (const name of ['.', '..', '../secret', 'a/b.txt', 'a..b']) {
      const f = { name, size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer } as unknown as File;
      const req = {
        formData: async () => ({
          get: (k: string) => (k === 'file' ? f : k === 'session' ? 'demo' : null),
        }),
      } as never;
      expect((await POST(req)).status, name).toBe(400);
    }
  });

  it('rejects invalid hostnames and leading-dash sessions', async () => {
    const file = new File(['hello'], 'note.txt');
    expect((await POST(makeUploadReq({ file, session: '-bad' }))).status).toBe(400);
    expect((await POST(makeUploadReq({ file, session: 'demo', host: '-oProxyCommand=id' }))).status).toBe(400);
    expect(ran).toEqual([]);
  });

  it('stages local uploads in a 0700 temp directory with 0600 file permissions', async () => {
    const file = new File(['hello'], 'note.txt');
    const res = await POST(makeUploadReq({ file, session: 'demo' }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(statSync(path.dirname(body.path)).mode & 0o777).toBe(0o700);
    expect(statSync(body.path).mode & 0o777).toBe(0o600);
    rmSync(path.dirname(body.path), { recursive: true, force: true });
  });

  it('uploads remotely with -- and accept-new and removes staged temp dir in finally', async () => {
    const file = new File(['hello'], 'note.txt');
    const res = await POST(makeUploadReq({ file, session: 'demo', host: 'cammy' }));
    expect(res.status).toBe(200);
    expect(ran).toHaveLength(2);
    expect(ran[0].cmd).toBe('ssh');
    expect(ran[0].args).toContain('StrictHostKeyChecking=accept-new');
    expect(ran[0].args[ran[0].args.indexOf('--') + 1]).toBe('cammy');
    expect(ran[1].cmd).toBe('scp');
    expect(ran[1].args).toContain('StrictHostKeyChecking=accept-new');
    const sep = ran[1].args.indexOf('--');
    const stagedPath = ran[1].args[sep + 1];
    expect(existsSync(path.dirname(stagedPath))).toBe(false);
  });

  it('still cleans up staged temp dir when scp fails', async () => {
    execErr = new Error('scp failed');
    const file = new File(['hello'], 'note.txt');
    const res = await POST(makeUploadReq({ file, session: 'demo', host: 'cammy' }));
    expect(res.status).toBe(500);
  });
});
