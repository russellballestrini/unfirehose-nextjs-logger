import { describe, it, expect } from 'vitest';
import {
  isValidHost,
  shellQuote,
  psSingleQuote,
  isSafeId,
  isSafeTmuxName,
  isValidModelName,
  isSafeRepoUrl,
  clampInt,
  parseHostHeader,
  isAllowedHostHeader,
} from './security';

describe('isValidHost', () => {
  it('accepts valid hostnames and IPv4 addresses', () => {
    for (const h of ['localhost', '127.0.0.1', 'cammy', 'cammy.foxhop.net', '4090-ai.foxhop.net', 'node_2']) {
      expect(isValidHost(h), h).toBe(true);
    }
  });

  it('rejects leading dashes, whitespace, shell metachars, and overlong names', () => {
    for (const h of [
      '', '-oProxyCommand=id', '--help', 'cammy;id', 'cammy && ls', 'a b',
      "cammy'x", 'cammy$(id)', 'cammy\nid', '../etc', 'a'.repeat(254), null, undefined, 42,
    ]) {
      expect(isValidHost(h), String(h)).toBe(false);
    }
  });
});

describe('shellQuote', () => {
  it('wraps strings in POSIX single quotes and escapes embedded single quotes', () => {
    expect(shellQuote('hello')).toBe("'hello'");
    expect(shellQuote("don't")).toBe("'don'\\''t'");
    expect(shellQuote('$(rm -rf /); `id`')).toBe("'$(rm -rf /); `id`'");
    expect(shellQuote('')).toBe("''");
  });
});

describe('psSingleQuote', () => {
  it('wraps strings in PowerShell single quotes and doubles embedded single quotes', () => {
    expect(psSingleQuote('C:\\work\\repo')).toBe("'C:\\work\\repo'");
    expect(psSingleQuote("it's")).toBe("'it''s'");
    expect(psSingleQuote('$(calc)')).toBe("'$(calc)'");
  });
});

describe('isSafeId', () => {
  it('accepts alphanumeric, underscore, and hyphen IDs up to 128 chars', () => {
    expect(isSafeId('svc-1_abc')).toBe(true);
    expect(isSafeId('a'.repeat(128))).toBe(true);
  });

  it('rejects empty, overlong, slash, dot, or non-string values', () => {
    for (const v of ['', 'a'.repeat(129), '../x', 'a/b', 'a.b', 'a b', null, 123]) {
      expect(isSafeId(v), String(v)).toBe(false);
    }
  });
});

describe('isSafeTmuxName', () => {
  it('accepts safe tmux session and window names', () => {
    for (const n of ['0', 'main', 'my-app', 'v1.2_beta', 'a'.repeat(64)]) {
      expect(isSafeTmuxName(n), n).toBe(true);
    }
  });

  it('rejects leading dash, colons, spaces, shell chars, and overlong names', () => {
    for (const n of ['', '-t', '-foo', 'a:b', 'a b', 'a;b', 'a/b', 'a'.repeat(65), null]) {
      expect(isSafeTmuxName(n), String(n)).toBe(false);
    }
  });
});

describe('isValidModelName', () => {
  it('accepts standard model identifiers', () => {
    for (const m of ['claude-opus-5', 'qwen/qwen3.6-27b', 'llama3:8b', 'org/model@v1']) {
      expect(isValidModelName(m), m).toBe(true);
    }
  });

  it('rejects whitespace, quotes, and shell metachars', () => {
    for (const m of ['', 'model;id', 'a b', "a'b", '$(id)', 'a'.repeat(129), null]) {
      expect(isValidModelName(m), String(m)).toBe(false);
    }
  });
});

describe('isSafeRepoUrl', () => {
  it('accepts https, http, ssh, and scp-style git URLs', () => {
    for (const u of [
      'https://github.com/org/repo.git',
      'http://git.local/org/repo',
      'ssh://git@git.unturf.com:2222/fox/app.git',
      'git@github.com:org/repo.git',
    ]) {
      expect(isSafeRepoUrl(u), u).toBe(true);
    }
  });

  it('rejects unsafe schemes, newlines, whitespace, and shell metachars', () => {
    for (const u of [
      '', 'file:///etc/passwd', 'ext::sh -c id', 'https://example.com/a;id',
      "https://example.com/a'b", 'https://example.com/a\nb', 'https://example.com/a b',
      'https://example.com/$(id)', null,
    ]) {
      expect(isSafeRepoUrl(u), String(u)).toBe(false);
    }
  });
});

describe('clampInt', () => {
  it('parses numbers and numeric strings and clamps to [min, max]', () => {
    expect(clampInt(24, 10, 1, 100)).toBe(24);
    expect(clampInt('24', 10, 1, 100)).toBe(24);
    expect(clampInt(' 42.9 ', 10, 1, 100)).toBe(42);
    expect(clampInt(0, 10, 1, 100)).toBe(1);
    expect(clampInt(-50, 10, 1, 100)).toBe(1);
    expect(clampInt(9999999, 10, 1, 100)).toBe(100);
    expect(clampInt('1e99', 10, 1, 100)).toBe(100);
  });

  it('returns fallback for NaN, Infinity, non-numeric strings, and nullish values', () => {
    for (const v of [NaN, Infinity, -Infinity, '', '   ', 'abc', '12px', null, undefined, {}]) {
      expect(clampInt(v, 24, 1, 100), String(v)).toBe(24);
    }
  });
});

describe('parseHostHeader and isAllowedHostHeader', () => {
  it('parses valid host headers with and without ports', () => {
    expect(parseHostHeader('localhost:3000')).toEqual({ hostname: 'localhost', port: '3000' });
    expect(parseHostHeader('[::1]:3000')).toEqual({ hostname: '::1', port: '3000' });
    expect(parseHostHeader('127.0.0.1')).toEqual({ hostname: '127.0.0.1', port: undefined });
  });

  it('rejects malformed host headers', () => {
    for (const h of ['', null, undefined, 'localhost:99999', 'localhost:0', 'a b', 'a@b', '::1', '[::1]:abc', 'localhost/path']) {
      expect(parseHostHeader(h as string), String(h)).toBeNull();
    }
  });

  it('allows loopback, IP literals, single-label/LAN hostnames, and configured hosts', () => {
    for (const h of [
      'localhost', 'localhost:3000', '127.0.0.1:3000', '[::1]:3000',
      '192.168.1.20:3000', '10.0.0.5:3000', '100.64.0.1:3000',
      'mybox:3000', 'mybox.local:3000', 'mybox.lan', 'box.tail123.ts.net:3000',
    ]) {
      expect(isAllowedHostHeader(h), h).toBe(true);
    }
    expect(isAllowedHostHeader('cammy.foxhop.net:3000', ['cammy.foxhop.net'])).toBe(true);
  });

  it('blocks DNS rebinding domains and invalid IPv4 octets', () => {
    for (const h of ['evil.example:3000', 'rebind.attacker.com', '999.0.0.1:3000', '']) {
      expect(isAllowedHostHeader(h), h).toBe(false);
    }
  });
});
