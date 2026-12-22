import { describe, it, expect } from 'vitest';
import {
  parseQemuMemMB,
  parseQemuSmp,
  parseQemuArgv,
  parseVirshList,
  parseXlList,
  parseVboxList,
  parseVms,
  linkVmContainers,
} from './node-probe-vms';

describe('parseQemuMemMB', () => {
  it('parses bare MiB, k/M/G/T suffixes, size=/mem= prefixes, and invalid inputs', () => {
    expect(parseQemuMemMB(undefined)).toBeNull();
    expect(parseQemuMemMB('invalid')).toBeNull();
    expect(parseQemuMemMB('4096')).toBe(4096);
    expect(parseQemuMemMB('size=4194304k')).toBe(4096);
    expect(parseQemuMemMB('mem=2G,slots=4,maxmem=16G')).toBe(2048);
    expect(parseQemuMemMB('1T')).toBe(1048576);
    expect(parseQemuMemMB('512MiB')).toBe(512);
  });
});

describe('parseQemuSmp', () => {
  it('parses bare count, cpus=, maxcpus=, and invalid inputs', () => {
    expect(parseQemuSmp(undefined)).toBeNull();
    expect(parseQemuSmp('4')).toBe(4);
    expect(parseQemuSmp('4,sockets=2,cores=2')).toBe(4);
    expect(parseQemuSmp('cpus=8,maxcpus=16')).toBe(8);
    expect(parseQemuSmp('maxcpus=6')).toBe(6);
    expect(parseQemuSmp('sockets=2')).toBeNull();
  });
});

describe('parseQemuArgv', () => {
  it('parses libvirt-style qemu argv with guest=, -accel, -machine, -blockdev JSON/kv, -drive, -hd*, -cdrom', () => {
    const argv = [
      '/usr/bin/qemu-system-x86_64',
      '-name guest=build-vm,debug-threads=on',
      '-uuid 1111-2222',
      '-m size=8388608k',
      '-smp 4,sockets=4',
      '-accel tcg',
      '-accel kvm',
      '-machine pc-q35,accel=tcg',
      '-drive file=/var/lib/a.qcow2,if=virtio',
      '-blockdev {"driver":"file","filename":"/var/lib/b.qcow2"}',
      '-blockdev driver=file,filename=/var/lib/c.qcow2',
      '-hda /var/lib/a.qcow2',
      '-hdb /var/lib/d.img',
      '-cdrom /var/lib/iso.iso',
    ].join(' ');

    expect(parseQemuArgv(argv)).toEqual({
      name: 'build-vm',
      accel: 'kvm',
      vcpus: 4,
      memMB: 8192,
      uuid: '1111-2222',
      disks: ['/var/lib/a.qcow2', '/var/lib/b.qcow2', '/var/lib/c.qcow2', '/var/lib/d.img', '/var/lib/iso.iso'],
    });
  });

  it('handles -enable-kvm, -M accel=kvm, -M accel=tcg, plain -name, and missing trailing args', () => {
    expect(parseQemuArgv('qemu -name plain-vm -enable-kvm -hdc /x.img')).toMatchObject({
      name: 'plain-vm',
      accel: 'kvm',
      disks: ['/x.img'],
    });
    expect(parseQemuArgv('qemu -M q35,accel=kvm -hdd /y.img')).toMatchObject({
      name: '',
      accel: 'kvm',
      disks: ['/y.img'],
    });
    expect(parseQemuArgv('qemu -M q35,accel=tcg -name')).toMatchObject({
      name: '',
      accel: 'tcg',
    });
  });
});

describe('parseVirshList, parseXlList, parseVboxList', () => {
  it('parses padded and single-spaced virsh output', () => {
    const rows = parseVirshList([
      ' Id   Name                State',
      '------------------------------------',
      ' 38   11_buildunturfcom   running',
      ' -    10_lab11            shut off',
      ' 5 legacy-vm paused in host',
      'badline',
    ]);
    expect(rows).toEqual([
      { id: 38, name: '11_buildunturfcom', state: 'running' },
      { id: null, name: '10_lab11', state: 'shut off' },
      { id: 5, name: 'legacy-vm', state: 'paused in host' },
    ]);
  });

  it('parses xl list states and skips Domain-0', () => {
    const rows = parseXlList([
      'Name                                        ID   Mem VCPUs      State   Time(s)',
      'Domain-0                                     0  4096     4     r-----   100.0',
      'vm-run                                       1  2048     2     -b----    12.0',
      'vm-pause                                     2  1024     1     --p---     1.0',
      'vm-shut                                      3  1024     1     ---s--     1.0',
      'vm-crash                                     4  1024     1     ----c-     1.0',
      'vm-die                                       5  1024     1     -----d     1.0',
      'vm-unk                                       6  1024     1     ------     1.0',
      'short',
    ]);
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      ['vm-run', 'running'],
      ['vm-pause', 'paused'],
      ['vm-shut', 'shut off'],
      ['vm-crash', 'crashed'],
      ['vm-die', 'dying'],
      ['vm-unk', 'unknown'],
    ]);
  });

  it('parses VBoxManage list vms lines', () => {
    expect(parseVboxList(['"Win11" {1234abcd-5678-ef90-1234-567890abcdef}', 'garbage'])).toEqual([
      { name: 'Win11', uuid: '1234abcd-5678-ef90-1234-567890abcdef' },
    ]);
  });
});

describe('parseVms and linkVmContainers', () => {
  it('returns empty for empty or none', () => {
    expect(parseVms('')).toEqual([]);
    expect(parseVms('none')).toEqual([]);
  });

  it('merges proc, virsh, xl, vbox, and vboxrun across hypervisors', () => {
    const raw = [
      'no-pipe-line',
      'proc|not-a-proc-row',
      'proc|101 12.5 4.2 524288 3600 /usr/bin/qemu-system-x86_64 -name guest=11_buildunturfcom -m 4096 -smp 2 -enable-kvm',
      'proc|102 1.0 0.5 102400 120 /usr/bin/qemu-system-x86_64 -m 512',
      'proc|201 3.5 2.0 204800 900 /usr/lib/virtualbox/VBoxHeadless --startvm Win11',
      'proc|202 0.5 0.2 50000 60 /usr/lib/virtualbox/VBoxHeadless',
      'virsh| 38   11_buildunturfcom   running',
      'virsh| -    10_lab11            shut off',
      'xl|xen-app 2 2048 2 -b---- 50.0',
      'vbox|"Win11" {aaaaaaaa-1111-2222-3333-444444444444}',
      'vbox|"FreeBSD" {bbbbbbbb-1111-2222-3333-444444444444}',
      'vbox|"LinuxBox" {cccccccc-1111-2222-3333-444444444444}',
      'vboxrun|"LinuxBox" {cccccccc-1111-2222-3333-444444444444}',
    ].join('\n');

    const vms = parseVms(raw);
    expect(vms.find((v) => v.name === '11_buildunturfcom')).toMatchObject({
      hypervisor: 'qemu',
      accel: 'kvm',
      pid: 101,
      memMB: 4096,
      vcpus: 2,
      state: 'running',
      sources: ['proc', 'virsh'],
    });
    expect(vms.find((v) => v.name === 'qemu 102')).toMatchObject({ hypervisor: 'qemu', pid: 102, memMB: 512 });
    expect(vms.find((v) => v.name === '10_lab11')).toMatchObject({ hypervisor: 'qemu', state: 'shut off', sources: ['virsh'] });
    expect(vms.find((v) => v.name === 'xen-app')).toMatchObject({ hypervisor: 'xen', memMB: 2048, vcpus: 2, state: 'running', sources: ['xl'] });
    expect(vms.find((v) => v.name === 'Win11')).toMatchObject({
      hypervisor: 'virtualbox',
      pid: 201,
      uuid: 'aaaaaaaa-1111-2222-3333-444444444444',
      state: 'running',
      sources: ['proc', 'vbox'],
    });
    expect(vms.find((v) => v.name === 'VBoxHeadless 202')).toMatchObject({ hypervisor: 'virtualbox', pid: 202 });
    expect(vms.find((v) => v.name === 'FreeBSD')).toMatchObject({ hypervisor: 'virtualbox', state: 'powered off', sources: ['vbox'] });
    expect(vms.find((v) => v.name === 'LinuxBox')).toMatchObject({ hypervisor: 'virtualbox', state: 'running', sources: ['vbox'] });

    // linkVmContainers
    expect(linkVmContainers([], [{ id: 'qemu\\x2d38\\x2d11_buildunturfcom', runtime: 'nspawn' }])).toEqual([]);
    expect(linkVmContainers(vms, [])).toBe(vms);
    expect(linkVmContainers(vms, [{ id: 'docker-1', runtime: 'docker' }])).toBe(vms);

    const linked = linkVmContainers(vms, [
      { id: 'qemu\\x2d38\\x2d11_buildunturfcom', runtime: 'nspawn' },
      { id: 'other-container', runtime: 'nspawn' },
    ]);
    expect(linked.find((v) => v.name === '11_buildunturfcom')?.containerId).toBe('qemu\\x2d38\\x2d11_buildunturfcom');
    expect(linked.find((v) => v.name === '10_lab11')?.containerId).toBeNull();
  });
});
