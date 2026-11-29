import { describe, it, expect, beforeEach, vi } from 'vitest';

const settings: Record<string, string> = {};
vi.mock('@unturf/unfirehose/db/ingest', () => ({
  getSetting: (k: string) => settings[k] ?? null,
  setSetting: (k: string, v: string) => { settings[k] = v; },
}));

const { GET, POST, OPTIONS } = await import('./route');

beforeEach(() => {
  for (const k of Object.keys(settings)) delete settings[k];
});

describe('/api/usage/extra', () => {
  it('does not emit Access-Control-Allow-Origin wildcard on GET, POST, or OPTIONS', async () => {
    expect((await OPTIONS()).headers.get('access-control-allow-origin')).toBeNull();
    expect((await GET()).headers.get('access-control-allow-origin')).toBeNull();
    const postRes = await POST({ json: async () => ({ spent: 12, limit: 100 }) } as never);
    expect(postRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(await postRes.json()).toEqual({ ok: true });
    expect(settings.extra_usage_spent).toBe('12');
    expect(settings.extra_usage_limit).toBe('100');
  });
});
