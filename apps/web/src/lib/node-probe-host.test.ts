import { describe, it, expect } from 'vitest';
import {
  parseCpuInfo,
  parseMeminfo,
  parseProcesses,
  parseProcessTree,
  parseNvidiaGpu,
  parseNvidiaProcesses,
  parseAmdGpu,
  parseDisk,
  parseNetInterfaces,
  parseNetDev,
  parseTmux,
  parseScreen,
} from './node-probe-host';

describe('node-probe-host parsers', () => {
  it('parses CPU, memory, processes, and process tree', () => {
    expect(parseCpuInfo('model name : Intel Core i9\ncpu MHz : 3400.5\ncache size : 16384 KB')).toEqual({
      model: 'Intel Core i9',
      mhz: 3400.5,
      cacheSize: '16384 KB',
    });
    expect(parseCpuInfo('')).toEqual({ model: 'Unknown', mhz: undefined, cacheSize: undefined });

    const mem = parseMeminfo(
      'MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\nBuffers: 1048576 kB\nCached: 2097152 kB\nSwapTotal: 4194304 kB\nSwapFree: 2097152 kB\nSwapCached: 0 kB\nShmem: 0 kB\nSReclaimable: 0 kB\nDirty: 2048 kB',
    );
    expect(mem.totalGB).toBe(16);
    expect(mem.usedGB).toBe(8);
    expect(mem.dirtyMB).toBe(2);

    expect(parseProcesses('')).toEqual([]);
    expect(parseProcesses('USER PID')).toEqual([]);
    expect(
      parseProcesses('USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nfox 123 4.5 1.2 1000 500 pts/0 S+ 10:00 0:01 node server.js\nshort line'),
    ).toHaveLength(1);

    expect(parseProcessTree('n/a')).toEqual([]);
    const tree = parseProcessTree('  100   100   100 ? 00:00:01 systemd\n  200   200   100 ? 00:00:00   tmux: server\nbad');
    expect(tree).toEqual([
      { pid: 100, pgid: 100, sid: 100, tty: '?', time: '00:00:01', cmd: 'systemd', depth: 0 },
      { pid: 200, pgid: 200, sid: 100, tty: '?', time: '00:00:00', cmd: 'tmux: server', depth: 1 },
    ]);
  });

  it('parses NVIDIA, AMD, disks, network, tmux, and screen', () => {
    expect(parseNvidiaGpu('none')).toEqual([]);
    expect(
      parseNvidiaGpu('0, RTX 3060, 55, 40, 30, 12288, 4096, 8192, 120.5, 170, 50, P2\nshort'),
    ).toHaveLength(1);

    expect(parseNvidiaProcesses('none')).toEqual([]);
    expect(parseNvidiaProcesses('4321, llama-server, 2400\nbad')).toEqual([
      { pid: 4321, name: 'llama-server', memMB: 2400 },
    ]);

    expect(parseAmdGpu('none')).toEqual([]);
    expect(parseAmdGpu('header')).toEqual([]);
    expect(parseAmdGpu('card,Temp,Power\ncard0,60,150')).toEqual([{ card: 'card0', temp: '60', power: '150' }]);

    expect(parseDisk('n/a')).toEqual([]);
    expect(parseDisk('/dev/sda1 2097152 1048576 1048576 50% /\n/dev/sdb1 500G 100G 400G 20% /data\nshort')).toEqual([
      { device: '/dev/sda1', size: '2G', used: '1G', avail: '1G', usePct: 50, mount: '/' },
      { device: '/dev/sdb1', size: '500G', used: '100G', avail: '400G', usePct: 20, mount: '/data' },
    ]);

    expect(parseNetInterfaces('n/a')).toEqual([]);
    expect(parseNetInterfaces('eth0 UP 192.168.1.10/24')).toEqual([
      { name: 'eth0', state: 'UP', addrs: '192.168.1.10/24' },
    ]);

    expect(parseNetDev('n/a')).toEqual([]);
    expect(
      parseNetDev('eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0\nlo: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\nshort'),
    ).toEqual([{ iface: 'eth0', rxBytes: 1000, rxPackets: 10, txBytes: 2000, txPackets: 20 }]);

    expect(parseTmux('none')).toEqual([]);
    expect(parseTmux('dev: 3 windows (created Mon)\ninvalid')).toEqual([{ name: 'dev', windows: 3 }]);

    expect(parseScreen('none')).toEqual([]);
    expect(parseScreen('  1234.worker (Detached)\ninvalid')).toEqual([{ pid: '1234', name: 'worker' }]);
  });
});
