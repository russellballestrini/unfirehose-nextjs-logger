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

describe('security primitives', () => {
  it('validates hosts, ids, tmux names, model names, and repo urls', () => {
    expect(isValidHost('4090-ai.foxhop.net')).toBe(true);
    expect(isValidHost('-bad')).toBe(false);
    expect(isValidHost('host;rm -rf /')).toBe(false);
    expect(isValidHost(null)).toBe(false);

    expect(shellQuote("it's safe")).toBe("'it'\\''s safe'");
    expect(psSingleQuote("it's safe")).toBe("'it''s safe'");

    expect(isSafeId('abc_123-XYZ')).toBe(true);
    expect(isSafeId('')).toBe(false);
    expect(isSafeId('../escape')).toBe(false);

    expect(isSafeTmuxName('dev.session_1')).toBe(true);
    expect(isSafeTmuxName('-flag')).toBe(false);
    expect(isSafeTmuxName('bad name')).toBe(false);

    expect(isValidModelName('liquid/lfm-3-1.7b:free')).toBe(true);
    expect(isValidModelName('bad model')).toBe(false);

    expect(isSafeRepoUrl('https://github.com/org/repo.git')).toBe(true);
    expect(isSafeRepoUrl('git@github.com:org/repo.git')).toBe(true);
    expect(isSafeRepoUrl('ssh://git.unturf.com:2222/org/repo.git')).toBe(true);
    expect(isSafeRepoUrl('https://example.com/repo;whoami')).toBe(false);
    expect(isSafeRepoUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeRepoUrl('')).toBe(false);
  });

  it('clamps finite integers from numbers or strings and falls back safely', () => {
    expect(clampInt(50, 10, 1, 100)).toBe(50);
    expect(clampInt(999, 10, 1, 100)).toBe(100);
    expect(clampInt(-5, 10, 1, 100)).toBe(1);
    expect(clampInt(' 42.9 ', 10, 1, 100)).toBe(42);
    expect(clampInt('', 10, 1, 100)).toBe(10);
    expect(clampInt('nan', 10, 1, 100)).toBe(10);
    expect(clampInt(Infinity, 10, 1, 100)).toBe(10);
    expect(clampInt(null, 10, 1, 100)).toBe(10);
  });
});

describe('parseHostHeader', () => {
  it('parses hostnames, IPv4, and bracketed IPv6 with optional valid ports', () => {
    expect(parseHostHeader('localhost:3000')).toEqual({ hostname: 'localhost', port: '3000' });
    expect(parseHostHeader('127.0.0.1:3000')).toEqual({ hostname: '127.0.0.1', port: '3000' });
    expect(parseHostHeader('NEOBLANKA')).toEqual({ hostname: 'neoblanka', port: undefined });
    expect(parseHostHeader('[::1]:3000')).toEqual({ hostname: '::1', port: '3000' });
    expect(parseHostHeader('[fe80::1]')).toEqual({ hostname: 'fe80::1', port: undefined });
  });

  it('rejects malformed, oversized, unbracketed IPv6, and invalid-port headers', () => {
    expect(parseHostHeader(null)).toBeNull();
    expect(parseHostHeader('')).toBeNull();
    expect(parseHostHeader('   ')).toBeNull();
    expect(parseHostHeader('a'.repeat(261))).toBeNull();
    expect(parseHostHeader('evil.com/path')).toBeNull();
    expect(parseHostHeader('::1')).toBeNull();
    expect(parseHostHeader('[notipv6]')).toBeNull();
    expect(parseHostHeader('[::1]:99999')).toBeNull();
    expect(parseHostHeader('localhost:0')).toBeNull();
    expect(parseHostHeader('localhost:abc')).toBeNull();
    expect(parseHostHeader(':3000')).toBeNull();
  });
});

describe('isAllowedHostHeader', () => {
  it('allows loopback, valid IPv4/IPv6 literals, single-label, LAN FQDNs, and extra configured hosts', () => {
    expect(isAllowedHostHeader('localhost:3000')).toBe(true);
    expect(isAllowedHostHeader('[::1]:3000')).toBe(true);
    expect(isAllowedHostHeader('127.0.0.1:3000')).toBe(true);
    expect(isAllowedHostHeader('192.168.1.50:3000')).toBe(true);
    expect(isAllowedHostHeader('[fd00::42]:3000')).toBe(true);
    expect(isAllowedHostHeader('neoblanka:3000')).toBe(true);
    expect(isAllowedHostHeader('box.local:3000')).toBe(true);
    expect(isAllowedHostHeader('node.tail1234.ts.net')).toBe(true);
    expect(isAllowedHostHeader('dash.foxhop.net:3000', ['dash.foxhop.net'])).toBe(true);
  });

  it('blocks public domains and invalid IPv4 octets to prevent DNS rebinding', () => {
    expect(isAllowedHostHeader('attacker.example.com:3000')).toBe(false);
    expect(isAllowedHostHeader('999.999.1.1:3000')).toBe(false);
    expect(isAllowedHostHeader(null)).toBe(false);
    expect(isAllowedHostHeader('evil.com', ['other.com'])).toBe(false);
  });
});
