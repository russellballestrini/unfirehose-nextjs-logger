import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock('child_process', () => ({
  default: { execFile: execFileMock },
  execFile: execFileMock,
}));

import { GET } from './route';

function req(qs: string): NextRequest {
  return new NextRequest(`http://localhost:3000/api/harness/models?${qs}`);
}

beforeEach(() => {
  execFileMock.mockReset();
});

describe('GET /api/harness/models', () => {
  it('returns 400 when harness is missing or host is invalid', async () => {
    expect((await GET(req(''))).status).toBe(400);
    expect((await GET(req('harness=uncloseai&host=bad;rm'))).status).toBe(400);
  });

  it('returns static models for claude and none for unsupported harnesses', async () => {
    const claudeRes = await GET(req('harness=claude'));
    const claudeBody = await claudeRes.json();
    expect(claudeBody.source).toBe('static');
    expect(claudeBody.models.length).toBeGreaterThan(0);

    const cursorRes = await GET(req('harness=cursor'));
    const cursorBody = await cursorRes.json();
    expect(cursorBody.source).toBe('none');
    expect(cursorBody.models).toEqual([]);
  });

  it('lists local agy models and prepends ~/.local/bin to PATH', async () => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }, cb: (err: Error | null, stdout: string) => void) => {
      expect(opts.env?.PATH).toContain('.local/bin');
      cb(null, 'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n');
    });

    const res = await GET(req('harness=agy&refresh=1'));
    const body = await res.json();
    expect(body.source).toBe('local');
    expect(body.models.map((m: { id: string }) => m.id)).toEqual([
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
    ]);
  });

  it('lists local uncloseai models and serves cached results on repeat calls', async () => {
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(null, '  1. ● turboderp/Qwen3.8-27B-exl3  [qwen] free\n  2. ○ x-ai/grok-4  [openrouter] $\n');
    });

    const first = await (await GET(req('harness=uncloseai&refresh=1'))).json();
    expect(first.source).toBe('local');
    expect(first.models).toHaveLength(2);
    expect(first.models[0].local).toBe(true);

    const second = await (await GET(req('harness=uncloseai'))).json();
    expect(second.source).toBe('cache');
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('lists remote models via ssh and handles errors gracefully', async () => {
    execFileMock.mockImplementation((cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      expect(cmd).toBe('ssh');
      cb(null, '  1. ● local/model  [qwen] free\n');
    });

    const ok = await (await GET(req('harness=uncloseai&host=ryu.foxhop.net&refresh=1'))).json();
    expect(ok.source).toBe('ssh');
    expect(ok.models).toHaveLength(1);

    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(new Error('ssh timeout'), '');
    });
    const fail = await (await GET(req('harness=agy&host=ryu.foxhop.net&refresh=1'))).json();
    expect(fail.source).toBe('error');
    expect(fail.error).toContain('ssh timeout');
  });
});
