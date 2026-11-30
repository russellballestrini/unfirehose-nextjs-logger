import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb } from './test/db-helper';
import { sqlTime, type Interval } from './energy-attribution';
import type { ProxyRequestEvent } from './proxy-adapter';
import {
  attributeProxyRequests,
  fallbackRequestWh,
  upsertProxyRequest,
  refreshProxyRequestEnergy,
} from './proxy-energy';

const T0 = Date.parse('2026-10-26T12:00:00.000Z');
const WH_PER_MJ = 1 / 3_600_000; // 1 millijoule in Wh (~2.78e-7 Wh)

const mkReq = (over: Partial<ProxyRequestEvent> & { id: string; startMs: number; endMs: number; firstTokenMs?: number | null }): ProxyRequestEvent => ({
  id: over.id,
  lane: over.lane ?? 'owner',
  keyId: over.keyId ?? 'k1',
  model: over.model ?? 'Lorbus/Qwen3.6-27B-int4-AutoRound',
  node: over.node ?? '4090-ai.foxhop.net',
  start: new Date(over.startMs).toISOString(),
  firstTokenAt: over.firstTokenMs === null ? null : new Date(over.firstTokenMs ?? over.startMs + 500).toISOString(),
  end: new Date(over.endMs).toISOString(),
  promptTokens: over.promptTokens ?? 3000,
  generatedTokens: over.generatedTokens ?? 140,
  cacheHits: over.cacheHits ?? 0,
  finishReason: over.finishReason ?? 'stop',
  status: over.status ?? 200,
});

describe('attributeProxyRequests (4013 item 5)', () => {
  it('conserves interval measured energy (marginal + idle === allocated === measuredWh) to the millijoule', () => {
    // One 15-second counter-measured interval: 400 W total = 6000 J = 1.666667 Wh.
    // Idle is 100 W -> 0.416667 Wh idle, 1.25 Wh marginal.
    const measuredWh = 6000 / 3600;
    const iv: Interval = {
      ts: T0,
      hours: 15 / 3600,
      watts: 400,
      gpuWatts: 300,
      measuredWh,
      measuredGpuWh: 4500 / 3600,
    };

    // Three overlapping requests inside [T0, T0 + 15s):
    //   r1: [0s, 10s) -> 10s overlap (2s prefill + 8s decode)
    //   r2: [5s, 15s) -> 10s overlap (1s prefill + 9s decode)
    //   r3: [0s, 5s)  ->  5s overlap (0.5s prefill + 4.5s decode)
    // Total overlap = 25s -> shares 40%, 40%, 20%.
    const reqs = [
      mkReq({ id: 'r1', lane: 'owner', startMs: T0, firstTokenMs: T0 + 2000, endMs: T0 + 10_000 }),
      mkReq({ id: 'r2', lane: 'keyed', startMs: T0 + 5000, firstTokenMs: T0 + 6000, endMs: T0 + 15_000 }),
      mkReq({ id: 'r3', lane: 'anonymous', keyId: null, startMs: T0, firstTokenMs: T0 + 500, endMs: T0 + 5000 }),
    ];

    const out = attributeProxyRequests(reqs, [iv], 100);
    expect(out.map((r) => r.grade)).toEqual(['B', 'B', 'B']);

    const sumMarginal = out.reduce((a, r) => a + r.marginalWh, 0);
    const sumIdle = out.reduce((a, r) => a + r.idleWh, 0);
    const sumAllocated = out.reduce((a, r) => a + r.allocatedWh, 0);
    const expectedIdle = 100 * iv.hours;
    const expectedMarginal = measuredWh - expectedIdle;

    // Exact to far better than one millijoule.
    expect(Math.abs(sumMarginal - expectedMarginal)).toBeLessThan(WH_PER_MJ);
    expect(Math.abs(sumIdle - expectedIdle)).toBeLessThan(WH_PER_MJ);
    expect(Math.abs(sumAllocated - measuredWh)).toBeLessThan(WH_PER_MJ);
    expect(out[0].allocatedWh / measuredWh).toBeCloseTo(0.4, 9);
    expect(out[1].allocatedWh / measuredWh).toBeCloseTo(0.4, 9);
    expect(out[2].allocatedWh / measuredWh).toBeCloseTo(0.2, 9);
    expect(out[0].prefillSeconds).toBeCloseTo(2, 9);
    expect(out[0].decodeSeconds).toBeCloseTo(8, 9);
  });

  it('spans multiple 15s intervals accurately and downgrades mixed B + C to grade C', () => {
    const iv1: Interval = { ts: T0, hours: 15 / 3600, watts: 360, gpuWatts: 280, measuredWh: 1.5, measuredGpuWh: 1.1 };
    // Second interval lacks counters -> grade C power-sampled (360 W * 15s = 1.5 Wh).
    const iv2: Interval = { ts: T0 + 15_000, hours: 15 / 3600, watts: 360, gpuWatts: 280 };

    const spanning = mkReq({ id: 'span', startMs: T0 + 10_000, firstTokenMs: T0 + 12_000, endMs: T0 + 20_000 });
    const pureB = mkReq({ id: 'pure-b', startMs: T0, firstTokenMs: T0 + 1000, endMs: T0 + 10_000 });

    const out = attributeProxyRequests([pureB, spanning], [iv1, iv2], 120);
    expect(out.find((r) => r.requestId === 'pure-b')?.grade).toBe('B');
    expect(out.find((r) => r.requestId === 'span')?.grade).toBe('C');

    // Both intervals are covered by at least one request -> total allocated === iv1 + iv2 energy!
    const expectedTotal = 1.5 + 360 * (15 / 3600);
    const sumAllocated = out.reduce((a, r) => a + r.allocatedWh, 0);
    expect(Math.abs(sumAllocated - expectedTotal)).toBeLessThan(WH_PER_MJ);
  });

  it('assigns grade C for power-only intervals and grade D fallback from throughput constants when unsampled', () => {
    const powerOnly: Interval = { ts: T0, hours: 15 / 3600, watts: 240, gpuWatts: 180 };
    const covered = mkReq({ id: 'c-req', startMs: T0, firstTokenMs: T0 + 500, endMs: T0 + 5000 });
    const uncovered = mkReq({
      id: 'd-req',
      startMs: T0 + 60_000,
      firstTokenMs: T0 + 60_500,
      endMs: T0 + 65_000,
      promptTokens: 3000,
      generatedTokens: 70,
    });

    const out = attributeProxyRequests([covered, uncovered], [powerOnly], 100);
    const c = out.find((r) => r.requestId === 'c-req')!;
    const d = out.find((r) => r.requestId === 'd-req')!;
    expect(c.grade).toBe('C');
    expect(Math.abs(c.allocatedWh - 240 * (15 / 3600))).toBeLessThan(WH_PER_MJ);

    expect(d.grade).toBe('D');
    expect(d.marginalWh).toBeCloseTo(fallbackRequestWh(uncovered), 9);
    expect(d.allocatedWh).toBeCloseTo(d.marginalWh, 9);
    // On 4090 (430 W, 3000 prefill tok/s, 70 decode tok/s): 2s GPU time -> 430 * 2 / 3600 Wh.
    expect(d.allocatedWh).toBeCloseTo((430 * 2) / 3600, 6);
  });
});

describe('refreshProxyRequestEnergy against a seeded SQLite database (4013 acceptance)', () => {
  let db = createTestDb();
  beforeEach(() => { db = createTestDb(); });

  it('persists per-request marginal_wh, allocated_wh, and grade B whose sum equals the interval measured energy to the millijoule', () => {
    const NODE = '4090-ai.foxhop.net';
    const RANGE = 262_143_328_850;
    const insSnap = db.prepare(`
      INSERT INTO mesh_snapshots (timestamp, hostname, power_watts, gpu_power_watts, cpu_energy_json, gpu_energy_mj)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    // Two 15-second counter-measured samples spanning [T0, T0 + 15s):
    // RAPL delta = 1.5e9 µJ (100 W CPU), NVML delta = 4.5e6 mJ (300 W GPU) -> total = 6000 J = 1.6666667 Wh.
    insSnap.run(sqlTime(T0), NODE, 100, 300, JSON.stringify([{ uj: 1e9, max: RANGE }]), 1e9);
    insSnap.run(sqlTime(T0 + 15_000), NODE, 100, 300, JSON.stringify([{ uj: 2.5e9, max: RANGE }]), 1e9 + 4.5e6);

    const reqs = [
      mkReq({ id: 'db-r1', lane: 'owner', node: NODE, startMs: T0, firstTokenMs: T0 + 1000, endMs: T0 + 9000 }),
      mkReq({ id: 'db-r2', lane: 'keyed', keyId: 'portal', node: NODE, startMs: T0 + 3000, firstTokenMs: T0 + 3500, endMs: T0 + 12_000 }),
      mkReq({ id: 'db-r3', lane: 'anonymous', keyId: null, node: NODE, startMs: T0 + 9000, firstTokenMs: T0 + 9500, endMs: T0 + 15_000 }),
    ];
    for (const r of reqs) upsertProxyRequest(db, r);

    const attributed = refreshProxyRequestEnergy(db, { idleWatts: 90, now: T0 + 60_000 });
    expect(attributed).toHaveLength(3);

    const stored = db.prepare(
      'SELECT request_id, lane, marginal_wh, allocated_wh, grade FROM proxy_request_energy ORDER BY request_id',
    ).all() as Array<{ request_id: string; lane: string; marginal_wh: number; allocated_wh: number; grade: string }>;

    expect(stored.map((r) => r.grade)).toEqual(['B', 'B', 'B']);
    const intervalMeasuredWh = (1500 + 4500) / 3600;
    const intervalIdleWh = 90 * (15 / 3600);
    const sumMarginal = stored.reduce((a, r) => a + r.marginal_wh, 0);
    const sumAllocated = stored.reduce((a, r) => a + r.allocated_wh, 0);

    // Acceptance: sum of marginal_wh + idle (= allocated_wh) equals the interval's measured energy to the millijoule.
    expect(Math.abs(sumMarginal + intervalIdleWh - intervalMeasuredWh)).toBeLessThan(WH_PER_MJ);
    expect(Math.abs(sumAllocated - intervalMeasuredWh)).toBeLessThan(WH_PER_MJ);
  });
});
