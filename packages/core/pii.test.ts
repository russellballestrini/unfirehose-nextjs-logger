import { describe, it, expect } from 'vitest';
import {
  sanitizePII,
  redactForExport,
  redactSecretsAndPII,
  findSecrets,
  mayHoldSecret,
  redactSecrets,
  auditSuspiciousStrings,
} from './pii';

describe('redactSecrets PEM private keys', () => {
  const PEM_BODY = 'MIIEowIBAAKCAQEAv3rY5eCrEtKeYmAtErIaL9x8y7z6w5v4u3t2s1r0';
  const RSA_PEM = [
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    PEM_BODY,
    'secondLineOfKeyMaterial1234567890abcdef',
    '-----END ' + 'RSA PRIVATE KEY-----',
  ].join('\n');

  it('redacts the full PEM private key block through END marker and keeps surrounding text', () => {
    const input = `before\n${RSA_PEM}\nafter`;
    const redacted = redactSecrets(input);
    expect(redacted).toBe('before\n__SECRET_PRIVATE_KEY__\nafter');
    expect(redacted).not.toContain(PEM_BODY);
    expect(findSecrets(input)).toHaveLength(1);
  });

  it('redacts truncated PEM blocks through end of string', () => {
    const truncated = 'prefix\n-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\n' + PEM_BODY + '\nmoreKeyBytes';
    const redacted = redactSecrets(truncated);
    expect(redacted).toBe('prefix\n__SECRET_PRIVATE_KEY__');
    expect(redacted).not.toContain(PEM_BODY);
  });

  it('redacts multiple PEM blocks independently without swallowing text between them', () => {
    const pgp = '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----\n' + PEM_BODY + '\n-----END ' + 'PGP PRIVATE KEY BLOCK-----';
    const input = `${RSA_PEM}\nbetween\n${pgp}`;
    expect(redactSecrets(input)).toBe('__SECRET_PRIVATE_KEY__\nbetween\n__SECRET_PRIVATE_KEY__');
  });
});

describe('redactForExport', () => {
  it('leaves plain text alone', () => {
    expect(redactForExport('Tests 148 passed, see src/routes.ts:42')).toEqual({ text: 'Tests 148 passed, see src/routes.ts:42', counts: {} });
    expect(redactForExport('')).toEqual({ text: '', counts: {} });
  });

  it('gives one value one token within a text, and counts every occurrence', () => {
    const { text, counts } = redactForExport('/home/fox/a and /home/fox/b and /Users/kit/c');
    expect(text).toBe('/home/__HOME_PATH_1__/a and /home/__HOME_PATH_1__/b and /Users/__HOME_PATH_2__/c');
    expect(counts).toEqual({ home_path: 3 });
  });

  it('keeps a URL host when it takes the password, and does not read the token as an email', () => {
    const { text, counts } = redactForExport('postgres://app:' + 's3cr3t-pass' + '@db.example.com:5432/x');
    expect(text).toBe('postgres://app:__URL_CREDENTIALS_1__@db.example.com:5432/x');
    expect(counts).toEqual({ url_credentials: 1 });
  });

  it('does not take ordinary words that start like a key', () => {
    const text = 'the task-runner-for-our-nightly-builds and risk-assessment-documentation-pages';
    expect(redactForExport(text).text).toBe(text);
  });

  it('is idempotent: a redacted text redacts to itself', () => {
    const once = redactForExport('key ' + 'sk-ant-' + 'a'.repeat(30) + ' mail a@b.example token=' + 'abcdefgh1234').text;
    expect(redactForExport(once)).toEqual({ text: once, counts: {} });
  });
});

describe('sanitizePII', () => {
  it('returns unchanged text when no PII present', () => {
    const text = 'This is a normal message about code.';
    const { sanitized, replacements } = sanitizePII(text);
    expect(sanitized).toBe(text);
    expect(replacements).toHaveLength(0);
  });

  it('returns empty results for empty/null input', () => {
    expect(sanitizePII('').sanitized).toBe('');
    expect(sanitizePII('').replacements).toHaveLength(0);
  });

  describe('credit cards', () => {
    it('replaces card number with spaces', () => {
      const { sanitized, replacements } = sanitizePII(
        'My card is 4111 1111 1111 1111 please charge it'
      );
      expect(sanitized).toContain('__CREDIT_CARD_1__');
      expect(sanitized).not.toContain('4111');
      expect(replacements).toHaveLength(1);
      expect(replacements[0].piiType).toBe('credit_card');
    });

    it('replaces card number with dashes', () => {
      const { sanitized } = sanitizePII('Card: 5500-0000-0000-0004');
      expect(sanitized).toContain('__CREDIT_CARD_1__');
    });

    it('replaces card number without separators', () => {
      const { sanitized } = sanitizePII('Card: 4111111111111111');
      expect(sanitized).toContain('__CREDIT_CARD_1__');
    });

    it('replaces multiple cards with incrementing counters', () => {
      const { sanitized, replacements } = sanitizePII(
        'Cards: 4111111111111111 and 5500000000000004'
      );
      expect(sanitized).toContain('__CREDIT_CARD_1__');
      expect(sanitized).toContain('__CREDIT_CARD_2__');
      expect(replacements).toHaveLength(2);
    });
  });

  describe('SSN', () => {
    it('replaces SSN format', () => {
      const { sanitized, replacements } = sanitizePII('SSN: 123-45-6789');
      expect(sanitized).toBe('SSN: __SSN_1__');
      expect(replacements[0].piiType).toBe('ssn');
    });

    it('replaces multiple SSNs with incrementing counters', () => {
      const { sanitized } = sanitizePII(
        'SSNs: 123-45-6789 and 987-65-4321'
      );
      expect(sanitized).toContain('__SSN_1__');
      expect(sanitized).toContain('__SSN_2__');
    });

    it('does not match non-SSN patterns', () => {
      const { replacements } = sanitizePII('Version 1.2.3-45-6789abc');
      const ssnMatches = replacements.filter((r) => r.piiType === 'ssn');
      expect(ssnMatches).toHaveLength(0);
    });
  });

  describe('phone numbers', () => {
    it('replaces (NNN) NNN-NNNN format', () => {
      const { sanitized } = sanitizePII('Call (555) 867-5309');
      expect(sanitized).toContain('__PHONE_1__');
    });

    it('replaces NNN-NNN-NNNN format', () => {
      const { sanitized } = sanitizePII('Phone: 555-867-5309');
      expect(sanitized).toContain('__PHONE_1__');
    });

    it('replaces +1 prefixed numbers', () => {
      const { sanitized } = sanitizePII('Call +1-555-867-5309');
      expect(sanitized).toContain('__PHONE_1__');
    });

    it('replaces dot-separated format', () => {
      const { sanitized } = sanitizePII('Ph: 555.867.5309');
      expect(sanitized).toContain('__PHONE_1__');
    });

    it('replaces +1 with no separator', () => {
      const { sanitized } = sanitizePII('Call +15558675309');
      expect(sanitized).toContain('__PHONE_1__');
    });
  });

  describe('email', () => {
    it('replaces email addresses', () => {
      const { sanitized, replacements } = sanitizePII(
        'Email me at user@example.com for details'
      );
      expect(sanitized).toBe('Email me at __EMAIL_1__ for details');
      expect(replacements[0].piiType).toBe('email');
    });

    it('replaces multiple emails with incrementing counters', () => {
      const { sanitized } = sanitizePII(
        'CC: alice@test.org and bob@test.org'
      );
      expect(sanitized).toContain('__EMAIL_1__');
      expect(sanitized).toContain('__EMAIL_2__');
    });
  });

  describe('IPv4 addresses', () => {
    it('replaces public IPv4 addresses', () => {
      const { sanitized, replacements } = sanitizePII(
        'Server at 8.8.8.8 is reachable'
      );
      expect(sanitized).toBe('Server at __IP_1__ is reachable');
      expect(replacements).toHaveLength(1);
      expect(replacements[0].piiType).toBe('ip');
    });

    it('replaces multiple public IPs with incrementing counters', () => {
      const { sanitized } = sanitizePII(
        'DNS: 8.8.8.8 and 1.1.1.1'
      );
      expect(sanitized).toContain('__IP_1__');
      expect(sanitized).toContain('__IP_2__');
    });

    it('does NOT replace 127.0.0.1 (loopback)', () => {
      const { sanitized, replacements } = sanitizePII(
        'Listening on 127.0.0.1:3000'
      );
      expect(sanitized).toContain('127.0.0.1');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });

    it('does NOT replace 0.0.0.0', () => {
      const { replacements } = sanitizePII('Bind to 0.0.0.0');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });

    it('does NOT replace 192.168.x.x (private)', () => {
      const { replacements } = sanitizePII('Router at 192.168.1.1');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });

    it('does NOT replace 10.x.x.x (private)', () => {
      const { replacements } = sanitizePII('VPN at 10.0.0.1');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });

    it('does NOT replace 172.16-31.x.x (private)', () => {
      const { replacements } = sanitizePII('Docker at 172.17.0.2');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });

    it('does NOT replace 169.254.x.x (link-local)', () => {
      const { replacements } = sanitizePII('Link-local 169.254.1.1');
      const ipMatches = replacements.filter((r) => r.piiType === 'ip');
      expect(ipMatches).toHaveLength(0);
    });
  });

  describe('mixed PII', () => {
    it('handles multiple PII types in one text', () => {
      const { sanitized, replacements } = sanitizePII(
        'Contact: 555-867-5309, email user@test.com, SSN 123-45-6789'
      );
      expect(sanitized).toContain('__PHONE_1__');
      expect(sanitized).toContain('__EMAIL_1__');
      expect(sanitized).toContain('__SSN_1__');
      expect(replacements).toHaveLength(3);
    });

    it('handles PII types including IP in mixed text', () => {
      const { sanitized, replacements } = sanitizePII(
        'User user@corp.com from 203.0.113.5 called 555-867-5309'
      );
      expect(sanitized).toContain('__EMAIL_1__');
      expect(sanitized).toContain('__IP_1__');
      expect(sanitized).toContain('__PHONE_1__');
      expect(replacements).toHaveLength(3);
    });

    it('counters are per-type', () => {
      const { replacements } = sanitizePII(
        'Phones: 555-867-5309 and 415-555-0199. Emails: a@b.com and c@d.com'
      );
      const phones = replacements.filter((r) => r.piiType === 'phone');
      const emails = replacements.filter((r) => r.piiType === 'email');
      expect(phones).toHaveLength(2);
      expect(emails).toHaveLength(2);
      expect(phones[0].token).toBe('__PHONE_1__');
      expect(phones[1].token).toBe('__PHONE_2__');
      expect(emails[0].token).toBe('__EMAIL_1__');
      expect(emails[1].token).toBe('__EMAIL_2__');
    });
  });

  describe('hashing', () => {
    it('generates consistent SHA-256 hashes for same input', () => {
      const r1 = sanitizePII('SSN: 123-45-6789');
      const r2 = sanitizePII('SSN: 123-45-6789');
      expect(r1.replacements[0].originalHash).toBe(
        r2.replacements[0].originalHash
      );
    });

    it('generates different hashes for different values', () => {
      const r1 = sanitizePII('SSN: 123-45-6789');
      const r2 = sanitizePII('SSN: 987-65-4321');
      expect(r1.replacements[0].originalHash).not.toBe(
        r2.replacements[0].originalHash
      );
    });

    it('hash is a 64-character hex string', () => {
      const { replacements } = sanitizePII('Email: test@example.com');
      expect(replacements[0].originalHash).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('preserves non-PII content', () => {
    it('does not match git hashes', () => {
      const { replacements } = sanitizePII(
        'Commit abc123def456 on branch main'
      );
      expect(replacements).toHaveLength(0);
    });

    it('does not match timestamps', () => {
      const { replacements } = sanitizePII('2026-03-04T19:12:05.000Z');
      expect(replacements).toHaveLength(0);
    });

    it('does not match port numbers', () => {
      const { replacements } = sanitizePII('localhost:3000');
      expect(replacements).toHaveLength(0);
    });

    it('does not match short numeric constants', () => {
      // 12 digits or fewer should not match credit card pattern (needs 13+)
      const { replacements } = sanitizePII(
        'const MAX_RETRIES = 123456789012;'
      );
      const ccMatches = replacements.filter(
        (r) => r.piiType === 'credit_card'
      );
      expect(ccMatches).toHaveLength(0);
    });
  });
});

describe('expanded GitLeaks-grade secret patterns', () => {
  const rand = 'Zq8xW2vB7nM4kL9pR3tY6uE1oA5sD0fGh2Jk9Mn4Pq';
  const hex48 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9' + '.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

  const secretCases: Array<[string, string]> = [
    ['anthropic_key', 'sk-ant-' + 'api03-' + rand.slice(0, 32)],
    ['openrouter_key', 'sk-or-' + 'v1-' + hex48],
    ['openai_key', 'sk-' + 'proj-' + rand.slice(0, 36)],
    ['openai_key', 'sk-' + 'svcacct-' + rand.slice(0, 36)],
    ['google_api_key', 'AIza' + rand.slice(0, 35)],
    ['github_token', 'ghp' + '_' + rand.slice(0, 36)],
    ['github_token', 'github_pat' + '_' + (rand + rand).slice(0, 62)],
    ['gitlab_token', 'glpat' + '-' + rand.slice(0, 24)],
    ['aws_access_key', 'AKIA' + 'IOSFODNN7EXAMPLE'],
    ['aws_access_key', 'ASIA' + 'IOSFODNN7EXAMPLE'],
    ['stripe_key', 'sk_' + 'live_' + rand.slice(0, 26)],
    ['stripe_key', 'rk_' + 'test_' + rand.slice(0, 26)],
    ['slack_token', 'xox' + 'b-' + rand.slice(0, 20)],
    ['huggingface_token', 'hf' + '_' + rand.slice(0, 24)],
    ['groq_key', 'gsk' + '_' + rand.slice(0, 24)],
    ['perplexity_key', 'pplx' + '-' + rand.slice(0, 32)],
    ['npm_token', 'npm' + '_' + rand.slice(0, 36)],
    ['pypi_token', 'pypi' + '-' + (rand + rand).slice(0, 44)],
    ['sendgrid_key', 'SG.' + rand.slice(0, 22) + '.' + (rand + rand).slice(0, 43)],
    ['jwt', jwt],
    ['basic_auth', 'Authorization: Basic ' + 'dXNlcjpwYXNzd29yZDEyMw=='],
    ['db_url_password', 'postgresql://app:' + 'S3cr3tDbPw99' + '@db.internal:5432/prod'],
    ['db_url_password', 'mongodb+srv://admin:' + 'M0ngoP4ss88' + '@cluster.example.net/app'],
    ['db_url_password', 'rediss://default:' + 'R3disAuth77' + '@cache.internal:6379'],
    ['assigned_secret', 'WEBHOOK_SECRET=' + 'Wh9kL2mN4pQ6rS8t'],
  ];

  it.each(secretCases)('detects %s in findSecrets, mayHoldSecret, and redactForExport', (kind, sample) => {
    expect(mayHoldSecret(sample)).toBe(true);
    expect(findSecrets(sample).map((s) => s.kind)).toContain(kind);
    const exported = redactForExport(sample);
    expect(Object.keys(exported.counts).length).toBeGreaterThan(0);
    expect(exported.text).not.toBe(sample);
  });

  it('redacts PGP private key blocks in redactForExport', () => {
    const pgp = '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----\n' + rand + '\n-----END ' + 'PGP PRIVATE KEY BLOCK-----';
    const res = redactForExport(`start\n${pgp}\nend`);
    expect(res.text).toBe('start\n__PRIVATE_KEY_1__\nend');
    expect(res.counts.private_key).toBe(1);
  });
});

describe('redactForExport options', () => {
  it('obfuscatePaths rewrites Unix, macOS, Windows, encoded paths, and projectRoot consistently', () => {
    const input = [
      'unix: /home/fox/git/myapp/src/a.ts',
      'mac: /Users/alice/projects/b.ts',
      'win: C:\\Users\\bob\\work\\c.ts',
      'enc: -home-fox-git-myapp',
    ].join('\n');

    const res = redactForExport(input, {
      obfuscatePaths: true,
      projectRoot: '/home/fox/git/myapp',
      projectSlug: 'myapp',
    });

    expect(res.text).toContain('unix: /workspace/myapp/src/a.ts');
    expect(res.text).toContain('mac: /workspace/myapp/projects/b.ts');
    expect(res.text).toContain('win: /workspace/myapp/work/c.ts');
    expect(res.text).toContain('enc: -workspace-myapp-git-myapp');
    expect(res.text).not.toContain('fox');
    expect(res.text).not.toContain('alice');
    expect(res.text).not.toContain('bob');
    expect(res.counts.home_path).toBe(4);
  });

  it('obfuscatePaths defaults to /workspace when projectSlug is omitted', () => {
    const res = redactForExport('/home/fox/notes.txt', { obfuscatePaths: true });
    expect(res.text).toBe('/workspace/notes.txt');
    expect(res.counts.home_path).toBe(1);
  });

  it('customTerms replaces case-insensitively, ignores < 3 char terms, and keeps consistent tokens', () => {
    const input = 'Deploy Acme Corp (acme corp) to acme.internal with id ab';
    const res = redactForExport(input, {
      customTerms: ['ab', '', '  ', 'Acme', 'Acme Corp', 'acme.internal'],
    });
    expect(res.text).toBe('Deploy __CUSTOM_1__ (__CUSTOM_1__) to __CUSTOM_2__ with id ab');
    expect(res.counts.custom).toBe(3);
  });

  it('capturePreviews returns already-redacted context snippets and never raw secrets', () => {
    const rawKey = 'hf' + '_' + 'Zq8xW2vB7nM4kL9pR3tY6uE1';
    const input = `Configuring client with token ${rawKey} for user@example.com in AcmeCorp`;
    const res = redactForExport(input, {
      customTerms: ['AcmeCorp'],
      capturePreviews: true,
    });
    expect(res.previews).toBeDefined();
    expect(res.previews!.length).toBe(3);
    for (const p of res.previews!) {
      expect(p.snippet).not.toContain(rawKey);
      expect(p.snippet).not.toContain('user@example.com');
      expect(p.snippet).not.toContain('AcmeCorp');
      expect(p.snippet).toContain(p.token);
    }
    expect(res.previews!.map((p) => p.kind)).toEqual(
      expect.arrayContaining(['api_key', 'email', 'custom']),
    );
  });
});

describe('redactSecretsAndPII', () => {
  it('redacts secrets and PII with hashed replacements and leaves home paths alone unless obfuscatePaths is true', () => {
    const key = 'gsk' + '_' + 'Zq8xW2vB7nM4kL9pR3tY6uE1';
    const input = `Run /home/fox/script.sh with ${key} and alice@example.com for InternalHost`;

    const withoutPaths = redactSecretsAndPII(input, { customTerms: ['InternalHost'] });
    expect(withoutPaths.sanitized).toContain('/home/fox/script.sh');
    expect(withoutPaths.sanitized).toContain('__API_KEY_1__');
    expect(withoutPaths.sanitized).toContain('__EMAIL_1__');
    expect(withoutPaths.sanitized).toContain('__CUSTOM_1__');
    expect(withoutPaths.replacements).toHaveLength(3);
    for (const r of withoutPaths.replacements) {
      expect(r.originalHash).toMatch(/^[0-9a-f]{64}$/);
    }

    const withPaths = redactSecretsAndPII(input, { obfuscatePaths: true });
    expect(withPaths.sanitized).toContain('/workspace/script.sh');
    expect(withPaths.sanitized).not.toContain('/home/fox');
  });
});

describe('auditSuspiciousStrings', () => {
  it('flags leftover high-entropy strings with masked preview and never raw values', () => {
    const mystery = 'v9K2mP7qR4sT8wX1yZ5aB3cD6eF0gH';
    const text = `Connecting using custom header ${mystery} on startup`;
    const findings = auditSuspiciousStrings(text);
    expect(findings).toHaveLength(1);
    expect(findings[0].masked).toBe('v9K2…eF0gH'.slice(0, 4) + '…' + mystery.slice(-4));
    expect(findings[0].entropy).toBeGreaterThanOrEqual(4.0);
    expect(findings[0].snippet).toContain(findings[0].masked);
    expect(findings[0].snippet).not.toContain(mystery);
  });

  it('skips URLs, UUIDs, pure hex SHAs, file paths, and redaction placeholders', () => {
    const safe = [
      'https://api.example.com/v1/sessions/9f8e7d6c5b4a3210fedcba9876543210',
      '550e8400-e29b-41d4-a716-446655440000',
      'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4',
      '/workspace/project/src/components/TrainingExportPanel.tsx',
      'src/app/api/pii-backfill/route.ts',
      '__API_KEY_1__ __SECRET_ASSIGNED_SECRET__',
    ].join(' ');
    expect(auditSuspiciousStrings(safe)).toEqual([]);
  });

  it('respects maxFindings limit', () => {
    const a = 'a1B2c3D4e5F6g7H8i9J0k1L2m3';
    const b = 'z9Y8x7W6v5U4t3S2r1Q0p9O8n7';
    const findings = auditSuspiciousStrings(`${a} ${b}`, 1);
    expect(findings).toHaveLength(1);
  });
});
