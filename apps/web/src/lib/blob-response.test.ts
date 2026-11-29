import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unfirehose-blob-test-'));
vi.mock('@unturf/unfirehose/db/schema', () => ({ UNFIREHOSE_DIR: tempDir }));

const { downloadName, contentDispositionFor, serveBlob } = await import('./blob-response');

const HASH = 'a'.repeat(64);
const EXISTING_HASH = 'b'.repeat(64);

beforeAll(() => {
  fs.mkdirSync(path.join(tempDir, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(tempDir, 'attachments', EXISTING_HASH), 'payload');
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('downloadName', () => {
  it('keeps an ordinary name', () => {
    expect(downloadName('screenshot.png', 'fallback')).toBe('screenshot.png');
  });

  it('drops the directory part of a stored relative path', () => {
    expect(downloadName('nested/spill/out.json', 'fallback')).toBe('out.json');
  });

  it('strips a quote that would close the header value early', () => {
    // An uploaded file named a".png put the rest of its name outside the
    // quoted string in Content-Disposition.
    expect(downloadName('a".png', 'fallback')).toBe('a.png');
  });

  it('strips control characters that could start a new header line', () => {
    expect(downloadName('evil\r\nX-Injected: 1.png', 'fallback')).toBe('evilX-Injected: 1.png');
  });

  it('falls back when nothing usable is left', () => {
    expect(downloadName('"""', 'fallback')).toBe('fallback');
    expect(downloadName(null, 'fallback')).toBe('fallback');
  });
});

describe('serveBlob', () => {
  it('refuses anything that is not a bare sha256', () => {
    // The hash is joined onto a directory, so this is the check that keeps a
    // URL segment from walking out of the store.
    for (const bad of ['../../etc/passwd', `${HASH}/../x`, 'short', `${HASH}A`]) {
      expect(serveBlob(bad, {}).status).toBe(400);
    }
  });

  it('reports a hash with no file behind it', () => {
    expect(serveBlob(HASH, {}).status).toBe(404);
  });

  it('serves safe raster images, plain text, and PDFs inline with security headers', () => {
    for (const mime of [
      'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif',
      'text/plain', 'text/plain; charset=utf-8', 'application/pdf',
    ]) {
      const res = serveBlob(EXISTING_HASH, { mimeType: mime, filename: 'safe.dat' });
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Disposition')).toBe('inline; filename="safe.dat"');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
    }
  });

  it('forces attachment disposition for active HTML, SVG, XML, JS, and unknown types', () => {
    for (const mime of [
      'text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'application/xml',
      'text/xml', 'application/javascript', 'text/javascript', 'application/octet-stream', null,
    ]) {
      const res = serveBlob(EXISTING_HASH, { mimeType: mime, filename: 'x.html' });
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="x.html"');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
    }
  });
});

describe('contentDispositionFor', () => {
  it('handles case-insensitive media types with parameters', () => {
    expect(contentDispositionFor('IMAGE/PNG; name=foo', 'a.png')).toBe('inline; filename="a.png"');
    expect(contentDispositionFor('IMAGE/SVG+XML', 'a.svg')).toBe('attachment; filename="a.svg"');
  });
});
