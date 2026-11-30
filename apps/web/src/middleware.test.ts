import { describe, it, expect, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware, config } from './middleware';

const savedHost = process.env.UNFIREHOSE_HOST;
const savedBound = process.env.UNFIREHOSE_BOUND_HOST;

afterEach(() => {
  if (savedHost === undefined) delete process.env.UNFIREHOSE_HOST;
  else process.env.UNFIREHOSE_HOST = savedHost;
  if (savedBound === undefined) delete process.env.UNFIREHOSE_BOUND_HOST;
  else process.env.UNFIREHOSE_BOUND_HOST = savedBound;
});

function makeReq(
  pathname: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
) {
  return new NextRequest(`http://localhost:3000${pathname}`, {
    method: opts.method ?? 'GET',
    headers: opts.headers ?? {},
  });
}

describe('API middleware', () => {
  it('matches all /api/:path* routes', () => {
    expect(config.matcher).toEqual(['/api/:path*']);
  });

  it('rejects missing, malformed, or DNS-rebinding Host headers', () => {
    const cases: Record<string, string>[] = [
      {},
      { host: '' },
      { host: 'evil.example:3000' },
      { host: 'attacker.com' },
      { host: 'localhost:99999' },
      { host: 'localhost/bad' },
    ];
    for (const headers of cases) {
      const res = middleware(makeReq('/api/mesh', { headers }));
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
  });

  it('allows loopback, IP literals, LAN hostnames, and configured UNFIREHOSE_HOST', () => {
    for (const host of [
      'localhost:3000',
      '127.0.0.1:3000',
      '[::1]:3000',
      '192.168.1.20:3000',
      'mybox.local:3000',
      'box',
    ]) {
      const res = middleware(makeReq('/api/mesh', { headers: { host } }));
      expect(res.status, host).toBe(200);
    }

    process.env.UNFIREHOSE_HOST = 'cammy.foxhop.net';
    expect(
      middleware(makeReq('/api/mesh', { headers: { host: 'cammy.foxhop.net:3000' } })).status,
    ).toBe(200);
  });

  it('rejects cross-site requests and mismatched or malformed Origins', () => {
    expect(
      middleware(
        makeReq('/api/mesh', {
          headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' },
        }),
      ).status,
    ).toBe(403);

    expect(
      middleware(
        makeReq('/api/boot', {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: 'http://evil.example',
            'content-type': 'application/json',
          },
        }),
      ).status,
    ).toBe(403);

    expect(
      middleware(
        makeReq('/api/boot', {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: 'not-a-url',
            'content-type': 'application/json',
          },
        }),
      ).status,
    ).toBe(403);
  });

  it('rejects CORS-safelisted content types on browser state-changing requests', () => {
    for (const ct of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const res = middleware(
        makeReq('/api/boot', {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: 'http://localhost:3000',
            'sec-fetch-site': 'same-origin',
            'content-type': ct,
          },
        }),
      );
      expect(res.status, ct).toBe(415);
    }

    // Body without content-type on browser request is also rejected
    expect(
      middleware(
        makeReq('/api/boot', {
          method: 'PATCH',
          headers: {
            host: 'localhost:3000',
            'sec-fetch-site': 'same-origin',
            'content-length': '15',
          },
        }),
      ).status,
    ).toBe(415);
  });

  it('allows same-origin browser JSON requests and bodyless DELETEs', () => {
    expect(
      middleware(
        makeReq('/api/boot', {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: 'http://localhost:3000',
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json; charset=utf-8',
          },
        }),
      ).status,
    ).toBe(200);

    expect(
      middleware(
        makeReq('/api/boot/mega', {
          method: 'DELETE',
          headers: {
            host: 'localhost:3000',
            origin: 'http://localhost:3000',
            'sec-fetch-site': 'same-origin',
          },
        }),
      ).status,
    ).toBe(200);
  });

  it('exempts multipart upload endpoints from JSON content-type requirement', () => {
    for (const path of ['/api/tmux/upload', '/api/todos/attachments']) {
      const res = middleware(
        makeReq(path, {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: 'http://localhost:3000',
            'sec-fetch-site': 'same-origin',
            'content-type': 'multipart/form-data; boundary=---abc',
          },
        }),
      );
      expect(res.status, path).toBe(200);
    }
  });

  it('allows non-browser local CLI calls (curl) without Origin or Sec-Fetch-Site', () => {
    const res = middleware(
      makeReq('/api/todos', {
        method: 'PATCH',
        headers: {
          host: 'localhost:3000',
          'content-type': 'text/plain',
        },
      }),
    );
    expect(res.status).toBe(200);
  });
});
