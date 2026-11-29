import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const settings: Record<string, string | null> = {};
vi.mock('@unturf/unfirehose/db/ingest', () => ({
  getSetting: (k: string) => settings[k] ?? null,
  setSetting: vi.fn(),
}));
vi.mock('@unturf/unfirehose/db/schema', () => ({
  getDb: () => ({
    prepare: () => ({
      get: () => undefined,
      all: () => [],
      run: () => ({}),
    }),
  }),
}));
vi.mock('@unturf/unfirehose/mesh', () => ({ discoverNodes: () => [] }));

vi.mock('os', async (original) => ({
  ...(await original<typeof import('os')>()),
  platform: () => 'win32',
}));

const ran: Array<{ cmd: string; args: string[] }> = [];
let execImpl: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }> =
  async () => ({ stdout: '', stderr: '' });
vi.mock('@unturf/unfirehose/git-exec', () => ({
  execAsync: (cmd: string, args: string[]) => {
    ran.push({ cmd, args });
    return execImpl(cmd, args);
  },
}));

const writtenFiles: Array<{ filePath: string; content: string }> = [];
const unlinkedFiles: string[] = [];
vi.mock('fs/promises', () => ({
  stat: async () => ({ isDirectory: () => true }),
  mkdir: async () => {},
  writeFile: async (filePath: string, content: string) => {
    writtenFiles.push({ filePath, content });
  },
  unlink: async (filePath: string) => {
    unlinkedFiles.push(filePath);
  },
}));

const { POST } = await import('./route');

const post = (body: unknown) => POST({ json: async () => body } as never);

beforeEach(() => {
  vi.useFakeTimers();
  ran.length = 0;
  writtenFiles.length = 0;
  unlinkedFiles.length = 0;
  for (const k of Object.keys(settings)) delete settings[k];
  execImpl = async () => ({ stdout: '', stderr: '' });
});

afterEach(() => vi.useRealTimers());

describe('POST /api/boot — Windows host (bootWindows)', () => {
  it('boots claude in a PowerShell window with minimal options', async () => {
    const res = await post({ projectPath: '/work/demo' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      tmuxSession: 'demo',
      multiplexer: 'windows-terminal',
      host: 'localhost',
      command: 'Window: demo',
    });
    expect(ran).toHaveLength(1);
    expect(ran[0].cmd).toBe('cmd');
    expect(ran[0].args.slice(0, 5)).toEqual(['/c', 'start', '"demo"', 'powershell', '-NoExit']);
    expect(ran[0].args[5]).toBe('-Command');
    expect(ran[0].args[6]).toContain("Set-Location -LiteralPath '/work/demo'; claude");
    expect(writtenFiles).toHaveLength(0);
  });

  it('passes resume, model, yolo system prompt file, and user prompt file on Windows', async () => {
    const sessionId = '11111111-2222-3333-4444-555555555555';
    const res = await post({
      projectPath: "/work/o'reilly",
      sessionId,
      model: 'claude-opus-4-6',
      yolo: true,
      prompt: 'fix windows boot',
    });
    expect(res.status).toBe(200);
    const psCmd = ran[0].args[6];
    expect(psCmd).toContain("Set-Location -LiteralPath '/work/o''reilly'");
    expect(psCmd).toContain(`--resume '${sessionId}'`);
    expect(psCmd).toContain("--model 'claude-opus-4-6'");
    expect(psCmd).toContain('--dangerously-skip-permissions');
    expect(psCmd).toContain('--append-system-prompt $(Get-Content -Raw');
    expect(psCmd).toContain('claude-sys-o-reilly.txt');
    expect(psCmd).toContain('claude-prompt-o-reilly.txt');
    expect(writtenFiles).toHaveLength(2);
    expect(writtenFiles[1].content).toBe('fix windows boot');

    await vi.advanceTimersByTimeAsync(15000);
    expect(unlinkedFiles).toHaveLength(2);
  });

  it('launches a non-claude harness on Windows without claude-only yolo flags', async () => {
    const res = await post({
      projectPath: '/work/demo',
      harness: 'codex',
      yolo: true,
      model: 'gpt-5',
    });
    expect(res.status).toBe(200);
    const psCmd = ran[0].args[6];
    expect(psCmd).toContain("Set-Location -LiteralPath '/work/demo'; codex --model 'gpt-5'");
    expect(psCmd).not.toContain('--dangerously-skip-permissions');
    expect(psCmd).not.toContain('--append-system-prompt');
    expect(writtenFiles).toHaveLength(0);
  });

  it('returns 500 with stderr detail when cmd start fails on Windows', async () => {
    execImpl = async () => {
      throw Object.assign(new Error('spawn cmd ENOENT'), { stderr: 'powershell not found' });
    };
    const res = await post({ projectPath: '/work/demo' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Failed to create session',
      detail: 'powershell not found',
      host: 'localhost',
    });
  });
});
