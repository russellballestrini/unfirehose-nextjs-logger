// Reading vLLM's Prometheus metrics — specifically, the prefix cache.
//
// Our token pages reported "cache efficiency" as cacheRead / input, computed
// from Anthropic-style usage fields. For a self-hosted model those fields are
// zero: vLLM does not report per-request cache_read tokens, so a cache that is
// demonstrably working showed as no caching at all. Measured 2026-08-26, the
// 4090 had served 10.9B prefix-cache queries with 630M hits — a real 5.8% hit
// rate against a dashboard reading of nothing.
//
// vLLM exposes it as COUNTERS, not a rate:
//
//   vllm:prefix_cache_queries_total{model_name="..."}  10931263819
//   vllm:prefix_cache_hits_total{model_name="..."}       630469280
//
// Counters are the right shape and we keep them that way. A hit rate is a
// property of a WINDOW — the lifetime ratio tells you nothing about whether
// caching is working now, and a gauge sampled at one instant tells you nothing
// about the period between samples. Store the counters, difference them.

import { CACHE_READ_SPEEDUP, MODEL_HARDWARE_HINT, SELF_HOST_HARDWARE } from './pricing';

/** One model's cache counters at a point in time, as vLLM reported them. */
export interface VllmCacheSample {
  model: string;
  /** Tokens looked up in the prefix cache, cumulative. */
  queries: number;
  /** Tokens served from it, cumulative. */
  hits: number;
  /** KV cache utilization 0..1, a gauge — instantaneous, not cumulative. */
  kvUsage?: number;
  /** vLLM's own report of whether prefix caching is even on. */
  prefixCachingEnabled?: boolean;
  /** KV cache capacity in tokens, from cache_config_info. */
  kvCacheSizeTokens?: number;
  /** Prompt tokens processed, cumulative (vllm:prompt_tokens_total). */
  promptTokens?: number;
  /** Tokens generated, cumulative (vllm:generation_tokens_total). The output side, measured. */
  generationTokens?: number;
  /** Requests finished, cumulative, summed over every finished_reason label. */
  requests?: number;
  /** Alias for `requests` (vllm:request_success_total). */
  requestsTotal?: number;
  /** Requests in flight right now, a gauge. */
  running?: number;
  /** Requests queued right now, a gauge. */
  waiting?: number;
  /** Engine version when reported (vllm:version_info / engine_version label). */
  vllmVersion?: string;
  /** Engine instance identity (instance_id label, process_start_time_seconds, or counter _created). */
  instanceId?: string;
}

const METRIC_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+0-9.eE]+|NaN|\+Inf|-Inf)\s*$/;

/** Parse `key="value",key2="value2"` into an object. */
export function parseLabels(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  // Values may contain commas and escaped quotes, so walk rather than split.
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out[m[1]] = m[2].replace(/\\(.)/g, '$1');
  }
  return out;
}

function toNumber(v: string): number | null {
  if (v === 'NaN') return null;
  if (v === '+Inf' || v === '-Inf') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

interface EngineMeta {
  prefixCachingEnabled?: boolean;
  kvCacheSizeTokens?: number;
  vllmVersion?: string;
  instanceId?: string;
  processStartId?: string;
}

function versionLabel(labels: Record<string, string>): string | undefined {
  return labels.engine_version || labels.vllm_version || labels.version || undefined;
}

function instanceLabel(labels: Record<string, string>): string | undefined {
  return labels.instance_id || labels.engine_instance_id || labels.instance || undefined;
}

function applyMetricLine(
  name: string,
  labels: Record<string, string>,
  value: number | null,
  get: (model: string) => VllmCacheSample,
  createdId: Map<string, string>,
): void {
  const model = labels.model_name;
  if (!model) return;
  const s = get(model);
  const ver = versionLabel(labels);
  if (ver && !s.vllmVersion) s.vllmVersion = ver;
  const inst = instanceLabel(labels);
  if (inst && !s.instanceId) s.instanceId = inst;

  if (value === null) return;
  switch (name) {
    case 'vllm:prefix_cache_queries_total':
      s.queries = value;
      break;
    case 'vllm:prefix_cache_hits_total':
      s.hits = value;
      break;
    case 'vllm:kv_cache_usage_perc':
      s.kvUsage = value;
      break;
    case 'vllm:prompt_tokens_total':
      s.promptTokens = value;
      break;
    case 'vllm:generation_tokens_total':
      s.generationTokens = value;
      break;
    case 'vllm:request_success_total': {
      // One series per finished_reason (stop, length, abort); the sum is requests served.
      const total = (s.requests ?? 0) + value;
      s.requests = total;
      s.requestsTotal = total;
      break;
    }
    case 'vllm:num_requests_running':
      s.running = value;
      break;
    case 'vllm:num_requests_waiting':
      s.waiting = value;
      break;
    case 'vllm:prompt_tokens_created':
    case 'vllm:prefix_cache_queries_created':
      // Never read as a counter value; only a fallback instance marker when no
      // explicit instance_id or process_start_time_seconds was emitted.
      if (!createdId.has(model) && value > 0) {
        createdId.set(model, `created:${labels.engine ?? '0'}:${Math.round(value)}`);
      }
      break;
    default:
      break;
  }
}

/**
 * Extract per-model prefix cache, token, and request counters from a Prometheus
 * exposition body.
 *
 * Tolerates the `_created` companions vLLM emits alongside every counter —
 * those are unix timestamps, not values, and summing them into `queries`
 * would produce numbers in the billions that look plausible and are nonsense.
 */
export function parseVllmCacheMetrics(body: string): VllmCacheSample[] {
  const byModel = new Map<string, VllmCacheSample>();
  const createdId = new Map<string, string>();
  const config: EngineMeta = {};
  const get = (model: string): VllmCacheSample => {
    let s = byModel.get(model);
    if (!s) {
      s = { model, queries: 0, hits: 0 };
      byModel.set(model, s);
    }
    return s;
  };

  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = METRIC_LINE.exec(line);
    if (!m) continue;
    const [, name, labelStr, valueStr] = m;
    const value = toNumber(valueStr);

    if (name === 'process_start_time_seconds') {
      if (value !== null && value > 0) config.processStartId = `start:${Math.round(value)}`;
      continue;
    }
    if (!name.startsWith('vllm:')) continue;

    const labels = parseLabels(labelStr);
    if (name === 'vllm:version_info' || name === 'vllm:build_info') {
      const ver = versionLabel(labels);
      if (ver) config.vllmVersion = ver;
      const inst = instanceLabel(labels);
      if (inst) config.instanceId = inst;
      continue;
    }

    // cache_config_info carries no model_name — it describes the engine, and
    // a vLLM process serves one model. Held aside and applied to every sample
    // once parsing finishes, rather than dropped for lacking a label.
    if (name === 'vllm:cache_config_info') {
      if (labels.enable_prefix_caching) {
        config.prefixCachingEnabled = labels.enable_prefix_caching === 'True';
      }
      const size = Number(labels.kv_cache_size_tokens);
      if (Number.isFinite(size)) config.kvCacheSizeTokens = size;
      const ver = versionLabel(labels);
      if (ver) config.vllmVersion = ver;
      const inst = instanceLabel(labels);
      if (inst) config.instanceId = inst;
      if (labels.model_name) {
        const s2 = get(labels.model_name);
        if (config.prefixCachingEnabled !== undefined) s2.prefixCachingEnabled = config.prefixCachingEnabled;
        if (config.kvCacheSizeTokens !== undefined) s2.kvCacheSizeTokens = config.kvCacheSizeTokens;
      }
      continue;
    }

    applyMetricLine(name, labels, value, get, createdId);
  }

  const out = [...byModel.values()];
  for (const s of out) {
    if (s.prefixCachingEnabled === undefined && config.prefixCachingEnabled !== undefined) {
      s.prefixCachingEnabled = config.prefixCachingEnabled;
    }
    if (s.kvCacheSizeTokens === undefined && config.kvCacheSizeTokens !== undefined) {
      s.kvCacheSizeTokens = config.kvCacheSizeTokens;
    }
    if (!s.vllmVersion && config.vllmVersion) s.vllmVersion = config.vllmVersion;
    if (!s.instanceId) s.instanceId = config.instanceId ?? config.processStartId ?? createdId.get(s.model);
  }
  return out;
}

/** Alias for `parseVllmCacheMetrics` reflecting the full token/request/engine metrics set. */
export const parseVllmMetrics = parseVllmCacheMetrics;

export interface CacheHitRate {
  model: string;
  /** Hits / queries over the interval, 0..1. Null when nothing was queried. */
  hitRate: number | null;
  /** Tokens looked up during the interval. */
  queries: number;
  /** Tokens served from cache during the interval. */
  hits: number;
}

/**
 * Hit rate between two counter samples.
 *
 * Differencing rather than dividing the lifetime totals, because a hit rate is
 * a property of a window: a box that cached well all week and badly today
 * still shows a healthy lifetime ratio, which is the opposite of useful.
 *
 * A counter that went backwards means vLLM restarted and reset it. That is
 * reported as a fresh window (the later value taken as the delta) rather than
 * a negative rate — losing one interval beats emitting a nonsense number.
 */
export function cacheHitRate(
  before: VllmCacheSample | undefined,
  after: VllmCacheSample,
): CacheHitRate {
  const restarted =
    !before || after.queries < before.queries || after.hits < before.hits;
  const queries = restarted ? after.queries : after.queries - before.queries;
  const hits = restarted ? after.hits : after.hits - before.hits;
  return {
    model: after.model,
    queries,
    hits,
    hitRate: queries > 0 ? Math.min(1, hits / queries) : null,
  };
}

/**
 * Fraction of prompt tokens served from cache, from usage accounting.
 *
 * This is what a hit rate means for a cloud provider that bills cache reads
 * separately: of everything we sent as prompt, how much did not have to be
 * processed fresh.
 *
 * The tokens page previously showed `cacheRead / input` and labelled it
 * "cache efficiency Nx". That is not a rate — it has fresh input in the
 * denominator instead of total prompt, so it is unbounded and reads as a
 * multiplier. A run with 90% cache hits reported "9x", which is the same
 * number a reader would get from a 900% hit rate.
 */
export function usageCacheHitRate(input: number, cacheRead: number): number | null {
  const prompt = input + cacheRead;
  return prompt > 0 ? cacheRead / prompt : null;
}

// ── Counter deltas, ceiling rejection, and input/output Wh split (4012 #12, #14) ──

export interface VllmSampleRow {
  /** Sample timestamp in epoch milliseconds. */
  ts: number;
  hostname?: string;
  model: string;
  queries?: number | null;
  hits?: number | null;
  promptTokens?: number | null;
  generationTokens?: number | null;
  requests?: number | null;
  requestsTotal?: number | null;
  vllmVersion?: string | null;
  instanceId?: string | null;
}

export interface VllmCeilingOptions {
  /** Max plausible prefill tokens/s per box (default 10,000). */
  maxPrefillTokPerSec?: number;
  /** Max plausible decode tokens/s per box (default 2,000). */
  maxDecodeTokPerSec?: number;
  /** Max plausible prefix-cache query tokens/s per box (default 20,000). */
  maxQueryTokPerSec?: number;
  /** Max plausible finished requests/s per box (default 500). */
  maxRequestsPerSec?: number;
}

export const DEFAULT_VLLM_CEILINGS: Required<VllmCeilingOptions> = {
  maxPrefillTokPerSec: 10_000,
  maxDecodeTokPerSec: 2_000,
  maxQueryTokPerSec: 20_000,
  maxRequestsPerSec: 500,
};

export type VllmRejectReason =
  | 'instance_change'
  | 'version_change'
  | 'counter_reset'
  | 'prefill_ceiling'
  | 'decode_ceiling'
  | 'query_ceiling'
  | 'requests_ceiling';

export interface VllmDelta {
  fromTs: number;
  toTs: number;
  dtS: number;
  model: string;
  hostname?: string;
  queries: number;
  hits: number;
  promptTokens: number;
  generationTokens: number;
  requests: number;
  reset: boolean;
  rejected: boolean;
  rejectReason?: VllmRejectReason;
}

function rawDiff(prev: number | null | undefined, next: number | null | undefined): number | null {
  if (prev == null || next == null || !Number.isFinite(prev) || !Number.isFinite(next)) return null;
  return next - prev;
}

function zeroDelta(
  prev: VllmSampleRow,
  next: VllmSampleRow,
  dtS: number,
  flags: { reset: boolean; rejected: boolean; rejectReason?: VllmRejectReason },
): VllmDelta {
  return {
    fromTs: prev.ts,
    toTs: next.ts,
    dtS,
    model: next.model,
    ...(next.hostname ? { hostname: next.hostname } : {}),
    queries: 0,
    hits: 0,
    promptTokens: 0,
    generationTokens: 0,
    requests: 0,
    ...flags,
  };
}

function checkCeiling(
  dPrompt: number,
  dGen: number,
  dQueries: number,
  dReq: number,
  dtS: number,
  ceil: Required<VllmCeilingOptions>,
): VllmRejectReason | undefined {
  if (dPrompt > ceil.maxPrefillTokPerSec * dtS) return 'prefill_ceiling';
  if (dGen > ceil.maxDecodeTokPerSec * dtS) return 'decode_ceiling';
  if (dQueries > ceil.maxQueryTokPerSec * dtS) return 'query_ceiling';
  if (dReq > ceil.maxRequestsPerSec * dtS) return 'requests_ceiling';
  return undefined;
}

interface RawCounterDiffs {
  queries: number | null;
  hits: number | null;
  promptTokens: number | null;
  generationTokens: number | null;
  requests: number | null;
}

function detectIdentityReset(prev: VllmSampleRow, next: VllmSampleRow): VllmRejectReason | undefined {
  if (prev.instanceId && next.instanceId && prev.instanceId !== next.instanceId) {
    return 'instance_change';
  }
  if (prev.vllmVersion && next.vllmVersion && prev.vllmVersion !== next.vllmVersion) {
    return 'version_change';
  }
  return undefined;
}

function computeRawCounterDiffs(prev: VllmSampleRow, next: VllmSampleRow): RawCounterDiffs {
  return {
    queries: rawDiff(prev.queries, next.queries),
    hits: rawDiff(prev.hits, next.hits),
    promptTokens: rawDiff(prev.promptTokens, next.promptTokens),
    generationTokens: rawDiff(prev.generationTokens, next.generationTokens),
    requests: rawDiff(prev.requests ?? prev.requestsTotal, next.requests ?? next.requestsTotal),
  };
}

function hasBackwardCounter(diffs: RawCounterDiffs): boolean {
  return Object.values(diffs).some((v) => v !== null && v < 0);
}

function normalizeCounterDiffs(diffs: RawCounterDiffs) {
  const queries = diffs.queries ?? 0;
  return {
    queries,
    hits: Math.min(queries, diffs.hits ?? 0),
    promptTokens: diffs.promptTokens ?? 0,
    generationTokens: diffs.generationTokens ?? 0,
    requests: diffs.requests ?? 0,
  };
}

function diffSinglePair(
  prev: VllmSampleRow,
  next: VllmSampleRow,
  ceil: Required<VllmCeilingOptions>,
): VllmDelta | null {
  const dtS = (next.ts - prev.ts) / 1000;
  if (!(dtS > 0)) return null;

  const identityReset = detectIdentityReset(prev, next);
  if (identityReset) {
    return zeroDelta(prev, next, dtS, { reset: true, rejected: false, rejectReason: identityReset });
  }

  const raw = computeRawCounterDiffs(prev, next);
  if (hasBackwardCounter(raw)) {
    return zeroDelta(prev, next, dtS, { reset: true, rejected: false, rejectReason: 'counter_reset' });
  }

  const counts = normalizeCounterDiffs(raw);
  const ceilingHit = checkCeiling(counts.promptTokens, counts.generationTokens, counts.queries, counts.requests, dtS, ceil);
  if (ceilingHit) {
    return zeroDelta(prev, next, dtS, { reset: false, rejected: true, rejectReason: ceilingHit });
  }

  return {
    fromTs: prev.ts,
    toTs: next.ts,
    dtS,
    model: next.model,
    ...(next.hostname ? { hostname: next.hostname } : {}),
    ...counts,
    reset: false,
    rejected: false,
  };
}

/**
 * Difference a sequence of vLLM counter samples into per-interval deltas.
 *
 * Groups by `(hostname, model)` before differencing so mixed lists never cross-
 * subtract. Resets deltas to zero on instance/version change or backward
 * counter step (preventing bogus LAG wraps), and rejects intervals whose rate
 * exceeds the hardware ceiling (4012 items 12 & 14).
 */
export function computeVllmDeltas(
  samples: readonly VllmSampleRow[],
  opts: VllmCeilingOptions = {},
): VllmDelta[] {
  const ceil: Required<VllmCeilingOptions> = { ...DEFAULT_VLLM_CEILINGS, ...opts };
  const bySeries = new Map<string, VllmSampleRow[]>();
  for (const s of samples) {
    const k = `${s.hostname ?? ''}\0${s.model}`;
    const list = bySeries.get(k);
    if (list) list.push(s);
    else bySeries.set(k, [s]);
  }
  const out: VllmDelta[] = [];
  for (const list of bySeries.values()) {
    list.sort((a, b) => a.ts - b.ts);
    for (let i = 0; i + 1 < list.length; i++) {
      const d = diffSinglePair(list[i], list[i + 1], ceil);
      if (d) out.push(d);
    }
  }
  return out.sort((a, b) => a.fromTs - b.fromTs || a.model.localeCompare(b.model));
}

export interface InputOutputWhSplit {
  inputWh: number;
  outputWh: number;
  inputGpuSeconds: number;
  outputGpuSeconds: number;
}

/**
 * Split active watt-hours into input (prefill + cache lookup) vs output
 * (decode) watt-hours by estimated GPU-seconds on the model's hardware profile
 * (ticket 4012 item 14). `inputWh + outputWh === activeWh` whenever tokens > 0.
 */
export function splitInputOutputWh(
  activeWh: number,
  model: string,
  promptTokens: number,
  generationTokens: number,
  cacheHits = 0,
): InputOutputWhSplit {
  const hwKey = MODEL_HARDWARE_HINT.find((m) => m.pattern.test(model))?.hardware ?? '3090';
  const hw = SELF_HOST_HARDWARE[hwKey] ?? SELF_HOST_HARDWARE['3090'];
  const p = Math.max(0, promptTokens);
  const c = Math.min(p, Math.max(0, cacheHits));
  const uncached = p - c;
  const g = Math.max(0, generationTokens);

  const inputGpuSeconds =
    uncached / hw.prefillTokensPerSecond +
    c / (hw.prefillTokensPerSecond * CACHE_READ_SPEEDUP);
  const outputGpuSeconds = g / hw.tokensPerSecond;
  const totalGpuSeconds = inputGpuSeconds + outputGpuSeconds;

  if (!(totalGpuSeconds > 0) || !(activeWh > 0)) {
    return { inputWh: 0, outputWh: 0, inputGpuSeconds, outputGpuSeconds };
  }
  return {
    inputWh: activeWh * (inputGpuSeconds / totalGpuSeconds),
    outputWh: activeWh * (outputGpuSeconds / totalGpuSeconds),
    inputGpuSeconds,
    outputGpuSeconds,
  };
}

export interface VllmDailySummary {
  day: string;
  promptTokens: number;
  generationTokens: number;
  requests: number;
  queries: number;
  hits: number;
  hitRate: number | null;
  resets: number;
  rejected: number;
}

export interface VllmWindowSummary {
  promptTokens: number;
  generationTokens: number;
  requests: number;
  queries: number;
  hits: number;
  hitRate: number | null;
  intervals: number;
  resets: number;
  rejected: number;
  inputWh: number;
  outputWh: number;
  byDay: VllmDailySummary[];
}

/**
 * Summarize vLLM counter samples over a window into prompt tokens, output
 * tokens, request counts, daily breakdown, and optional input/output Wh split.
 */
export function summarizeVllmWindow(
  samples: readonly VllmSampleRow[],
  opts: VllmCeilingOptions & { activeWh?: number; model?: string } = {},
): VllmWindowSummary {
  const deltas = computeVllmDeltas(samples, opts);
  const days = new Map<string, VllmDailySummary>();
  let promptTokens = 0;
  let generationTokens = 0;
  let requests = 0;
  let queries = 0;
  let hits = 0;
  let resets = 0;
  let rejected = 0;

  for (const d of deltas) {
    promptTokens += d.promptTokens;
    generationTokens += d.generationTokens;
    requests += d.requests;
    queries += d.queries;
    hits += d.hits;
    if (d.reset) resets++;
    if (d.rejected) rejected++;

    const day = new Date(d.fromTs).toISOString().slice(0, 10);
    const cur = days.get(day) ?? {
      day, promptTokens: 0, generationTokens: 0, requests: 0, queries: 0, hits: 0, hitRate: null, resets: 0, rejected: 0,
    };
    cur.promptTokens += d.promptTokens;
    cur.generationTokens += d.generationTokens;
    cur.requests += d.requests;
    cur.queries += d.queries;
    cur.hits += d.hits;
    if (d.reset) cur.resets++;
    if (d.rejected) cur.rejected++;
    days.set(day, cur);
  }

  const byDay = [...days.values()]
    .map((d) => ({ ...d, hitRate: d.queries > 0 ? Math.min(1, d.hits / d.queries) : null }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const model = opts.model ?? samples[0]?.model ?? '';
  const wh = opts.activeWh != null
    ? splitInputOutputWh(opts.activeWh, model, promptTokens, generationTokens, hits)
    : { inputWh: 0, outputWh: 0 };

  return {
    promptTokens,
    generationTokens,
    requests,
    queries,
    hits,
    hitRate: queries > 0 ? Math.min(1, hits / queries) : null,
    intervals: deltas.length,
    resets,
    rejected,
    inputWh: wh.inputWh,
    outputWh: wh.outputWh,
    byDay,
  };
}
