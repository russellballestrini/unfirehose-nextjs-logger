import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createTestDb } from '@unturf/unfirehose/test/db-helper';

const db = createTestDb();
vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));

const { GET } = await import('./route');
const { seedDemo, DEMO_PROJECTS } = await import('@unturf/unfirehose/demo-seed');

const get = (query: string) =>
  GET({ nextUrl: new URL(`http://localhost:3000/api/training-export?${query}`) } as never);

let sessions = 0;
beforeAll(() => { sessions = seedDemo(db, { now: Date.parse('2026-10-23T12:00:00.000Z') }).sessions; });

describe('GET /api/training-export', () => {
  it('streams one NDJSON line per session as a download', async () => {
    const res = await get('');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/application\/x-ndjson/);
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="unfirehose-training-all-\d{4}-\d{2}-\d{2}\.jsonl"$/);
    const text = await res.text();
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(sessions);
    for (const l of lines) expect(JSON.parse(l).messages[0].role).toBe('user');
    expect(text).not.toContain('/home/demo/');
  });

  it('names the file by display name and filters by project', async () => {
    const res = await get(`project=${encodeURIComponent(DEMO_PROJECTS[1].name)}`);
    expect(res.headers.get('Content-Disposition')).toContain('unfirehose-training-demo-web-');
    const lines = (await res.text()).trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(sessions);
  });

  it('dry-runs to counts, redactions and a sample', async () => {
    const res = await get('dryRun=1&reasoning=1&limit=2');
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r.stats).toMatchObject({ examples: 2, redactions: { home_path: expect.any(Number) } });
    expect(r.sample.messages[1].reasoning_content).toBeTruthy();
    expect(r.bytes).toBeGreaterThan(0);
    expect(r.filters).toEqual({ reasoning: true, limit: 2 });
  });

  it('offers the harnesses and models a form can filter on', async () => {
    const r = await (await get(`facets=1&project=${encodeURIComponent(DEMO_PROJECTS[0].name)}`)).json();
    // The seed's harnesses for this project, whatever the seed grows to.
    expect(r.harnesses).toEqual(expect.arrayContaining(['agnt', 'claude-code', 'uncloseai']));
    expect([...r.harnesses].sort()).toEqual(r.harnesses);
    expect(r.models.length).toBeGreaterThan(0);
  });

  it('refuses a bad filter and an unknown project', async () => {
    expect((await get('toolErrors=sometimes')).status).toBe(400);
    expect((await get('project=-home-nobody-git-x')).status).toBe(404);
  });

  it('uses unfirehose-agent-traces filename and emits agent-traces/v1 records for format=agent-traces', async () => {
    const res = await get(`format=agent-traces&project=${encodeURIComponent(DEMO_PROJECTS[0].name)}&limit=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="unfirehose-agent-traces-demo-[^"]+-\d{4}-\d{2}-\d{2}\.jsonl"$/);
    const line = JSON.parse((await res.text()).trim());
    expect(line).toMatchObject({ schema: 'agent-traces/v1', license: 'cc0-1.0' });
  });

  it('ranks triage candidates with ?candidates=1', async () => {
    const res = await get(`candidates=1&project=${encodeURIComponent(DEMO_PROJECTS[0].name)}&limit=3`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(Array.isArray(body.candidates)).toBe(true);
    expect(body.candidates.length).toBeGreaterThan(0);
    expect(body.candidates.length).toBeLessThanOrEqual(3);
    expect(body.candidates[0]).toMatchObject({
      sessionUuid: expect.any(String),
      turns: expect.any(Number),
      score: expect.any(Number),
    });
  });

  it('builds a CC0 Dataset Card with ?card=1', async () => {
    const res = await get(`card=1&format=agent-traces&obfuscatePaths=1&customTerms=secret-term&project=${encodeURIComponent(DEMO_PROJECTS[0].name)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.card).toContain('license: cc0-1.0');
    expect(body.card).toContain('Repository and filesystem path obfuscation: enabled');
    expect(body.card).toContain('Custom blocklist terms applied: 1');
    expect(body.stats.examples).toBeGreaterThan(0);
  });

  it('includes redactionPreviews and suspiciousFindings in dryRun=1 response', async () => {
    const res = await get('dryRun=1&limit=2');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.redactionPreviews)).toBe(true);
    expect(body.redactionPreviews.length).toBeGreaterThan(0);
    expect(Array.isArray(body.suspiciousFindings)).toBe(true);
  });
});
