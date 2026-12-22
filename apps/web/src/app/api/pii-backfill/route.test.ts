import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTestDb } from '@unturf/unfirehose/test/db-helper';
import { compressText, blockTextSql, blockToolInputSql } from '@unturf/unfirehose/db/block-cold';

let db = createTestDb();
vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));

const { POST } = await import('./route');

function seedFixture() {
  db.prepare(
    `INSERT INTO projects (id, name, display_name) VALUES (1, '-home-fox-git-demo', 'demo')`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, session_uuid, project_id, first_prompt)
     VALUES (1, 'sess-1', 1, ?)`,
  ).run('Contact alice@acme.org about AcmeSecretCorp at /home/fox/git/demo');
  db.prepare(
    `INSERT INTO messages (id, session_id, type, timestamp)
     VALUES (10, 1, 'assistant', '2026-01-01T00:00:00.000Z')`,
  ).run();

  const apiKey = 'sk-ant-' + 'api03-' + 'Zq8xW2vB7nM4kL9pR3tY6uE1oA5sD0fG';
  const hfToken = 'hf' + '_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ1234';

  // Hot block with email + API key in text_content and secret + path in tool_input
  db.prepare(
    `INSERT INTO content_blocks (id, message_id, position, block_type, text_content, tool_input, cold)
     VALUES (100, 10, 0, 'tool_use', ?, ?, 0)`,
  ).run(
    `Email bob@example.com with key ${apiKey} for AcmeSecretCorp`,
    JSON.stringify({ cmd: `export HF_TOKEN=${hfToken} && ls /home/fox/git/demo` }),
  );

  // Cold block with secret in both text_content and tool_input
  const coldText = `Cold note with token ${hfToken}`;
  const coldInput = JSON.stringify({ url: 'postgres://svc:Sup3rS3cretPw@db.internal:5432/app' });
  db.prepare(
    `INSERT INTO content_blocks (id, message_id, position, block_type, text_content, tool_input, cold)
     VALUES (101, 10, 1, 'tool_use', NULL, NULL, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO content_blocks_cold (block_id, codec, text_z, tool_input_z, raw_bytes)
     VALUES (101, 'br', ?, ?, ?)`,
  ).run(
    compressText(coldText),
    compressText(coldInput),
    Buffer.byteLength(coldText) + Buffer.byteLength(coldInput),
  );
}

const postJson = (body?: unknown) =>
  POST(
    new Request('http://localhost:3000/api/pii-backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
    }),
  );

describe('POST /api/pii-backfill', () => {
  beforeEach(() => {
    db = createTestDb();
    seedFixture();
  });

  it('preserves default PII-only behavior with zero body', async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.dryRun).toBe(false);
    expect(data.blocksModified).toBe(1);
    expect(data.toolInputsModified).toBe(0);
    expect(data.sessionsModified).toBe(1);
    expect(data.replacementsByType).toEqual({ email: 2 });
    expect(data.totalReplacements).toBe(2);
    expect(data.piiReplacementsAdded).toBe(2);

    const hot = db.prepare('SELECT text_content, tool_input FROM content_blocks WHERE id = 100').get() as {
      text_content: string;
      tool_input: string;
    };
    expect(hot.text_content).toContain('__EMAIL_1__');
    expect(hot.text_content).toContain('sk-ant-'); // secrets untouched in default mode
    expect(hot.tool_input).toContain('hf_'); // tool_input untouched in default mode
  });

  it('dryRun returns exact counts without mutating the database', async () => {
    const beforeBlock = db.prepare('SELECT text_content, tool_input FROM content_blocks WHERE id = 100').get();
    const beforeSession = db.prepare('SELECT first_prompt FROM sessions WHERE id = 1').get();

    const res = await postJson({
      includeSecrets: true,
      obfuscatePaths: true,
      customTerms: ['AcmeSecretCorp'],
      dryRun: true,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.dryRun).toBe(true);
    expect(data.blocksModified).toBe(2);
    expect(data.toolInputsModified).toBe(2);
    expect(data.sessionsModified).toBe(1);
    expect(data.totalReplacements).toBeGreaterThanOrEqual(7);
    expect(data.piiReplacementsAdded).toBe(0);
    expect(data.replacementsByType.api_key).toBeGreaterThanOrEqual(3);
    expect(data.replacementsByType.url_credentials).toBe(1);
    expect(data.replacementsByType.custom).toBe(2);
    expect(data.replacementsByType.home_path).toBeGreaterThanOrEqual(2);

    // Database must be completely untouched
    expect(db.prepare('SELECT text_content, tool_input FROM content_blocks WHERE id = 100').get()).toEqual(beforeBlock);
    expect(db.prepare('SELECT first_prompt FROM sessions WHERE id = 1').get()).toEqual(beforeSession);
    const piiCount = (db.prepare('SELECT COUNT(*) AS n FROM pii_replacements').get() as { n: number }).n;
    expect(piiCount).toBe(0);
  });

  it('scrubs secrets, tool_input (hot + cold), paths, and custom terms when requested', async () => {
    const res = await postJson({
      includeSecrets: true,
      obfuscatePaths: true,
      customTerms: ['AcmeSecretCorp'],
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.blocksModified).toBe(2);
    expect(data.toolInputsModified).toBe(2);
    expect(data.sessionsModified).toBe(1);
    expect(data.piiReplacementsAdded).toBe(data.totalReplacements);

    // Verify hot block
    const hot = db.prepare('SELECT text_content, tool_input FROM content_blocks WHERE id = 100').get() as {
      text_content: string;
      tool_input: string;
    };
    expect(hot.text_content).toContain('__EMAIL_1__');
    expect(hot.text_content).toContain('__API_KEY_1__');
    expect(hot.text_content).toContain('__CUSTOM_1__');
    expect(hot.text_content).not.toContain('sk-ant-');
    expect(hot.text_content).not.toContain('AcmeSecretCorp');
    expect(hot.tool_input).not.toContain('hf_');
    expect(hot.tool_input).not.toContain('/home/fox');
    expect(hot.tool_input).toContain('/workspace/git/demo');

    // Verify cold block (repacked)
    const cold = db.prepare(
      `SELECT ${blockTextSql('cb')} AS text_content, ${blockToolInputSql('cb')} AS tool_input
       FROM content_blocks cb WHERE cb.id = 101`,
    ).get() as { text_content: string; tool_input: string };
    expect(cold.text_content).toContain('__API_KEY_1__');
    expect(cold.text_content).not.toContain('hf_');
    expect(cold.tool_input).toContain('__URL_CREDENTIALS_1__');
    expect(cold.tool_input).not.toContain('Sup3rS3cretPw');

    // Verify session first_prompt
    const sess = db.prepare('SELECT first_prompt FROM sessions WHERE id = 1').get() as { first_prompt: string };
    expect(sess.first_prompt).toContain('__EMAIL_1__');
    expect(sess.first_prompt).toContain('__CUSTOM_1__');
    expect(sess.first_prompt).toContain('/workspace/git/demo');
    expect(sess.first_prompt).not.toContain('alice@acme.org');

    // Verify hashed replacements recorded in pii_replacements (never raw secrets)
    const rows = db.prepare('SELECT original_hash, token, pii_type FROM pii_replacements').all() as Array<{
      original_hash: string;
      token: string;
      pii_type: string;
    }>;
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const r of rows) {
      expect(r.original_hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('rejects malformed JSON request body with 400', async () => {
    const res = await POST(
      new Request('http://localhost:3000/api/pii-backfill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json',
      }),
    );
    expect(res.status).toBe(400);
  });
});
