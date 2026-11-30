import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { storedBeyond, refreshRanges, createLedgerBackfillTick, LEDGER_BACKFILL_TICK_MS } from './payloads';
import { superviseChild } from './sampler-supervisor';

describe('storedBeyond', () => {
  it('keeps the ranges a request stored that no warm tick owns, once each', () => {
    expect(storedBeyond(() => ['7d', '90d', 'all', '90d', '28d'], ['24h', '7d'], ['28d'])).toEqual(['90d', 'all']);
  });
});

describe('refreshRanges', () => {
  it('logs a rebuild, says nothing for a skip, and carries on past a failure', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    refreshRanges('dashboard', (range) => {
      seen.push(range);
      if (range === 'bad') throw new Error('locked');
      return range === 'skip' ? null : {};
    }, ['7d', 'skip', 'bad', 'all'], 1000);
    expect(seen).toEqual(['7d', 'skip', 'bad', 'all']);
    expect(log.mock.calls.map((c) => String(c[0]).split(' in ')[0])).toEqual(['[payloads] dashboard 7d', '[payloads] dashboard all']);
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('superviseChild', () => {
  it('forks with its flag set and starts the child again when it exits', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'uf-child-'));
    const entry = path.join(dir, 'child.mjs');
    // Exits at once unless the flag is set, so a run without it shows as no restart line.
    writeFileSync(entry, "if (process.env.UF_TEST_CHILD === '1') process.exit(3);\n");
    const lines: string[] = [];
    const sup = superviseChild('probe', entry, 'UF_TEST_CHILD', (l) => lines.push(l));
    await vi.waitFor(() => expect(lines.some((l) => l.includes('probe exited (code 3)'))).toBe(true), { timeout: 5000 });
    sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(lines[0]).toMatch(/^\[worker\] probe started \(pid \d+\)$/);
  });
});

describe('createLedgerBackfillTick', () => {
  const fakeDb = {} as Parameters<typeof createLedgerBackfillTick>[0]['db'] extends () => infer D ? D : never;

  it('runs head catch-up and backfill, logs progress, announces completion once, and resumes after rebuild', () => {
    const logs: string[] = [];
    const errors: unknown[] = [];
    const scanHead = vi.fn().mockReturnValue({ scanned: 0, recorded: 0, secrets: 0, alerts: 0, head: 10 });
    const backfill = vi.fn()
      .mockReturnValueOnce({ scanned: 100, recorded: 12, secrets: 0, alerts: 0, remaining: 400, done: false })
      .mockReturnValueOnce({ scanned: 50, recorded: 3, secrets: 0, alerts: 0, remaining: 0, done: true })
      .mockReturnValueOnce({ scanned: 0, recorded: 0, secrets: 0, alerts: 0, remaining: 0, done: true })
      // Rebuild rewinds the cursor: done becomes false again, then finishes again.
      .mockReturnValueOnce({ scanned: 20, recorded: 4, secrets: 0, alerts: 0, remaining: 10, done: false })
      .mockReturnValueOnce({ scanned: 10, recorded: 1, secrets: 0, alerts: 0, remaining: 0, done: true });

    const tick = createLedgerBackfillTick({
      db: () => fakeDb,
      scanHead,
      backfill,
      log: (l) => logs.push(l),
      error: (l, e) => errors.push([l, e]),
    });

    expect(LEDGER_BACKFILL_TICK_MS).toBe(15_000);
    expect(tick()).toEqual({ done: false, recorded: 12, remaining: 400 });
    expect(tick()).toEqual({ done: true, recorded: 3, remaining: 0 });
    // Second done tick is silent.
    expect(tick()).toEqual({ done: true, recorded: 0, remaining: 0 });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/^\[payloads\] action ledger: \+12 from 100 tool call\(s\) in \d+ms, 400 block id\(s\) to go$/);
    expect(logs[1]).toBe('[payloads] action ledger: history classified (15 action(s) this run)');

    expect(tick()).toEqual({ done: false, recorded: 4, remaining: 10 });
    expect(tick()).toEqual({ done: true, recorded: 1, remaining: 0 });
    expect(logs).toHaveLength(4);
    expect(logs[3]).toBe('[payloads] action ledger: history classified (20 action(s) this run)');
    expect(scanHead).toHaveBeenCalledTimes(5);
    expect(errors).toEqual([]);
  });

  it('logs and swallows errors so the payloads child stays alive', () => {
    const errors: string[] = [];
    const tick = createLedgerBackfillTick({
      db: () => fakeDb,
      scanHead: () => { throw new Error('SQLITE_BUSY'); },
      backfill: vi.fn(),
      log: () => {},
      error: (l) => errors.push(l),
    });
    expect(tick()).toBeNull();
    expect(errors).toEqual(['[payloads] action ledger failed:']);
  });
});
