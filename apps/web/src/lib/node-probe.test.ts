import { describe, it, expect } from 'vitest';
import {
  parseSection, parseCpuInfo, parseMeminfo, parseProcesses, parseProcessTree, parseNvidiaGpu,
  parseDisk, parseNetInterfaces, parseNetDev, parseDocker, parseDockerState, attachDockerState, parseProbeOutput,
  parseCgroupStats, parsePsPpid, containerProcessTree, attachContainerResources,
  parseHarnessSessions, resolveHarnessSession, attachHarnessSessions,
  parseDockerCgroup, mergeCgroupContainers,
  parseVms, parseQemuArgv, parseQemuMemMB, parseQemuSmp, parseVirshList, parseXlList, parseVboxList, linkVmContainers,
} from './node-probe';

/**
 * Reading a node from the text one SSH call brought back.
 *
 * The probe runs a dozen commands and returns their output in one stream,
 * separated by markers. Everything the node detail page shows comes out of
 * these parsers, and none of them had a test — because reaching them meant
 * an SSH connection to a machine in the right state.
 *
 * The fixtures are real output, trimmed.
 */

describe('parseSection', () => {
  const output = [
    '===SECTION:CPUINFO===', 'model name : Xeon',
    '===SECTION:MEMINFO===', 'MemTotal: 100 kB',
    '===SECTION:DISK===', '/dev/sda1 1.8T 1.6T 200G 89% /',
  ].join('\n');

  it('returns just the section asked for', () => {
    expect(parseSection(output, 'MEMINFO')).toBe('MemTotal: 100 kB');
  });

  it('returns the last section without running past the end', () => {
    expect(parseSection(output, 'DISK')).toBe('/dev/sda1 1.8T 1.6T 200G 89% /');
  });

  it('returns nothing for a section the probe did not produce', () => {
    // A machine without nvidia-smi emits no GPU section at all, and the
    // page has to read that as "no GPU" rather than crash.
    expect(parseSection(output, 'NVIDIA')).toBe('');
    expect(parseSection('', 'MEMINFO')).toBe('');
  });
});

describe('parseCpuInfo', () => {
  it('reads the model, clock and cache', () => {
    const cpu = parseCpuInfo([
      'processor : 0',
      'model name : Intel(R) Xeon(R) CPU E5-2670 0 @ 2.60GHz',
      'cpu MHz : 1200.000',
      'cache size : 20480 KB',
    ].join('\n'));
    expect(cpu.model).toBe('Intel(R) Xeon(R) CPU E5-2670 0 @ 2.60GHz');
    expect(cpu.mhz).toBe(1200);
    expect(cpu.cacheSize).toBe('20480 KB');
  });

  it('says Unknown rather than nothing when there is no model line', () => {
    expect(parseCpuInfo('').model).toBe('Unknown');
  });
});

describe('parseMeminfo', () => {
  it('reads kilobytes as gigabytes', () => {
    const mem = parseMeminfo([
      'MemTotal:       32791234 kB', 'MemAvailable:   20000000 kB',
      'SwapTotal:       8000000 kB', 'SwapFree:        7000000 kB',
    ].join('\n'));
    expect(mem.totalGB).toBeCloseTo(31.3, 1);
  });

  it('reads a missing field as zero, not NaN', () => {
    // A container without swap has no SwapTotal line at all.
    const mem = parseMeminfo('MemTotal: 1048576 kB');
    for (const v of Object.values(mem)) expect(Number.isFinite(v)).toBe(true);
  });
});

describe('parseProcesses', () => {
  const ps = [
    'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND',
    'fox 1234 2.1 1.4 123456 65432 ? Sl 09:00 0:12 /home/fox/.local/bin/claude --resume abc',
    'root 5678 0.0 0.1 9999 888 ? S 08:00 0:00 /usr/sbin/sshd',
  ].join('\n');

  it('reads each row, keeping the whole command', () => {
    const procs = parseProcesses(ps);
    expect(procs).toHaveLength(2);
    // The command has spaces in it and is the last field, so it must be
    // rejoined rather than truncated at the first one.
    expect(procs[0]!.command).toBe('/home/fox/.local/bin/claude --resume abc');
    expect(procs[0]!.pid).toBe(1234);
    expect(procs[0]!.cpu).toBe(2.1);
  });

  it('reads no processes from nothing, and from a header alone', () => {
    expect(parseProcesses('')).toEqual([]);
    expect(parseProcesses('n/a')).toEqual([]);
    expect(parseProcesses('USER PID %CPU')).toEqual([]);
  });
});

describe('parseProcessTree', () => {
  const ps = [
    '    PID    PGID     SID TTY          TIME CMD',
    '      1       1       1 ?        00:00:09 systemd',
    '   2010    2010    2010 ?        00:00:01   tmux: server',
    '   2011    2011    2011 pts/3    00:00:00     bash',
    '   2099    2099    2011 pts/3    00:12:34       claude',
    '      2       0       0 ?        00:00:00 kthreadd',
  ].join('\n');

  it('reads each row with its depth from the CMD indent', () => {
    const rows = parseProcessTree(ps);
    expect(rows.map(r => [r.pid, r.depth])).toEqual([[1, 0], [2010, 1], [2011, 2], [2099, 3], [2, 0]]);
    expect(rows[3]).toMatchObject({ pgid: 2099, sid: 2011, tty: 'pts/3', time: '00:12:34', cmd: 'claude' });
  });

  it('keeps a comm that contains a space', () => {
    // "tmux: server" is one CMD, not a CMD and a stray column.
    expect(parseProcessTree(ps)[1]!.cmd).toBe('tmux: server');
  });

  it('reads no rows from nothing, a header alone, or a missing ps', () => {
    expect(parseProcessTree('')).toEqual([]);
    expect(parseProcessTree('n/a')).toEqual([]);
    expect(parseProcessTree('    PID    PGID     SID TTY          TIME CMD')).toEqual([]);
  });
});

describe('parseNvidiaGpu', () => {
  it('reads a card', () => {
    const [gpu] = parseNvidiaGpu(
      '0, NVIDIA GeForce RTX 3090, 62, 100, 45, 24576, 22200, 2376, 347.5, 350, 62, P2',
    );
    expect(gpu).toMatchObject({
      index: 0, name: 'NVIDIA GeForce RTX 3090', tempC: 62,
      gpuUtil: 100, memTotalMB: 24576, powerDrawW: 347.5, pstate: 'P2',
    });
  });

  it('reads every card, not just the first', () => {
    expect(parseNvidiaGpu([
      '0, RTX 3090, 62, 100, 45, 24576, 22200, 2376, 347.5, 350, 62, P2',
      '1, RTX 4090, 55, 80, 30, 24564, 12000, 12564, 405, 450, 50, P2',
    ].join('\n'))).toHaveLength(2);
  });

  it('reads no cards on a machine without nvidia-smi', () => {
    expect(parseNvidiaGpu('none')).toEqual([]);
    expect(parseNvidiaGpu('')).toEqual([]);
  });

  it('drops a row that is not the shape it expects', () => {
    // nvidia-smi prints errors to the same stream on a driver mismatch.
    expect(parseNvidiaGpu('Failed to initialize NVML: Driver/library version mismatch')).toEqual([]);
  });
});

describe('parseDisk', () => {
  it('reads a filesystem row from df', () => {
    const [disk] = parseDisk('/dev/sda1 1.8T 1.6T 200G 89% /');
    expect(disk).toMatchObject({ device: '/dev/sda1', usePct: 89, mount: '/' });
  });

  it('reads nothing when df said nothing', () => {
    expect(parseDisk('n/a')).toEqual([]);
  });
});

describe('parseNetInterfaces and parseNetDev', () => {
  it('reads an interface and its addresses', () => {
    const [iface] = parseNetInterfaces('eno1 UP 192.168.1.18/24 fe80::1/64');
    expect(iface).toMatchObject({ name: 'eno1', state: 'UP' });
    expect(iface.addrs).toContain('192.168.1.18/24');
  });

  it('reads byte counters and drops interfaces that moved nothing', () => {
    // /proc/net/dev lists lo and every down interface; a fleet chart of
    // interfaces that never carried a packet is noise.
    const rows = parseNetDev([
      'eno1: 12345678 1000 0 0 0 0 0 0 87654321 2000 0 0 0 0 0 0',
      'dummy0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0',
    ].join('\n'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.iface).toBe('eno1');
    expect(rows[0]!.rxBytes).toBe(12345678);
  });
});

describe('parseDocker', () => {
  it('reads a container', () => {
    const [c] = parseDocker(
      'abc123\topen-webui\tghcr.io/open-webui:0.6.34\tUp 4 weeks (healthy)\t8080/tcp',
    );
    expect(c).toMatchObject({ name: 'open-webui', status: 'Up 4 weeks (healthy)' });
  });

  it('reads nothing on a machine without docker', () => {
    expect(parseDocker('none')).toEqual([]);
  });

  it('is tab-delimited, so a container name with spaces survives', () => {
    const [c] = parseDocker('id\tmy container\timage\tUp 2 days\t');
    expect(c!.name).toBe('my container');
  });

  /**
   * Through parseSection, not around it.
   *
   * The test above hands parseDocker one line and passes, because a
   * trailing tab still splits into five fields. The page does not call
   * parseDocker that way: it calls parseSection first, and that trims
   * the section -- which eats the trailing tab of the last line only.
   *
   * So the last host-network container silently vanished while the
   * unit test stayed green. A fleet of eight rendered as seven, and
   * the missing peer was alive, listening and in the roster.
   */
  it('keeps every host-network container, including the last one', () => {
    const probe = [
      '===SECTION:DOCKER===',
      'aaa\tpeer-000\tarborist-peer\tUp 20 minutes\t',
      'bbb\tpeer-001\tarborist-peer\tUp 20 minutes\t',
      'ccc\tpeer-002\tarborist-peer\tUp 20 minutes\t',
      '===SECTION:TMUX===',
      'none',
    ].join('\n');
    const containers = parseDocker(parseSection(probe, 'DOCKER'));
    expect(containers.map(c => c!.name))
      .toEqual(['peer-000', 'peer-001', 'peer-002']);
    expect(containers[2]!.ports).toBe('');
  });
});

/**
 * The instants behind "Up 4 weeks".
 *
 * docker ps rounds to one unit and never says since when; docker inspect
 * has StartedAt and FinishedAt to the nanosecond. The two are joined on
 * the id -- ps prints twelve characters of it, inspect all sixty-four.
 */
describe('parseDockerState', () => {
  const FULL = 'abc123def4567890abc123def4567890abc123def4567890abc123def4567890';

  it('reads a running container and a stopped one', () => {
    const states = parseDockerState([
      `${FULL}\trunning\t2026-08-20T18:03:22.123456789Z\t0001-01-01T00:00:00Z\t0`,
      `${'f'.repeat(64)}\texited\t2026-09-01T10:00:00Z\t2026-09-11T09:30:00.5Z\t137`,
    ].join('\n'));
    expect(states.get(FULL)).toMatchObject({
      state: 'running', startedAt: '2026-08-20T18:03:22.123456789Z', finishedAt: null, exitCode: 0,
    });
    expect(states.get('f'.repeat(64))).toMatchObject({ state: 'exited', finishedAt: '2026-09-11T09:30:00.5Z', exitCode: 137 });
  });

  it('treats docker\'s year-one zero time as no instant at all', () => {
    // A container created but never started carries it as StartedAt.
    const [s] = parseDockerState(`${FULL}\tcreated\t0001-01-01T00:00:00Z\t0001-01-01T00:00:00Z\t0`).values();
    expect(s.startedAt).toBeNull();
    expect(s.finishedAt).toBeNull();
  });

  /**
   * The line grew eight fields on 2026-09-14 for the Containers tab: root
   * host pid, HostConfig limits, restarts, OOM, health. A probe from before
   * then stops at exit code and every new field reads null.
   */
  it('reads the root pid, limits and health that follow the exit code', () => {
    const [s] = parseDockerState(
      `${FULL}\trunning\t2026-08-06T13:36:57Z\t0001-01-01T00:00:00Z\t0\t8354\t2000000000\t4294967296\t<no value>\t\t3\tfalse\thealthy`,
    ).values();
    expect(s).toMatchObject({
      pid: 8354, cpuLimit: 2, memLimit: 4294967296, pidsLimit: null, cpuset: null,
      restartCount: 3, oomKilled: false, health: 'healthy',
    });
  });

  it('reads no limit as null, not zero, so a bar has nothing to divide by', () => {
    const [s] = parseDockerState(`${FULL}\trunning\t2026-08-06T13:36:57Z\t0001-01-01T00:00:00Z\t0\t42\t0\t0\t0\t\t0\tfalse\t`).values();
    expect(s).toMatchObject({ pid: 42, cpuLimit: null, memLimit: null, pidsLimit: null, health: null, oomKilled: false });
  });

  it('reads nothing without docker', () => {
    expect(parseDockerState('none').size).toBe(0);
    expect(parseDockerState('').size).toBe(0);
  });

  it('marries ps rows to inspect state by id prefix, leaving strangers alone', () => {
    const rows = [{ id: 'abc123def456', name: 'a' }, { id: 'ffffffffffff', name: 'b' }, { id: '000000000000', name: 'c' }];
    const states = parseDockerState([
      `${FULL}\trunning\t2026-08-20T18:03:22Z\t0001-01-01T00:00:00Z\t0`,
      `${'f'.repeat(64)}\texited\t2026-09-01T10:00:00Z\t2026-09-11T09:30:00Z\t1`,
    ].join('\n'));
    const out = attachDockerState(rows, states);
    expect(out[0]).toMatchObject({ name: 'a', state: 'running', startedAt: '2026-08-20T18:03:22Z' });
    expect(out[1]).toMatchObject({ name: 'b', state: 'exited', exitCode: 1 });
    expect(out[2]).toEqual({ id: '000000000000', name: 'c' });
  });

  it('flows through a whole probe', () => {
    const probe = [
      '===SECTION:HOSTNAME===', 'box',
      '===SECTION:DOCKER===',
      'abc123def456\topen-webui\tghcr.io/open-webui:0.6\tUp 4 weeks (healthy)\t8080/tcp',
      '===SECTION:DOCKER_STATE===',
      `${FULL}\trunning\t2026-08-20T18:03:22Z\t0001-01-01T00:00:00Z\t0`,
      '===SECTION:TMUX===', 'none',
      '===SECTION:END===',
    ].join('\n');
    const out = parseProbeOutput(probe, 'guile');
    expect(out.containers[0]).toMatchObject({ name: 'open-webui', status: 'Up 4 weeks (healthy)', state: 'running', startedAt: '2026-08-20T18:03:22Z' });
  });
});

/**
 * A whole probe, read at once.
 *
 * Every section is read here exactly once, so a marker that moves or a
 * command whose format changed shows up as one field going quiet rather
 * than a page that fails — which is why the assertion that matters is the
 * one about a machine that answered only half the probe.
 */
describe('parseProbeOutput', () => {
  const section = (name: string, body: string) => `===SECTION:${name}===\n${body}\n`;

  const probe = [
    section('HOSTNAME', 'cammy'),
    section('CPUINFO', 'model name : Intel(R) Xeon(R) CPU E5-2670 v3\ncpu MHz : 1200.000\ncache size : 30720 KB'),
    section('ARCH', 'x86_64'),
    section('KERNEL', '6.6.44-1-lts'),
    section('OS', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"'),
    section('NPROC', '48'),
    section('MEMINFO', 'MemTotal: 395264000 kB\nMemAvailable: 296448000 kB\nMemFree: 100000000 kB'),
    section('LOADAVG', '9.30 8.01 7.44 3/1892 44011'),
    section('UPTIME', '2540000.12 100000000.00'),
    section('DISK', 'Filesystem 1G-blocks Used Avail Use% Mounted on\n/dev/sda1 1800 1600 200 89% /'),
    section('PS', 'fox 1234 2.1 1.4 node /home/fox/.local/bin/claude'),
    section('CLAUDE_PS', 'fox 1234 2.1 1.4 900000 240000 ? Sl 12:00 0:31 node /home/fox/.local/bin/claude'),
    section('NVIDIA', '0, NVIDIA GeForce RTX 3090, 62, 12, 30, 24576, 14000, 10576, 320.50, 350.00, 60, P2'),
    section('END', ''),
  ].join('');

  it('reads a machine out of one blob of text', () => {
    const node = parseProbeOutput(probe, 'cammy.foxhop.net');
    expect(node).toMatchObject({ hostname: 'cammy', reachable: true, truncated: false });
    expect(node.system).toMatchObject({ arch: 'x86_64', cpuCores: 48, kernel: '6.6.44-1-lts' });
    expect(node.system.os).toContain('Debian');
  });

  it('reads the load average and how many tasks are runnable', () => {
    // A load of 9 on 48 cores is idle; on 4 cores it is a queue. The
    // runnable count is the part that says which.
    const node = parseProbeOutput(probe, 'cammy');
    expect(node.loadAvg).toEqual([9.3, 8.01, 7.44]);
    expect(node.runnable).toBe('3/1892');
  });

  it('falls back to the host it was asked about when the probe did not say', () => {
    // An ssh command can come back truncated. A node with no name is a
    // card the page cannot key or link.
    expect(parseProbeOutput('', 'cammy.foxhop.net').hostname).toBe('cammy.foxhop.net');
  });

  it('reads a machine that answered only half the probe', () => {
    // One wedged command truncates every section after it. That has to
    // cost us those sections, not the node.
    const node = parseProbeOutput(
      section('HOSTNAME', 'cammy') + section('NPROC', '48'), 'cammy',
    );
    expect(node.hostname).toBe('cammy');
    expect(node.system.cpuCores).toBe(48);
    // The flag is the point: an empty sensor list from a probe that was
    // cut short is not a machine without sensors, and one wedged mount on
    // one box read as 'this machine reports no temperatures'.
    expect(node.truncated).toBe(true);
    expect(node.disk).toEqual([]);
    expect(node.gpu.hasGpu).toBe(false);
    expect(node.loadAvg).toEqual([0, 0, 0]);
  });

  it('counts harnesses separately from claude', () => {
    // claudeProcesses keeps its old meaning for callers that predate the
    // other fifteen harnesses.
    const node = parseProbeOutput(probe, 'cammy');
    expect(node.claudeProcesses).toHaveLength(1);
    expect(node.harnessCounts).toMatchObject({ claude: 1 });
  });

  it('carries a GPU through with its power draw', () => {
    const node = parseProbeOutput(probe, 'cammy');
    expect(node.gpu.nvidia[0]).toMatchObject({ name: 'NVIDIA GeForce RTX 3090', tempC: 62, powerDrawW: 320.5 });
    expect(node.gpu.hasGpu).toBe(true);
  });

  it('says Linux when the release file did not name itself', () => {
    expect(parseProbeOutput(section('OS', 'ID=debian'), 'x').system.os).toBe('Linux');
  });
});

describe('parseProbeOutput on a machine that is not Linux', () => {
  // Every Linux section comes back n/a on a BSD or a Solaris; the userland
  // section (core/userland) is what the page must then read its basics from.
  const raw = [
    '===SECTION:UF===',
    'uf=1', 'os=FreeBSD', 'userland=freebsd', 'hostname=bsd.example.net', 'now=1789253256', 'osrel=14.1-RELEASE',
    'arch=amd64', 'nproc=8', 'cpu=Intel(R) Xeon(R) CPU E5-2650 v2 @ 2.60GHz', 'pagesize=4096',
    'mem_total=34359738368 B', 'mem_avail=1000000 2000000 0 pages', 'swap_total=8388608 kB', 'swap_used=1024 kB',
    'load={ 0.48 0.41 0.37 }', 'boottime={ sec = 1789217299, usec = 1 } Sat Sep 12 08:48:19 2026',
    'DISK ada0 1', 'END',
    '===SECTION:HOSTNAME===', 'bsd.example.net',
    '===SECTION:CPUINFO===', 'n/a',
    '===SECTION:ARCH===', 'amd64',
    '===SECTION:KERNEL===', '14.1-RELEASE',
    '===SECTION:OS===', 'n/a',
    '===SECTION:NPROC===', '8',
    '===SECTION:MEMINFO===', 'n/a',
    '===SECTION:LOADAVG===', '0 0 0 0/0 0',
    '===SECTION:UPTIME===', '0 0',
    '===SECTION:DISK===', '/dev/ada0p2  937000000  120000000  742000000  14%  /',
    '===SECTION:PS===', 'USER PID %CPU %MEM VSZ RSS TT STAT STARTED TIME COMMAND', 'root 1 0.0 0.0 11000 1000 - ILs 08:48 0:00.01 /sbin/init',
    '===SECTION:END===',
  ].join('\n');

  it('fills system, memory, load and uptime from the userland section', () => {
    const p = parseProbeOutput(raw, 'bsd.example.net');
    expect(p.reachable).toBe(true);
    expect(p.truncated).toBe(false);
    expect(p.system.userland).toBe('freebsd');
    expect(p.system.os).toBe('FreeBSD 14.1-RELEASE');
    expect(p.system.cpuModel).toContain('E5-2650');
    expect(p.system.cpuCores).toBe(8);
    expect(p.memory.totalGB).toBe(32);
    expect(p.memory.availableGB).toBeCloseTo(11.4, 0);
    expect(p.memory.swapTotalGB).toBe(8);
    expect(p.loadAvg).toEqual([0.48, 0.41, 0.37]);
    expect(p.uptimeSeconds).toBe(35957);
  });

  it('renders df -k kilobyte columns the way df -h would', () => {
    const p = parseProbeOutput(raw, 'h');
    expect(p.disk[0]).toMatchObject({ device: '/dev/ada0p2', size: '893.6G', usePct: 14, mount: '/' });
    expect(p.processes).toHaveLength(1);
  });
});

/**
 * A container's resources, read from our host kernel's cgroup rather than
 * asked of the runtime. Two cpu readings a second apart make the percent;
 * everything else is the file's own number, null when the file was absent.
 */
describe('parseCgroupStats', () => {
  const ID = '5c6c59cd20db2eb81c1ddc49146135256d14485870daedccab49dfed36a5a386';
  const RAW = [
    `${ID}|a|10554376412|3|4780942`,
    'elapsed_ms|1035',
    `${ID}|b|10556446412|3|4780942`,
    `${ID}|mem|778031104|4294967296|792817664|611782656|136884224|114835456|0|2`,
    `${ID}|pids|72|max`,
    `${ID}|cpumax|200000 100000|0-31`,
    `${ID}|io|288591872|4096|14069|1`,
    `${ID}|psi|avg10=1.50|avg10=0.00|avg10=0.25`,
    `${ID}|procs|8354 9133 9407 `,
  ].join('\n');

  it('turns the usage delta over the interval into a percent of one core', () => {
    const r = parseCgroupStats(RAW).get(ID)!;
    // 2,070,000 usec of cpu across 1,035 ms of wall clock: two cores flat out.
    expect(r.cpuPct).toBe(200);
    expect(r.cpuQuota).toBe(2);
    expect(r.cpuset).toBe('0-31');
    expect(r.cpuThrottled).toBe(3);
  });

  it('reads memory as docker stats does: current less inactive file cache', () => {
    const r = parseCgroupStats(RAW).get(ID)!;
    expect(r.memUsed).toBe(778031104 - 114835456);
    expect(r.memTotal).toBe(778031104);
    expect(r.memLimit).toBe(4294967296);
    expect(r.memPeak).toBe(792817664);
    expect(r.memAnon).toBe(611782656);
    expect(r.oomKills).toBe(2);
  });

  it('reads tasks, io, pressure and the pids it owns', () => {
    const r = parseCgroupStats(RAW).get(ID)!;
    expect(r.tasks).toBe(72);
    expect(r.tasksMax).toBeNull();
    expect(r.ioRead).toBe(288591872);
    expect(r.ioWriteOps).toBe(1);
    expect(r.psi).toEqual({ cpu: 1.5, memory: 0, io: 0.25 });
    expect(r.pids).toEqual([8354, 9133, 9407]);
  });

  it('has no percent without both readings, and "max" reads as no limit', () => {
    const r = parseCgroupStats([`${ID}|b|100||`, `${ID}|mem|10|max|||||`, `${ID}|cpumax|max 100000|`].join('\n')).get(ID)!;
    expect(r.cpuPct).toBeNull();
    expect(r.memLimit).toBeNull();
    expect(r.cpuQuota).toBeNull();
  });

  it('reads nothing when the section is empty or the host has no containers', () => {
    expect(parseCgroupStats('').size).toBe(0);
    expect(parseCgroupStats('elapsed_ms|1').size).toBe(0);
  });
});

describe('parsePsPpid', () => {
  const RAW = [
    '    PID    PPID USER     %CPU %MEM   RSS ELAPSED COMMAND',
    '      1       0 root      0.0  0.0 15316   15428 /sbin/init splash',
    '   8354    8330 fox       4.9  0.2 68328 3372014 python3 -m open_webui serve --host 0.0.0.0',
  ].join('\n');

  it('reads pid, parent, usage and the whole command line', () => {
    const rows = parsePsPpid(RAW);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      pid: 8354, ppid: 8330, user: 'fox', cpu: 4.9, mem: 0.2, rss: 68328, elapsed: 3372014,
      cmd: 'python3 -m open_webui serve --host 0.0.0.0',
    });
  });

  it('keeps a BSD etime clock as no seconds rather than a wrong number', () => {
    const [r] = parsePsPpid('  7 1 root 0.0 0.0 100 01-02:03:04 sleep');
    expect(r.elapsed).toBeNull();
    expect(r.cmd).toBe('sleep');
  });
});

/**
 * The tree is cut from the host's process table by cgroup membership, so
 * it carries host pids -- pid 1 inside the container is 8354 outside.
 */
describe('containerProcessTree', () => {
  const ALL = parsePsPpid([
    '1 0 root 0.0 0.0 1 1 init',
    '8354 8330 fox 1.0 0.1 10 1 docker-init',
    '8400 8354 fox 2.0 0.2 20 1 python3 worker',
    '8500 8400 fox 0.5 0.1 5 1 sh -c hook',
    '8401 8354 fox 0.1 0.1 5 1 redis-server',
    '9999 1 root 0.0 0.0 1 1 unrelated',
  ].join('\n'));

  it('nests children under parents, in pid order, with depth', () => {
    const tree = containerProcessTree([8354, 8400, 8401, 8500], ALL);
    expect(tree.map((p) => [p.pid, p.depth])).toEqual([[8354, 0], [8400, 1], [8500, 2], [8401, 1]]);
  });

  it('leaves out pids the cgroup owns but ps no longer lists, and never pulls in outsiders', () => {
    const tree = containerProcessTree([8354, 4242], ALL);
    expect(tree.map((p) => p.pid)).toEqual([8354]);
  });

  it('starts a new branch for a process whose parent lives outside the cgroup', () => {
    // A runtime that reparents an orphan to the host's init keeps it in the cgroup.
    const tree = containerProcessTree([8400, 8500, 9999], ALL);
    expect(tree.map((p) => [p.pid, p.depth])).toEqual([[8400, 0], [8500, 1], [9999, 0]]);
  });
});

describe('attachContainerResources', () => {
  const ID = 'a'.repeat(64);
  it('marries stats and a tree onto the ps row by id prefix, and a stopped one gets neither', () => {
    const stats = parseCgroupStats([`${ID}|a|0|0|0`, 'elapsed_ms|1000', `${ID}|b|500000|0|0`, `${ID}|procs|8354`].join('\n'));
    const procs = parsePsPpid('8354 1 fox 3.0 0.1 10 5 python3');
    const out = attachContainerResources(
      [{ id: 'aaaaaaaaaaaa', name: 'web' }, { id: 'bbbbbbbbbbbb', name: 'old' }], stats, procs,
    );
    expect(out[0].resources?.cpuPct).toBe(50);
    expect(out[0].processes?.map((p) => p.pid)).toEqual([8354]);
    expect(out[1].resources).toBeNull();
    expect(out[1].processes).toEqual([]);
  });

  it('leaves rows untouched when the probe carried no such sections', () => {
    const rows = [{ id: 'aaaaaaaaaaaa' }];
    expect(attachContainerResources(rows, new Map(), [])).toBe(rows);
  });
});

/**
 * Which session file a harness process is writing, tied from the host
 * side: the cwd names the project dir, the file is the one born or written
 * since the process started. A harness never holds the file open, so this
 * is the only tie there is.
 */
describe('harness sessions', () => {
  const CLAUDE = '/home/fox/.claude/projects/-home-fox-git-arborist';
  const RAW = [
    '9358|proc|1789379938|/home/fox/git/arborist',
    `9358|file|1789396096|1789379940|${CLAUDE}/e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b.jsonl`,
    `9358|file|1789351463|1789329647|${CLAUDE}/39e020df-a0df-42ce-8061-ed8e72e7a98e.jsonl`,
    '1933745|proc|1789396050|/home/fox/git/arborist',
    `1933745|file|1789396096|1789379940|${CLAUDE}/e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b.jsonl`,
    '1940720|proc|1789396135|/home/fox/git/uncloseai-cli',
    '1940720|file|1789396393|0|/home/fox/.uncloseai/unfirehose/home-fox-git-uncloseai-cli/d3dd7b3c-1e7b-406c-9556-4a5ae8b8f5a6.jsonl',
    '1973159|proc|1789396338|/home/fox/git/arborist/bench/x',
  ].join('\n');

  it('reads each process with its start, cwd and candidate files', () => {
    const m = parseHarnessSessions(RAW);
    expect(m.size).toBe(4);
    expect(m.get(9358)).toMatchObject({ start: 1789379938, cwd: '/home/fox/git/arborist' });
    expect(m.get(9358)!.files).toHaveLength(2);
    // Birth 0 is a filesystem that does not record it, not the epoch.
    expect(m.get(1940720)!.files[0].birth).toBeNull();
    expect(m.get(1973159)!.files).toEqual([]);
  });

  it('prefers the id-named file the command line resumes, at any age or slug', () => {
    // unclose --resume <id>: the probe emits it as `idfile`, even though it
    // predates the process by days and lives in a different slug dir than cwd.
    const OLD = '/home/fox/.uncloseai/unfirehose/home-fox-git-arborist/51149aa4-d945-46fd-8aae-fd4967172650.jsonl';
    const raw = [
      '2100|proc|1789396000|/home/fox/git/arborist/bench/workspace',
      `2100|idfile|1788000000|1787990000|${OLD}`,
      '2100|file|1789396500|1789396400|/home/fox/.uncloseai/unfirehose/home-fox-git-arborist-bench-workspace/aaaa1111-2222-3333-4444-555566667777.jsonl',
    ].join('\n');
    const s = resolveHarnessSession(parseHarnessSessions(raw).get(2100)!, 'uncloseai')!;
    expect(s.sessionId).toBe('51149aa4-d945-46fd-8aae-fd4967172650');
    expect(s.matched).toBe('named');
    expect(s.path).toBe(OLD);
  });

  it('ties a process to the file born as it started', () => {
    const s = resolveHarnessSession(parseHarnessSessions(RAW).get(9358)!)!;
    expect(s).toEqual({
      sessionId: 'e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b', project: '-home-fox-git-arborist', harness: 'claude-code',
      path: `${CLAUDE}/e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b.jsonl`, matched: 'born',
    });
  });

  it('gives a fork in the same cwd its parent\'s file, by the newest write since it started', () => {
    const s = resolveHarnessSession(parseHarnessSessions(RAW).get(1933745)!, 'claude')!;
    expect(s.sessionId).toBe('e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b');
    expect(s.matched).toBe('written');
  });

  it('never ties a process to another harness\'s file', () => {
    // unclose run from inside a claude session: same cwd, claude's file is
    // the newest thing there, and nothing unclose says goes into it.
    expect(resolveHarnessSession(parseHarnessSessions(RAW).get(1933745)!, 'uncloseai')).toBeNull();
  });

  it('names a native harness by its dotdir', () => {
    const s = resolveHarnessSession(parseHarnessSessions(RAW).get(1940720)!)!;
    expect(s).toMatchObject({ harness: 'uncloseai', project: 'home-fox-git-uncloseai-cli', sessionId: 'd3dd7b3c-1e7b-406c-9556-4a5ae8b8f5a6', matched: 'written' });
  });

  it('recognizes an Antigravity (agy) transcript path under .gemini/antigravity-cli/brain', () => {
    const agyPath = '/home/fox/.gemini/antigravity-cli/brain/c6a5b516-8a2f-45f2-bce0-176e273069e6/.system_generated/logs/transcript.jsonl';
    const s = resolveHarnessSession({
      start: 1789396000,
      cwd: '/home/fox/git/unfirehose-nextjs-logger',
      files: [{ path: agyPath, mtime: 1789396100, birth: 1789396005 }],
    }, 'agy')!;
    expect(s).toEqual({
      sessionId: 'c6a5b516-8a2f-45f2-bce0-176e273069e6',
      project: 'agy',
      harness: 'agy',
      path: agyPath,
      matched: 'born',
    });
  });

  it('guesses the newest file, and says so, when nothing was written since the start', () => {
    // A resumed session waiting at its prompt: the file predates the process.
    const s = resolveHarnessSession({ start: 1789400000, cwd: '/x', files: [
      { path: `${CLAUDE}/old.jsonl`, mtime: 1789390000, birth: 1789380000 },
      { path: `${CLAUDE}/older.jsonl`, mtime: 1789300000, birth: null },
    ] })!;
    expect(s.sessionId).toBe('old');
    expect(s.matched).toBe('nearest');
  });

  it('has nothing to say for a process whose files it cannot see', () => {
    // unclose inside a container: its cwd and home are in another namespace.
    expect(resolveHarnessSession(parseHarnessSessions(RAW).get(1973159)!)).toBeNull();
  });

  it('hangs the session on the matching harness process row and leaves the rest alone', () => {
    const rows = [{ pid: 9358, harness: 'claude' }, { pid: 1973159, harness: 'uncloseai' }, { pid: 42, harness: 'claude' }, { pid: 1933745, harness: 'uncloseai' }];
    const out = attachHarnessSessions(rows, parseHarnessSessions(RAW));
    expect(out[0].session?.sessionId).toBe('e79ed1ce-2af9-4184-ae1b-c5f4f7e07f9b');
    expect(out[0].cwd).toBe('/home/fox/git/arborist');
    expect(out[1].session).toBeNull();
    expect(out[2].session).toBeUndefined();
    expect(out[3].session).toBeNull();
    expect(attachHarnessSessions(rows, new Map())).toBe(rows);
  });
});

/**
 * Containers found through the cgroup filesystem when the docker socket is
 * refused -- a user in sudo but not docker (cammy) cannot run `docker ps`,
 * yet every running container's cgroup is world-readable.
 */
describe('parseDockerCgroup', () => {
  const RAW = [
    'docker|1e0b0369687fe945abbb17cd3b5120d85532e10ea7d0c4fc491b82ae9dd0c1c6|3141442|tini',
    'docker|fb000e9f55d9aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777|8100|postgres',
    'docker|not-hex|1|nope',
  ].join('\n');
  it('reads each running container with its short id, root pid and root command', () => {
    const cs = parseDockerCgroup(RAW);
    expect(cs).toHaveLength(2);
    expect(cs[0]).toEqual({ runtime: 'docker', id: '1e0b0369687f', fullId: '1e0b0369687fe945abbb17cd3b5120d85532e10ea7d0c4fc491b82ae9dd0c1c6', rootPid: 3141442, rootComm: 'tini' });
    expect(cs[1].rootComm).toBe('postgres');
  });
  it('reads lxc and nspawn machines by their name, not a hex id', () => {
    const cs = parseDockerCgroup([
      'lxc|rhodecode-01|4001|systemd',
      'nspawn|buildbot|4100|systemd',
    ].join('\n'));
    expect(cs[0]).toEqual({ runtime: 'lxc', id: 'rhodecode-01', fullId: 'rhodecode-01', rootPid: 4001, rootComm: 'systemd' });
    expect(cs[1]).toMatchObject({ runtime: 'nspawn', id: 'buildbot' });
  });
  it('still reads the old two-field docker-only shape', () => {
    const [c] = parseDockerCgroup('1e0b0369687fe945abbb17cd3b5120d85532e10ea7d0c4fc491b82ae9dd0c1c6|900|tini');
    expect(c).toMatchObject({ runtime: 'docker', id: '1e0b0369687f', rootPid: 900 });
  });
  it('reads nothing without a scan', () => {
    expect(parseDockerCgroup('none')).toEqual([]);
    expect(parseDockerCgroup('')).toEqual([]);
  });
});

describe('mergeCgroupContainers', () => {
  const cg = parseDockerCgroup('docker|1e0b0369687fe945abbb17cd3b5120d85532e10ea7d0c4fc491b82ae9dd0c1c6|3141442|tini');
  it('synthesizes a running row when docker ps saw nothing, named by short id and root command', () => {
    const out = mergeCgroupContainers([], cg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: '1e0b0369687f', name: 'tini', state: 'running', pid: 3141442, rootComm: 'tini', runtime: 'docker', viaCgroup: true });
  });
  it('names an lxc/nspawn container by its machine name, not its root process', () => {
    const out = mergeCgroupContainers([], parseDockerCgroup('lxc|rhodecode-01|4001|systemd'));
    expect(out[0]).toMatchObject({ id: 'rhodecode-01', name: 'rhodecode-01', runtime: 'lxc', viaCgroup: true });
  });
  it('decodes a systemd-escaped machine name for display, keeps the raw id for stats', () => {
    const out = mergeCgroupContainers([], parseDockerCgroup('nspawn|qemu\\x2d1\\x2d6akuma|4200|systemd'));
    expect(out[0]).toMatchObject({ id: 'qemu\\x2d1\\x2d6akuma', name: 'qemu-1-6akuma', runtime: 'nspawn' });
  });
  it('does not duplicate a container the socket already reported', () => {
    const docker = [{ id: '1e0b0369687f', name: 'rhodecode', image: 'rhodecode:latest', status: 'Up 2 days', ports: '' }];
    const out = mergeCgroupContainers(docker, cg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: 'rhodecode' });
  });
  it('leaves the docker list untouched when the scan found nothing', () => {
    const docker = [{ id: 'abc', name: 'x' }];
    expect(mergeCgroupContainers(docker, [])).toBe(docker);
  });
});

/**
 * Virtual machines, as the host sees them. No guest on our mesh was running
 * when these were written (guile's libvirt qemu daemon was down, 2026-10-14),
 * so the fixtures are the documented shapes -- libvirt 9's qemu argv, virsh
 * 9's padded table, xl's and VBoxManage's -- carrying guile's real domain
 * names from /var/lib/libvirt/qemu/domain-38-11_buildunturfcom and friends.
 */
const LIBVIRT_ARGV = '/usr/bin/qemu-system-x86_64 -name guest=11_buildunturfcom,debug-threads=on -S '
  + '-object {"qom-type":"secret","id":"masterKey0","format":"raw","file":"/var/lib/libvirt/qemu/domain-38-11_buildunturfcom/master-key.aes"} '
  + '-machine pc-q35-7.2,usb=off,vmport=off,dump-guest-core=off,memory-backend=pc.ram,acpi=on -accel kvm -cpu host,migratable=on '
  + '-m size=8388608k -object {"qom-type":"memory-backend-ram","id":"pc.ram","size":8589934592} -overcommit mem-lock=off '
  + '-smp 4,sockets=4,cores=1,threads=1 -uuid 7d2f0c1e-3b4a-4f8e-9c2d-1a2b3c4d5e6f -no-user-config -nodefaults '
  + '-blockdev {"driver":"file","filename":"/var/lib/libvirt/images/11_buildunturfcom.qcow2","node-name":"libvirt-1-storage","auto-read-only":true,"discard":"unmap"} '
  + '-blockdev {"node-name":"libvirt-1-format","read-only":false,"driver":"qcow2","file":"libvirt-1-storage"} '
  + '-device {"driver":"virtio-blk-pci","bus":"pci.3","addr":"0x0","drive":"libvirt-1-format","id":"virtio-disk0","bootindex":1} -msg timestamp=on';

const HAND_ARGV = 'qemu-system-x86_64 -enable-kvm -name 6_akuma2204 -m 2048 -smp 2 -drive file=/srv/vm/akuma.qcow2,if=virtio -cdrom /srv/iso/ubuntu-22.04.iso';

const VIRSH = [
  ' Id   Name                State',
  '------------------------------------',
  ' 38   11_buildunturfcom   running',
  ' 37   6_akuma2204         running',
  ' -    10_lab11            shut off',
];

const VMS_RAW = [
  `proc|   4211  12.3  6.4 864000 86400 ${LIBVIRT_ARGV}`,
  `proc|   4300   0.5  1.1 210000 3600 ${HAND_ARGV}`,
  ...VIRSH.map((l) => `virsh|${l}`),
].join('\n');

describe('parseQemuArgv', () => {
  it('reads a libvirt command line: guest name, kvm, memory in k, smp list, uuid, JSON blockdev', () => {
    const a = parseQemuArgv(LIBVIRT_ARGV);
    expect(a).toEqual({
      name: '11_buildunturfcom', accel: 'kvm', vcpus: 4, memMB: 8192,
      uuid: '7d2f0c1e-3b4a-4f8e-9c2d-1a2b3c4d5e6f',
      disks: ['/var/lib/libvirt/images/11_buildunturfcom.qcow2'],
    });
  });
  it('reads a hand-run command line: bare name, -enable-kvm, MiB, -drive file= and -cdrom', () => {
    const a = parseQemuArgv(HAND_ARGV);
    expect(a).toMatchObject({ name: '6_akuma2204', accel: 'kvm', vcpus: 2, memMB: 2048, uuid: null });
    expect(a.disks).toEqual(['/srv/vm/akuma.qcow2', '/srv/iso/ubuntu-22.04.iso']);
  });
  it('knows software emulation from accel=tcg on -machine', () => {
    expect(parseQemuArgv('qemu-system-aarch64 -M virt,accel=tcg -m 1G -smp cpus=2').accel).toBe('tcg');
  });
});

describe('qemu size words', () => {
  it('reads -m in every spelling qemu takes, as MiB', () => {
    expect(parseQemuMemMB('4096')).toBe(4096);
    expect(parseQemuMemMB('size=4194304k')).toBe(4096);
    expect(parseQemuMemMB('2G')).toBe(2048);
    expect(parseQemuMemMB('512M')).toBe(512);
    expect(parseQemuMemMB('4096,slots=4,maxmem=16G')).toBe(4096);
    expect(parseQemuMemMB(undefined)).toBeNull();
  });
  it('reads -smp as a count, a list, or cpus=', () => {
    expect(parseQemuSmp('4')).toBe(4);
    expect(parseQemuSmp('4,sockets=4,cores=1,threads=1')).toBe(4);
    expect(parseQemuSmp('cpus=8,maxcpus=16')).toBe(8);
    expect(parseQemuSmp('sockets=2,cores=4,maxcpus=8')).toBe(8);
  });
});

describe('hypervisor tables', () => {
  it('reads a padded virsh table, "-" id as not running, two-word states intact', () => {
    expect(parseVirshList(VIRSH)).toEqual([
      { id: 38, name: '11_buildunturfcom', state: 'running' },
      { id: 37, name: '6_akuma2204', state: 'running' },
      { id: null, name: '10_lab11', state: 'shut off' },
    ]);
  });
  it('reads an older single-spaced virsh table too', () => {
    expect(parseVirshList(['Id Name State', '---', '3 web running', '- db shut off'])).toEqual([
      { id: 3, name: 'web', state: 'running' }, { id: null, name: 'db', state: 'shut off' },
    ]);
  });
  it('reads xl list, skipping Domain-0 and decoding the state flags', () => {
    const rows = parseXlList([
      'Name                                        ID   Mem VCPUs\tState\tTime(s)',
      'Domain-0                                     0  4096     4     r-----     123.4',
      'lab-xen                                      3  2048     2     -b----      12.0',
      'old-xen                                      5   512     1     ---s--       0.3',
    ]);
    expect(rows).toEqual([
      { name: 'lab-xen', id: 3, memMB: 2048, vcpus: 2, state: 'running' },
      { name: 'old-xen', id: 5, memMB: 512, vcpus: 1, state: 'shut off' },
    ]);
  });
  it('reads VBoxManage list vms', () => {
    expect(parseVboxList(['"win11-test" {5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d}', 'garbage'])).toEqual([
      { name: 'win11-test', uuid: '5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d' },
    ]);
  });
});

describe('parseVms', () => {
  it('merges a running guest across its process and the virsh table, and lists the defined-but-off one', () => {
    const vms = parseVms(VMS_RAW);
    expect(vms.map((v) => v.name)).toEqual(['11_buildunturfcom', '6_akuma2204', '10_lab11']);
    expect(vms[0]).toMatchObject({
      hypervisor: 'qemu', accel: 'kvm', state: 'running', pid: 4211, vcpus: 4, memMB: 8192,
      cpuPct: 12.3, memPct: 6.4, rssKB: 864000, uptimeSeconds: 86400, sources: ['proc', 'virsh'], containerId: null,
    });
    expect(vms[2]).toMatchObject({ hypervisor: 'qemu', state: 'shut off', pid: null, sources: ['virsh'] });
  });
  it('keeps a qemu whose argv names no guest, under its pid', () => {
    const [vm] = parseVms('proc| 900 1.0 0.5 1000 10 qemu-system-x86_64 -m 1024 -smp 1');
    expect(vm).toMatchObject({ name: 'qemu 900', state: 'running', memMB: 1024, vcpus: 1 });
  });
  it('reads VirtualBox from the headless process and the two lists', () => {
    const vms = parseVms([
      'proc| 7000 3.2 2.0 500000 300 /usr/lib/virtualbox/VBoxHeadless --comment win11-test --startvm 5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d',
      'vboxrun|"win11-test" {5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d}',
      'vbox|"win11-test" {5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d}',
      'vbox|"freebsd-14" {aaaa1111-2222-3333-4444-555555555555}',
    ].join('\n'));
    expect(vms).toHaveLength(2);
    expect(vms[0]).toMatchObject({ hypervisor: 'virtualbox', name: 'win11-test', state: 'running', pid: 7000, uuid: '5c8d1a2b-3e4f-4a5b-8c9d-0e1f2a3b4c5d', sources: ['proc', 'vbox'] });
    expect(vms[1]).toMatchObject({ hypervisor: 'virtualbox', name: 'freebsd-14', state: 'powered off', pid: null });
  });
  it('reads xen guests from xl', () => {
    const vms = parseVms('xl|Name ID Mem VCPUs State Time(s)\nxl|Domain-0 0 4096 4 r----- 1.0\nxl|lab-xen 3 2048 2 -b---- 12.0');
    expect(vms).toEqual([expect.objectContaining({ hypervisor: 'xen', name: 'lab-xen', state: 'running', memMB: 2048, vcpus: 2, sources: ['xl'] })]);
  });
  it('reads nothing from a host without guests', () => {
    expect(parseVms('none')).toEqual([]);
    expect(parseVms('')).toEqual([]);
  });
});

describe('linkVmContainers', () => {
  it('points a libvirt guest at the machined scope the cgroup scan listed, by the raw id stats are keyed under', () => {
    const containers = mergeCgroupContainers([], parseDockerCgroup([
      'nspawn|qemu\\x2d38\\x2d11_buildunturfcom|4211|qemu-system-x86',
      'nspawn|buildbot|4100|systemd',
    ].join('\n')));
    const vms = linkVmContainers(parseVms(VMS_RAW), containers);
    expect(vms[0].containerId).toBe('qemu\\x2d38\\x2d11_buildunturfcom');
    expect(vms[1].containerId).toBeNull();
  });
  it('is a no-op with nothing to link', () => {
    const vms = parseVms(VMS_RAW);
    expect(linkVmContainers(vms, [])).toBe(vms);
  });
});

describe('parseProbeOutput carries the guests', () => {
  const section = (name: string, body: string) => `===SECTION:${name}===\n${body}\n`;
  it('lists vms beside containers, linked to their machined scopes', () => {
    const node = parseProbeOutput([
      section('HOSTNAME', 'guile'),
      section('DOCKER_CGROUP', 'nspawn|qemu\\x2d38\\x2d11_buildunturfcom|4211|qemu-system-x86'),
      section('VMS', VMS_RAW),
      section('END', ''),
    ].join(''), 'guile.foxhop.net');
    expect(node.vms).toHaveLength(3);
    expect(node.vms[0]).toMatchObject({ name: '11_buildunturfcom', containerId: 'qemu\\x2d38\\x2d11_buildunturfcom' });
    expect(node.containers.map((c) => c.name)).toContain('qemu-38-11_buildunturfcom');
  });
  it('gives an older probe, or a host without guests, an empty list', () => {
    expect(parseProbeOutput(section('HOSTNAME', 'cammy') + section('END', ''), 'cammy').vms).toEqual([]);
    expect(parseProbeOutput(section('HOSTNAME', 'cammy') + section('VMS', 'none') + section('END', ''), 'cammy').vms).toEqual([]);
  });
});
