import { describe, it, expect, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware, config } from './middleware';

function makeReq(
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: opts.method ?? 'GET',
    headers: opts.headers ?? {},
  });
}

describe('API middleware', () => {
  const origHost = process.env.UNFIREHOSE_HOST;
  const origBound = process.env.UNFIREHOSE_BOUND_HOST;

  afterEach(() => {
    if (origHost === undefined) delete process.env.UNFIREHOSE_HOST;
    else process.env.UNFIREHOSE_HOST = origHost;
    if (origBound === undefined) delete process.env.UNFIREHOSE_BOUND_HOST;
    else process.env.UNFIREHOSE_BOUND_HOST = origBound;
  });

  it('matches /api/:path*', () => {
    expect(config.matcher).toEqual(['/api/:path*']);
  });

  it('rejects missing or disallowed Host headers with 403', async () => {
    const missing = middleware(makeReq('/api/settings', { headers: {} }));
    expect(missing.status).toBe(403);

    const evil = middleware(makeReq('/api/settings', { headers: { host: 'evil.example.com:3000' } }));
    expect(evil.status).toBe(403);
  });

  it('honors UNFIREHOSE_HOST and UNFIREHOSE_BOUND_HOST allowlists', () => {
    process.env.UNFIREHOSE_HOST = 'unfirehose.foxhop.net';
    process.env.UNFIREHOSE_BOUND_HOST = 'bound.foxhop.net';
    expect(middleware(makeReq('/api/settings', { headers: { host: 'unfirehose.foxhop.net:3000' } })).status).toBe(200);
    expect(middleware(makeReq('/api/settings', { headers: { host: 'bound.foxhop.net:3000' } })).status).toBe(200);
  });

  it('refuses cross-site requests and mismatched or invalid origins', () => {
    expect(
      middleware(makeReq('/api/settings', { headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } })).status,
    ).toBe(403);

    expect(
      middleware(makeReq('/api/settings', { headers: { host: 'localhost:3000', origin: 'http://evil.com' } })).status,
    ).toBe(403);

    expect(
      middleware(makeReq('/api/settings', { headers: { host: 'localhost:3000', origin: 'javascript:alert(1)' } })).status,
    ).toBe(403);

    expect(
      middleware(makeReq('/api/settings', { headers: { host: 'localhost:3000', origin: 'not a url' } })).status,
    ).toBe(403);
  });

  it('enforces application/json on browser state-changing requests except multipart uploads', () => {
    // Disallowed content-type from browser POST
    expect(
      middleware(makeReq('/api/settings', {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: 'http://localhost:3000',
          'content-type': 'text/plain',
        },
      })).status,
    ).toBe(415);

    // Missing content-type with non-zero body
    expect(
      middleware(makeReq('/api/settings', {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          'sec-fetch-site': 'same-origin',
          'content-length': '12',
        },
      })).status,
    ).toBe(415);

    // Missing content-type with empty body passes
    expect(
      middleware(makeReq('/api/settings', {
        method: 'DELETE',
        headers: {
          host: 'localhost:3000',
          'sec-fetch-site': 'same-origin',
          'content-length': '0',
        },
      })).status,
    ).toBe(200);

    // application/json with charset passes
    expect(
      middleware(makeReq('/api/settings', {
        method: 'PATCH',
        headers: {
          host: 'localhost:3000',
          origin: 'http://localhost:3000',
          'content-type': 'application/json; charset=utf-8',
        },
      })).status,
    ).toBe(200);

    // Multipart upload paths are exempt
    expect(
      middleware(makeReq('/api/tmux/upload', {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: 'http://localhost:3000',
          'content-type': 'multipart/form-data; boundary=abc',
        },
      })).status,
    ).toBe(200);

    expect(
      middleware(makeReq('/api/todos/attachments/123', {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: 'http://localhost:3000',
          'content-type': 'multipart/form-data; boundary=abc',
        },
      })).status,
    ).toBe(200);
  });
});
