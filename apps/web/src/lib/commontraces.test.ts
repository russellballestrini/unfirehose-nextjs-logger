import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_COMMONTRACES_SITE,
  normalizeCommonTracesSite,
  resolveCommonTracesCredentials,
  getCommonTracesStatus,
  startDeviceLogin,
  uploadToCommonTraces,
  deleteFromCommonTraces,
} from './commontraces';

const tmpDirs: string[] = [];

function makeTmpCliConfig(obj: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-test-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj), 'utf-8');
  return file;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('commontraces lib', () => {
  it('validates and normalizes site URLs and blocks non-https remote URLs', () => {
    expect(normalizeCommonTracesSite('')).toBe(DEFAULT_COMMONTRACES_SITE);
    expect(normalizeCommonTracesSite('https://commontraces.org///')).toBe('https://commontraces.org');
    expect(normalizeCommonTracesSite('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(() => normalizeCommonTracesSite('http://evil.example.com')).toThrow(/https/);
    expect(() => normalizeCommonTracesSite('not-a-url')).toThrow(/Invalid/);
  });

  it('prefers settings token over CLI config and falls back cleanly to CLI config', () => {
    const cliFile = makeTmpCliConfig({ token: 'ct_cli_secret_9999', name: 'fox-cli', site: 'https://commontraces.org' });

    const fromCli = resolveCommonTracesCredentials({}, cliFile);
    expect(fromCli?.source).toBe('cli');
    expect(fromCli?.token).toBe('ct_cli_secret_9999');
    expect(fromCli?.accountName).toBe('fox-cli');

    const status = getCommonTracesStatus({}, cliFile);
    expect(status.configured).toBe(true);
    expect(status.maskedToken).toBe('****9999');

    const fromSettings = resolveCommonTracesCredentials(
      { commontraces_api_token: 'ct_settings_1234', commontraces_account_name: 'fox-web' },
      cliFile,
    );
    expect(fromSettings?.source).toBe('settings');
    expect(fromSettings?.token).toBe('ct_settings_1234');
    expect(fromSettings?.accountName).toBe('fox-web');
  });

  it('starts device login against /api/device', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          device_code: 'dev-123',
          user_code: 'ABCD-1234',
          verification_path_complete: '/device?code=ABCD-1234',
          expires_in: 600,
          interval: 3,
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const res = await startDeviceLogin('https://commontraces.org', mockFetch);
    expect(res.user_code).toBe('ABCD-1234');
    expect(res.url).toBe('https://commontraces.org/device?code=ABCD-1234');
  });

  it('uploads via presigned R2 PUT -> /api/draft -> optional /api/item/:id/publish (never anonymous) and supports delete', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/api/upload')) {
        return new Response(
          JSON.stringify({ url: 'https://r2.example/put-here', key: 'uploads/abc.jsonl', headers: { 'Content-Type': 'application/octet-stream' } }),
          { status: 200 },
        );
      }
      if (url === 'https://r2.example/put-here') {
        return new Response('', { status: 200 });
      }
      if (url.endsWith('/api/draft')) {
        return new Response(JSON.stringify({ id: 'trace42', review_url: '/item/trace42' }), { status: 200 });
      }
      if (url.endsWith('/api/item/trace42/publish')) {
        return new Response(JSON.stringify({ url: '/item/trace42', anonymous: false }), { status: 200 });
      }
      if (url.endsWith('/api/item/trace42/delete')) {
        return new Response(JSON.stringify({ was: 'trace' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const out = await uploadToCommonTraces({
      site: 'https://commontraces.org',
      token: 'ct_tok_12345678',
      content: '{"role":"user","content":"hi"}\n{"role":"assistant","content":"hello"}\n',
      title: 'Test session',
      outcome: 'success',
      publish: true,
      fetchImpl: mockFetch,
    });

    expect(out.id).toBe('trace42');
    expect(out.reviewUrl).toBe('https://commontraces.org/item/trace42');
    expect(out.publicUrl).toBe('https://commontraces.org/item/trace42');
    // Verify anonymous is NEVER sent in draft or publish payloads
    expect(calls[2].body).not.toContain('anonymous');
    expect(calls[3].body).not.toContain('anonymous');

    const del = await deleteFromCommonTraces({
      site: 'https://commontraces.org',
      token: 'ct_tok_12345678',
      id: 'https://commontraces.org/item/trace42',
      fetchImpl: mockFetch,
    });
    expect(del).toEqual({ id: 'trace42', deleted: true, was: 'trace' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://commontraces.org/api/upload',
      'PUT https://r2.example/put-here',
      'POST https://commontraces.org/api/draft',
      'POST https://commontraces.org/api/item/trace42/publish',
      'POST https://commontraces.org/api/item/trace42/delete',
    ]);
  });
});
