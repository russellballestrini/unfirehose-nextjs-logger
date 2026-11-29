import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const execCalls: Array<{ cmd: string; args: string[] }> = [];
vi.mock('child_process', () => ({
  execFile: (
    cmd: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, res: { stdout: string; stderr: string }) => void,
  ) => {
    execCalls.push({ cmd, args });
    cb(null, { stdout: '198.51.100.10\n', stderr: '' });
  },
}));

let nodeList = ['localhost', 'cammy', '-oProxyCommand=id'];
vi.mock('@unturf/unfirehose/mesh', () => ({
  discoverNodes: () => nodeList,
}));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  execCalls.length = 0;
  vi.resetModules();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'https://ifconfig.me/ip') {
      return { ok: true, text: async () => '203.0.113.5\n' };
    }
    if (url.startsWith('https://ipwho.is/')) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          city: 'Austin',
          region: 'Texas',
          region_code: 'TX',
          country: 'United States',
          country_code: 'US',
          connection: { isp: 'TestISP', org: 'TestOrg', asn: 64500 },
          latitude: 30.27,
          longitude: -97.74,
          timezone: { id: 'America/Chicago' },
        }),
      };
    }
    return { ok: false };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('GET /api/mesh/geoip', () => {
  it('uses HTTPS fetch locally, execFile with -- for valid remotes, and rejects invalid hosts', async () => {
    nodeList = ['localhost', 'cammy', '-oProxyCommand=id'];
    const { GET } = await import('./route');
    const res = await GET();
    const body = await res.json();

    expect(body.nodes).toHaveLength(3);
    expect(body.nodes[0]).toMatchObject({ hostname: 'localhost', ip: '203.0.113.5', city: 'Austin', as: 'AS64500' });
    expect(body.nodes[1]).toMatchObject({ hostname: 'cammy', ip: '198.51.100.10', city: 'Austin' });
    expect(body.nodes[2]).toMatchObject({ hostname: '-oProxyCommand=id', error: 'Could not determine egress IP' });

    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].cmd).toBe('ssh');
    expect(execCalls[0].args).toContain('StrictHostKeyChecking=accept-new');
    const sep = execCalls[0].args.indexOf('--');
    expect(sep).toBeGreaterThan(-1);
    expect(execCalls[0].args[sep + 1]).toBe('cammy');
    expect(execCalls[0].args.at(-1)).toContain('https://ifconfig.me/ip');
  });
});
