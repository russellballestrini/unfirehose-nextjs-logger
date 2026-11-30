/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestDb } from '@unturf/unfirehose/test/db-helper';

const db = createTestDb();

vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));
vi.mock('@unturf/unfirehose/db/ingest', () => ({
  getAllSettings: () => {
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const map: Record<string, string> = {};
    for (const r of rows) map[r.key] = r.value;
    return map;
  },
  setSetting: (key: string, value: string) => {
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").run(key, value);
  },
  deleteSetting: (key: string) => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  },
}));

vi.mock('os', () => ({ userInfo: () => ({ username: 'testuser' }) }));

const { GET, POST, DELETE: DELETE_handler } = await import('./route');

function req(url: string, opts?: { method?: string; body?: any }) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: opts?.method ?? 'GET',
    ...(opts?.body ? { body: JSON.stringify(opts.body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
}

beforeEach(() => {
  db.exec('DELETE FROM settings');
});

describe('GET /api/settings', () => {
  it('returns empty settings with system username', async () => {
    const res = await GET();
    const data = await res.json();
    expect(data._system_username).toBe('testuser');
  });

  it('returns saved settings', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('theme_accent_color', '#ff0000')").run();
    const res = await GET();
    const data = await res.json();
    expect(data.theme_accent_color).toBe('#ff0000');
  });

  it('masks secret setting keys while leaving public/non-secret keys intact', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('unsandbox_secret_key', 'unsb-sk-1234567890abcd')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('llm_commit_api_key', 'sk-short')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('auth_token', '')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('db_password', 'supersecretpass')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('ssh_private_key', '-----BEGIN KEY-----xyz9')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('unsandbox_public_key', 'unsb-pk-public')").run();

    const res = await GET();
    const data = await res.json();
    expect(data.unsandbox_secret_key).toBe('****abcd');
    expect(data.llm_commit_api_key).toBe('****');
    expect(data.auth_token).toBe('');
    expect(data.db_password).toBe('****pass');
    expect(data.ssh_private_key).toBe('****xyz9');
    expect(data.unsandbox_public_key).toBe('unsb-pk-public');
  });
});

describe('POST /api/settings', () => {
  it('sets a setting', async () => {
    const res = await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'set', key: 'test_key', value: 'test_value' },
    }));
    const data = await res.json();
    expect(data.ok).toBe(true);

    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('test_key') as any;
    expect(row.value).toBe('test_value');
  });

  it('overwrites existing setting', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('existing', 'old')").run();
    await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'set', key: 'existing', value: 'new' },
    }));
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('existing') as any;
    expect(row.value).toBe('new');
  });

  it('ignores masked placeholder writes to secret keys so stored secrets are not clobbered', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('unsandbox_secret_key', 'real-secret-value-9999')").run();
    const res = await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'set', key: 'unsandbox_secret_key', value: '****9999' },
    }));
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.skipped).toBe(true);

    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('unsandbox_secret_key') as any;
    expect(row.value).toBe('real-secret-value-9999');
  });

  it('allows updating a secret key with a real value and masks the echoed response', async () => {
    const res = await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'set', key: 'llm_commit_api_key', value: 'sk-brand-new-secret-key' },
    }));
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.value).toBe('****-key');

    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('llm_commit_api_key') as any;
    expect(row.value).toBe('sk-brand-new-secret-key');
  });

  it('skips masked secret values during bulk_set while saving other settings', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('unsandbox_secret_key', 'original-secret-value')").run();
    const res = await POST(req('/api/settings', {
      method: 'POST',
      body: {
        action: 'bulk_set',
        settings: {
          unsandbox_secret_key: '****alue',
          theme_accent_color: '#00ff00',
        },
      },
    }));
    expect((await res.json()).ok).toBe(true);
    const secret = db.prepare('SELECT value FROM settings WHERE key = ?').get('unsandbox_secret_key') as any;
    const color = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme_accent_color') as any;
    expect(secret.value).toBe('original-secret-value');
    expect(color.value).toBe('#00ff00');
  });

  it('stores and returns energy_provider_nodes JSON map unmasked', async () => {
    const mapJson = JSON.stringify({ qwen: 'gpu-4090.local', ollama: 'ryu' });
    const postRes = await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'set', key: 'energy_provider_nodes', value: mapJson },
    }));
    const postData = await postRes.json();
    expect(postData.ok).toBe(true);
    expect(postData.value).toBe(mapJson);

    const getRes = await GET();
    const getData = await getRes.json();
    expect(getData.energy_provider_nodes).toBe(mapJson);
  });

  it('deletes a setting via action', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('to_delete', 'bye')").run();
    await POST(req('/api/settings', {
      method: 'POST',
      body: { action: 'delete', key: 'to_delete' },
    }));
    const row = db.prepare('SELECT * FROM settings WHERE key = ?').get('to_delete');
    expect(row).toBeUndefined();
  });
});

describe('DELETE /api/settings', () => {
  it('deletes a setting', async () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('del_key', 'val')").run();
    const res = await DELETE_handler(req('/api/settings', {
      method: 'DELETE',
      body: { key: 'del_key' },
    }));
    const data = await res.json();
    expect(data.ok).toBe(true);
  });
});
