/**
 * Per-request Grade B energy attribution for key-holding proxy events
 * (ticket 4013 item 5).
 *
 * For each 15-second energy interval on a node:
 *   - Overlapping proxy requests share the interval's marginal (above-idle)
 *     energy by measured work: prefill seconds (`firstTokenAt - start`) plus
 *     decode seconds (`end - firstTokenAt`), scaled by the fraction of the
 *     request inside the interval.
 *   - Allocated energy adds each request's wall-time share of the interval's
 *     idle energy.
 *   - Conservation: for any interval with at least one overlapping request,
 *     `sum(marginalWh) + sum(idleWh) === sum(allocatedWh) === intervalTotalWh`
 *     to sub-millijoule floating-point precision.
 *   - Grade:
 *       'B' when every covering interval was counter-measured (RAPL + NVML)
 *       'C' when covered by power-sampled intervals (or mixed B + C)
 *       'D' fallback from throughput constants when no energy interval covers it
 */
import type Database from 'better-sqlite3';
import { MODEL_HARDWARE_HINT, SELF_HOST_HARDWARE, selfHostSeconds } from './pricing';
import { sameBox } from './hostname-match';
import { parseCpuEnergyJson } from './energy-counters';
import {
  hostIntervals,
  idleWindow,
  measuredIdleWindow,
  MAX_SAMPLE_GAP_MS,
  IDLE_WINDOW_DAYS,
  sqlTime,
  type Interval,
  type HotSample,
  type QuietSample,
} from './energy-attribution';
import { parseProxyTimeMs, type ProxyLane, type ProxyRequestEvent } from './proxy-adapter';

export type ProxyEnergyGrade = 'B' | 'C' | 'D';

export interface ProxyRequestAttribution {
  requestId: string;
  lane: ProxyLane;
  keyId: string | null;
  model: string;
  node: string;
  /** Share of above-idle (marginal) energy across intervals overlapping this request, Wh. */
  marginalWh: number;
  /** Share of standing (idle) energy across intervals overlapping this request, Wh. */
  idleWh: number;
  /** Total allocated energy = marginalWh + idleWh, Wh. */
  allocatedWh: number;
  /** Measured prefill seconds inside energy intervals (or request total for Grade D). */
  prefillSeconds: number;
  /** Measured decode seconds inside energy intervals (or request total for Grade D). */
  decodeSeconds: number;
  grade: ProxyEnergyGrade;
}

export interface ProxyAttributionOptions {
  /** Optional relative weight for prefill GPU-seconds vs decode GPU-seconds (default 1). */
  prefillWeight?: number;
  decodeWeight?: number;
}

interface ParsedReq {
  ev: ProxyRequestEvent;
  startMs: number;
  ftMs: number;
  endMs: number;
  durMs: number;
  prefillS: number;
  decodeS: number;
}

function parseReq(ev: ProxyRequestEvent): ParsedReq {
  const startMs = parseProxyTimeMs(ev.start) ?? 0;
  const rawEnd = parseProxyTimeMs(ev.end) ?? startMs;
  const endMs = Math.max(startMs, rawEnd);
  const rawFt = ev.firstTokenAt != null ? parseProxyTimeMs(ev.firstTokenAt) : null;
  const ftMs = rawFt != null ? Math.min(endMs, Math.max(startMs, rawFt)) : endMs;
  const durMs = Math.max(0, endMs - startMs);
  return {
    ev,
    startMs,
    ftMs,
    endMs,
    durMs,
    prefillS: (ftMs - startMs) / 1000,
    decodeS: (endMs - ftMs) / 1000,
  };
}

/** Grade D fallback energy from hardware throughput constants when no samples overlap. */
export function fallbackRequestWh(ev: ProxyRequestEvent): number {
  const hwKey = MODEL_HARDWARE_HINT.find((m) => m.pattern.test(ev.model))?.hardware ?? '3090';
  const hw = SELF_HOST_HARDWARE[hwKey] ?? SELF_HOST_HARDWARE['3090'];
  const cacheRead = Math.min(ev.promptTokens, Math.max(0, ev.cacheHits));
  const uncached = Math.max(0, ev.promptTokens - cacheRead);
  const seconds = selfHostSeconds(hw, uncached, Math.max(0, ev.generatedTokens), cacheRead, 0);
  return (hw.watts * seconds) / 3600;
}

interface ReqAccumulator {
  req: ParsedReq;
  marginalWh: number;
  idleWh: number;
  prefillS: number;
  decodeS: number;
  coveredB: number;
  coveredC: number;
}

function intervalOverlapWork(
  r: ParsedReq,
  ivStart: number,
  ivEnd: number,
  prefillWeight: number,
  decodeWeight: number,
): { ovMs: number; work: number; prefillS: number; decodeS: number } | null {
  if (r.durMs === 0) {
    if (r.startMs >= ivStart && r.startMs < ivEnd) {
      return { ovMs: 1, work: 1, prefillS: 0, decodeS: 0 };
    }
    return null;
  }
  const ovStart = Math.max(r.startMs, ivStart);
  const ovEnd = Math.min(r.endMs, ivEnd);
  const ovMs = ovEnd - ovStart;
  if (!(ovMs > 0)) return null;

  // Fraction of request inside this interval, applied to prefill and decode durations.
  const frac = ovMs / r.durMs;
  const prefillS = r.prefillS * frac;
  const decodeS = r.decodeS * frac;
  const work = prefillS * prefillWeight + decodeS * decodeWeight;
  return { ovMs, work, prefillS, decodeS };
}

/**
 * Attribute each interval's energy on one node across overlapping proxy requests.
 *
 * `idleWatts` may be a constant watts number, a function `(ts) => number | null`,
 * or `null` (when unknown, idle share is 0 and all interval energy is marginal).
 */
export function attributeProxyRequests(
  requests: readonly ProxyRequestEvent[],
  intervals: readonly Interval[],
  idleWatts: number | null | ((ts: number) => number | null) = null,
  opts: ProxyAttributionOptions = {},
): ProxyRequestAttribution[] {
  const prefillWeight = opts.prefillWeight ?? 1;
  const decodeWeight = opts.decodeWeight ?? 1;
  const idleAt = typeof idleWatts === 'function' ? idleWatts : () => idleWatts;

  const accs: ReqAccumulator[] = requests.map((ev) => ({
    req: parseReq(ev),
    marginalWh: 0,
    idleWh: 0,
    prefillS: 0,
    decodeS: 0,
    coveredB: 0,
    coveredC: 0,
  }));

  for (const iv of intervals) {
    if (!(iv.hours > 0)) continue;
    const ivStart = iv.ts;
    const ivEnd = iv.ts + iv.hours * 3_600_000;
    const isGradeB = iv.measuredWh != null;
    const totalWh = isGradeB ? iv.measuredWh! : iv.watts * iv.hours;
    const idleW = idleAt(ivStart);
    const ivIdleWh = idleW != null ? Math.min(totalWh, Math.max(0, idleW) * iv.hours) : 0;
    const ivMarginalWh = Math.max(0, totalWh - ivIdleWh);

    const hits: Array<{ acc: ReqAccumulator; ovMs: number; work: number; prefillS: number; decodeS: number }> = [];
    for (const acc of accs) {
      const ov = intervalOverlapWork(acc.req, ivStart, ivEnd, prefillWeight, decodeWeight);
      if (ov) hits.push({ acc, ...ov });
    }
    if (hits.length === 0) continue;

    const totalWork = hits.reduce((s, h) => s + h.work, 0);
    const totalOvMs = hits.reduce((s, h) => s + h.ovMs, 0);

    for (const h of hits) {
      const workShare = totalWork > 0 ? h.work / totalWork : 1 / hits.length;
      const wallShare = totalOvMs > 0 ? h.ovMs / totalOvMs : 1 / hits.length;
      h.acc.marginalWh += ivMarginalWh * workShare;
      h.acc.idleWh += ivIdleWh * wallShare;
      h.acc.prefillS += h.prefillS;
      h.acc.decodeS += h.decodeS;
      if (isGradeB) h.acc.coveredB += h.ovMs;
      else h.acc.coveredC += h.ovMs;
    }
  }

  return accs.map((a) => {
    const covered = a.coveredB + a.coveredC > 0;
    if (!covered) {
      const est = fallbackRequestWh(a.req.ev);
      return {
        requestId: a.req.ev.id,
        lane: a.req.ev.lane,
        keyId: a.req.ev.keyId,
        model: a.req.ev.model,
        node: a.req.ev.node,
        marginalWh: est,
        idleWh: 0,
        allocatedWh: est,
        prefillSeconds: a.req.prefillS,
        decodeSeconds: a.req.decodeS,
        grade: 'D',
      };
    }
    // Lowest grade present across covering intervals (4013 item 6).
    const grade: ProxyEnergyGrade = a.coveredC === 0 && a.coveredB > 0 ? 'B' : 'C';
    return {
      requestId: a.req.ev.id,
      lane: a.req.ev.lane,
      keyId: a.req.ev.keyId,
      model: a.req.ev.model,
      node: a.req.ev.node,
      marginalWh: a.marginalWh,
      idleWh: a.idleWh,
      allocatedWh: a.marginalWh + a.idleWh,
      prefillSeconds: a.prefillS,
      decodeSeconds: a.decodeS,
      grade,
    };
  });
}

// ── Database storage & refresh ────────────────────────────────────────────────

/** Upsert one proxy request event into `proxy_request_energy` (idempotent on `request_id`). */
export function upsertProxyRequest(db: Database.Database, ev: ProxyRequestEvent): void {
  const startMs = parseProxyTimeMs(ev.start) ?? 0;
  const endMs = Math.max(startMs, parseProxyTimeMs(ev.end) ?? startMs);
  const firstTokenMs = ev.firstTokenAt != null ? parseProxyTimeMs(ev.firstTokenAt) : null;
  db.prepare(`
    INSERT INTO proxy_request_energy (
      request_id, lane, key_id, model, node, start_ms, first_token_ms, end_ms,
      prompt_tokens, generated_tokens, cache_hits, finish_reason, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET
      lane = excluded.lane,
      key_id = excluded.key_id,
      model = excluded.model,
      node = excluded.node,
      start_ms = excluded.start_ms,
      first_token_ms = excluded.first_token_ms,
      end_ms = excluded.end_ms,
      prompt_tokens = excluded.prompt_tokens,
      generated_tokens = excluded.generated_tokens,
      cache_hits = excluded.cache_hits,
      finish_reason = excluded.finish_reason,
      status = excluded.status
  `).run(
    ev.id, ev.lane, ev.keyId, ev.model, ev.node, startMs, firstTokenMs, endMs,
    ev.promptTokens, ev.generatedTokens, ev.cacheHits, ev.finishReason, ev.status,
  );
}

interface StoredProxyRow {
  request_id: string;
  lane: ProxyLane;
  key_id: string | null;
  model: string;
  node: string;
  start_ms: number;
  first_token_ms: number | null;
  end_ms: number;
  prompt_tokens: number;
  generated_tokens: number;
  cache_hits: number;
  finish_reason: string | null;
  status: number;
}

const DAY_MS = 86_400_000;
const parseSqlTime = (s: string) => Date.parse(s.replace(' ', 'T') + 'Z');

function loadHostIntervalsAndIdle(
  db: Database.Database,
  host: string,
  minStartMs: number,
  maxEndMs: number,
  now: number,
): { intervals: Interval[]; idleAt: (ts: number) => number | null } {
  const dayStart = Math.floor(minStartMs / DAY_MS) * DAY_MS;
  const fromMs = dayStart - IDLE_WINDOW_DAYS * DAY_MS;
  const toMs = maxEndMs + MAX_SAMPLE_GAP_MS;

  const snapRows = db.prepare(`
    SELECT hostname, timestamp, COALESCE(power_watts, 0) AS cpu, COALESCE(gpu_power_watts, 0) AS gpu,
           cpu_energy_json, gpu_energy_mj, uptime_s
      FROM mesh_snapshots
     WHERE timestamp >= ? AND timestamp < ?
  `).all(sqlTime(fromMs), sqlTime(toMs)) as Array<{
    hostname: string; timestamp: string; cpu: number; gpu: number;
    cpu_energy_json: string | null; gpu_energy_mj: number | null; uptime_s: number | null;
  }>;

  const hot: HotSample[] = [];
  for (const r of snapRows) {
    if (!sameBox(r.hostname, host)) continue;
    hot.push({
      ts: parseSqlTime(r.timestamp),
      watts: r.cpu + r.gpu,
      gpuWatts: r.gpu,
      cpuEnergy: parseCpuEnergyJson(r.cpu_energy_json),
      gpuEnergyMj: r.gpu_energy_mj,
      uptimeS: r.uptime_s,
    });
  }
  const intervals = hostIntervals(hot);

  const quietRows = db.prepare(`
    SELECT hostname, timestamp, running, waiting
      FROM vllm_cache_samples
     WHERE timestamp >= ? AND timestamp < ? AND running IS NOT NULL AND waiting IS NOT NULL
  `).all(sqlTime(fromMs), sqlTime(toMs)) as Array<{ hostname: string; timestamp: string; running: number; waiting: number }>;
  const quiet: QuietSample[] = [];
  for (const r of quietRows) {
    if (!sameBox(r.hostname, host)) continue;
    quiet.push({ ts: parseSqlTime(r.timestamp), quiet: r.running === 0 && r.waiting === 0 });
  }

  const idleByDay = new Map<number, number | null>();
  const idleAt = (ts: number): number | null => {
    const d = Math.floor(ts / DAY_MS) * DAY_MS;
    if (idleByDay.has(d)) return idleByDay.get(d)!;
    const m = quiet.length ? measuredIdleWindow(intervals, quiet, d, now) : { watts: null };
    const w = m.watts != null ? m.watts : idleWindow(intervals, d, now).watts;
    idleByDay.set(d, w);
    return w;
  };
  return { intervals, idleAt };
}

/**
 * Compute and persist per-request Grade B/C/D energy attribution for stored
 * proxy requests in `[fromMs, toMs)` (or all rows if omitted).
 */
export function refreshProxyRequestEnergy(
  db: Database.Database,
  opts: { fromMs?: number; toMs?: number; idleWatts?: number | null; now?: number } = {},
): ProxyRequestAttribution[] {
  const now = opts.now ?? Date.now();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.fromMs != null) { clauses.push('end_ms >= ?'); params.push(opts.fromMs); }
  if (opts.toMs != null) { clauses.push('start_ms < ?'); params.push(opts.toMs); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const rows = db.prepare(`SELECT * FROM proxy_request_energy ${where} ORDER BY start_ms`).all(...params) as StoredProxyRow[];
  if (!rows.length) return [];

  const byNode = new Map<string, ProxyRequestEvent[]>();
  for (const r of rows) {
    const ev: ProxyRequestEvent = {
      id: r.request_id,
      lane: r.lane,
      keyId: r.key_id,
      model: r.model,
      node: r.node,
      start: new Date(r.start_ms).toISOString(),
      firstTokenAt: r.first_token_ms != null ? new Date(r.first_token_ms).toISOString() : null,
      end: new Date(r.end_ms).toISOString(),
      promptTokens: r.prompt_tokens,
      generatedTokens: r.generated_tokens,
      cacheHits: r.cache_hits,
      finishReason: r.finish_reason,
      status: r.status,
    };
    const list = byNode.get(r.node);
    if (list) list.push(ev);
    else byNode.set(r.node, [ev]);
  }

  const all: ProxyRequestAttribution[] = [];
  for (const [node, reqs] of byNode) {
    const minStart = Math.min(...reqs.map((r) => Date.parse(r.start)));
    const maxEnd = Math.max(...reqs.map((r) => Date.parse(r.end)));
    const { intervals, idleAt } = loadHostIntervalsAndIdle(db, node, minStart, maxEnd, now);
    const idle = opts.idleWatts !== undefined ? opts.idleWatts : idleAt;
    all.push(...attributeProxyRequests(reqs, intervals, idle));
  }

  const upd = db.prepare(`
    UPDATE proxy_request_energy
       SET marginal_wh = ?, allocated_wh = ?, grade = ?
     WHERE request_id = ?
  `);
  db.transaction(() => {
    for (const a of all) upd.run(a.marginalWh, a.allocatedWh, a.grade, a.requestId);
  })();
  return all;
}
