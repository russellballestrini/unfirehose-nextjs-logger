import { describe, it, expect } from 'vitest';
import {
  parseVllmCacheMetrics,
  parseVllmMetrics,
  parseLabels,
  cacheHitRate,
  usageCacheHitRate,
  computeVllmDeltas,
  splitInputOutputWh,
  summarizeVllmWindow,
} from './vllm-metrics.js';

// Verbatim from 4090-ai.foxhop.net:18888/metrics on 2026-08-26, trimmed to the
// cache lines. The `_created` companions are included on purpose: they are unix
// timestamps sitting next to the counters, and reading one as a value gives a
// number in the billions that looks entirely plausible.
const REAL = `
# HELP vllm:prefix_cache_queries_total Prefix cache queries, in terms of number of queried tokens.
# TYPE vllm:prefix_cache_queries_total counter
vllm:prefix_cache_queries_total{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.0931263819e+10
# HELP vllm:prefix_cache_queries_created Prefix cache queries, in terms of number of queried tokens.
# TYPE vllm:prefix_cache_queries_created gauge
vllm:prefix_cache_queries_created{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.7869106011177013e+09
vllm:prefix_cache_hits_total{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 6.3046928e+08
vllm:prefix_cache_hits_created{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.7869106011177013e+09
vllm:kv_cache_usage_perc{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 0.0
vllm:cache_config_info{block_size="1568",cache_dtype="fp8",enable_prefix_caching="True",engine="0",kv_cache_size_tokens="66901",num_gpu_blocks="49"} 1.0
vllm:prompt_tokens_total{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 3.0132e+09
vllm:prompt_tokens_created{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.7869106011177013e+09
vllm:generation_tokens_total{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 5.09e+07
vllm:generation_tokens_created{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.7869106011177013e+09
vllm:request_success_total{engine="0",finished_reason="stop",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 120000.0
vllm:request_success_total{engine="0",finished_reason="length",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 3000.0
vllm:request_success_created{engine="0",finished_reason="stop",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.7869106011177013e+09
vllm:num_requests_running{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 3.0
vllm:num_requests_waiting{engine="0",model_name="Lorbus/Qwen3.6-27B-int4-AutoRound"} 1.0
`;

describe('parsing real vLLM output', () => {
  const samples = parseVllmCacheMetrics(REAL);

  it('finds the model', () => {
    expect(samples).toHaveLength(1);
    expect(samples[0].model).toBe('Lorbus/Qwen3.6-27B-int4-AutoRound');
  });

  it('reads counters in scientific notation', () => {
    expect(samples[0].queries).toBe(10_931_263_819);
    expect(samples[0].hits).toBe(630_469_280);
  });

  it('ignores the _created timestamps sitting beside the counters', () => {
    // 1.7869106011177013e+09 is a unix time. Read as a counter it is a
    // believable 1.8B and would silently corrupt every rate computed from it.
    expect(samples[0].queries).not.toBe(1_786_910_601);
    expect(samples[0].hits).not.toBe(1_786_910_601);
  });

  it('applies engine-level cache config to the model', () => {
    // cache_config_info carries no model_name — one vLLM process, one model.
    expect(samples[0].prefixCachingEnabled).toBe(true);
    expect(samples[0].kvCacheSizeTokens).toBe(66_901);
  });

  it('keeps kv usage as the gauge it is', () => {
    expect(samples[0].kvUsage).toBe(0);
  });

  it('gives the lifetime rate our node actually had', () => {
    const s = samples[0];
    expect((s.hits / s.queries) * 100).toBeCloseTo(5.77, 1);
  });
});

describe('token and request counters, the output side', () => {
  const [s] = parseVllmCacheMetrics(REAL);
  it('reads prompt and generation totals as counters', () => {
    expect(s.promptTokens).toBe(3.0132e9);
    expect(s.generationTokens).toBe(5.09e7);
  });
  it('sums requests over every finished reason, and ignores the _created timestamps', () => {
    expect(s.requests).toBe(123000);
  });
  it('keeps running and waiting as the gauges they are', () => {
    expect(s.running).toBe(3);
    expect(s.waiting).toBe(1);
  });
  it('leaves them undefined on an engine that does not report them', () => {
    const [old] = parseVllmCacheMetrics('vllm:prefix_cache_queries_total{model_name="m"} 10\nvllm:prefix_cache_hits_total{model_name="m"} 1');
    expect(old.promptTokens).toBeUndefined();
    expect(old.requests).toBeUndefined();
  });
});

describe('parseLabels', () => {
  it('handles commas inside values', () => {
    expect(parseLabels('a="x,y",b="z"')).toEqual({ a: 'x,y', b: 'z' });
  });
  it('handles escaped quotes', () => {
    expect(parseLabels('a="he said \\"hi\\""')).toEqual({ a: 'he said "hi"' });
  });
  it('tolerates no labels', () => {
    expect(parseLabels(undefined)).toEqual({});
  });
});

describe('cacheHitRate — a rate belongs to a window', () => {
  const base = { model: 'm', queries: 1_000_000, hits: 500_000 };

  it('differences counters rather than dividing lifetimes', () => {
    const after = { model: 'm', queries: 1_100_000, hits: 510_000 };
    const r = cacheHitRate(base, after);
    expect(r.queries).toBe(100_000);
    expect(r.hits).toBe(10_000);
    expect(r.hitRate).toBeCloseTo(0.1);          // recent window is 10%…
    expect(after.hits / after.queries).toBeCloseTo(0.46);  // …lifetime says 46%
  });

  it('treats a counter reset as a fresh window, never a negative rate', () => {
    const after = { model: 'm', queries: 2_000, hits: 800 };
    const r = cacheHitRate(base, after);
    expect(r.hitRate).toBeCloseTo(0.4);
    expect(r.queries).toBe(2_000);
  });

  it('reports null rather than 0 when nothing was queried', () => {
    const r = cacheHitRate(base, { ...base });
    expect(r.queries).toBe(0);
    expect(r.hitRate).toBeNull();
  });

  it('treats a first sample as the whole window', () => {
    const r = cacheHitRate(undefined, base);
    expect(r.hitRate).toBeCloseTo(0.5);
  });

  it('clamps a rate above 1 rather than reporting 130% hits', () => {
    const r = cacheHitRate({ model: 'm', queries: 0, hits: 0 }, { model: 'm', queries: 10, hits: 13 });
    expect(r.hitRate).toBe(1);
  });
});

describe('usageCacheHitRate — the fix for the tokens page', () => {
  it('is a fraction of prompt, not a multiple of fresh input', () => {
    // The old page computed cacheRead / input and printed it as "Nx".
    const input = 151_310;
    const cacheRead = 12_136_423_346;
    const old = cacheRead / input;                       // 80,209x
    const correct = usageCacheHitRate(input, cacheRead)!;
    expect(old).toBeGreaterThan(1000);
    expect(correct).toBeLessThanOrEqual(1);
    expect(correct * 100).toBeCloseTo(100, 0);
  });

  it('never exceeds 1', () => {
    expect(usageCacheHitRate(1, 1_000_000)!).toBeLessThanOrEqual(1);
  });

  it('is 0 when nothing was cached, not undefined', () => {
    expect(usageCacheHitRate(1_091_954_235, 0)).toBe(0);
  });

  it('is null when there was no prompt at all', () => {
    expect(usageCacheHitRate(0, 0)).toBeNull();
  });

  it('reads 50% when half the prompt came from cache', () => {
    expect(usageCacheHitRate(500, 500)).toBeCloseTo(0.5);
  });
});

describe('version, instance identity, deltas, ceiling rejection, and Wh split (4012 #12 & #14)', () => {
  it('parses vllm:version_info, engine_version/instance_id labels, and process_start_time_seconds', () => {
    const body = [
      'process_start_time_seconds 1761500000.4',
      'vllm:version_info{version="0.8.5"} 1.0',
      'vllm:prompt_tokens_total{model_name="qwen"} 5000',
      'vllm:generation_tokens_total{model_name="qwen"} 400',
      'vllm:request_success_total{finished_reason="stop",model_name="qwen"} 10',
    ].join('\n');
    const [s] = parseVllmMetrics(body);
    expect(s.vllmVersion).toBe('0.8.5');
    expect(s.instanceId).toBe('start:1761500000');
    expect(s.requests).toBe(10);
    expect(s.requestsTotal).toBe(10);

    // Explicit instance_id label overrides process_start_time_seconds.
    const explicit = [
      'process_start_time_seconds 1761500000',
      'vllm:prompt_tokens_total{model_name="qwen",instance_id="vllm-4090-a",engine_version="0.9.0"} 100',
    ].join('\n');
    const [s2] = parseVllmMetrics(explicit);
    expect(s2.instanceId).toBe('vllm-4090-a');
    expect(s2.vllmVersion).toBe('0.9.0');

    // Fallback to _created timestamp when no instance_id or process_start_time_seconds exists.
    const [real] = parseVllmMetrics(REAL);
    expect(real.instanceId).toBe('created:0:1786910601');
  });

  it('computes deltas, resets cleanly on instance/version change or backward step, and rejects above-ceiling spikes', () => {
    const T = Date.parse('2026-10-20T00:00:00Z');
    const rows = [
      { ts: T, model: 'qwen', queries: 1000, hits: 400, promptTokens: 1000, generationTokens: 100, requests: 5, vllmVersion: '0.8.5', instanceId: 'a' },
      // Normal 60s step: +60k prompt (1000 tok/s), +1200 gen (20 tok/s), +30 req
      { ts: T + 60_000, model: 'qwen', queries: 61_000, hits: 30_400, promptTokens: 61_000, generationTokens: 1300, requests: 35, vllmVersion: '0.8.5', instanceId: 'a' },
      // Instance swap under same model name: huge jump from another instance, must reset (zero delta)
      { ts: T + 120_000, model: 'qwen', queries: 5_000_000_000, hits: 1_000_000_000, promptTokens: 5_000_000_000, generationTokens: 50_000_000, requests: 100_000, vllmVersion: '0.8.5', instanceId: 'b' },
      // Backward step (engine restarted without changing instanceId): must reset, never negative
      { ts: T + 180_000, model: 'qwen', queries: 500, hits: 100, promptTokens: 500, generationTokens: 50, requests: 2, vllmVersion: '0.8.5', instanceId: 'b' },
      // Version upgrade: reset
      { ts: T + 240_000, model: 'qwen', queries: 5000, hits: 1000, promptTokens: 5000, generationTokens: 200, requests: 10, vllmVersion: '0.9.0', instanceId: 'b' },
      // Impossible prefill spike: +10M prompt tokens in 60s = 166k tok/s > 10k ceiling -> rejected
      { ts: T + 300_000, model: 'qwen', queries: 10_005_000, hits: 1000, promptTokens: 10_005_000, generationTokens: 300, requests: 12, vllmVersion: '0.9.0', instanceId: 'b' },
      // Impossible decode spike: +300k gen tokens in 60s = 5000 tok/s > 2000 ceiling -> rejected
      { ts: T + 360_000, model: 'qwen', queries: 10_010_000, hits: 2000, promptTokens: 10_010_000, generationTokens: 300_300, requests: 15, vllmVersion: '0.9.0', instanceId: 'b' },
    ];
    const deltas = computeVllmDeltas(rows);
    expect(deltas).toHaveLength(6);
    expect(deltas[0]).toMatchObject({ promptTokens: 60_000, generationTokens: 1200, requests: 30, queries: 60_000, hits: 30_000, reset: false, rejected: false });
    expect(deltas[1]).toMatchObject({ promptTokens: 0, generationTokens: 0, requests: 0, reset: true, rejected: false, rejectReason: 'instance_change' });
    expect(deltas[2]).toMatchObject({ promptTokens: 0, generationTokens: 0, requests: 0, reset: true, rejected: false, rejectReason: 'counter_reset' });
    expect(deltas[3]).toMatchObject({ promptTokens: 0, generationTokens: 0, requests: 0, reset: true, rejected: false, rejectReason: 'version_change' });
    expect(deltas[4]).toMatchObject({ promptTokens: 0, generationTokens: 0, requests: 0, reset: false, rejected: true, rejectReason: 'prefill_ceiling' });
    expect(deltas[5]).toMatchObject({ promptTokens: 0, generationTokens: 0, requests: 0, reset: false, rejected: true, rejectReason: 'decode_ceiling' });
  });

  it('splits active Wh into input and output Wh by estimated GPU-seconds and summarizes by day', () => {
    // On RTX 4090 (Qwen): prefill 3000 tok/s, decode 70 tok/s.
    // 3000 uncached prompt tokens = 1.0s input; 70 output tokens = 1.0s output -> exact 50/50 split.
    const split = splitInputOutputWh(100, 'Lorbus/Qwen3.6-27B-int4-AutoRound', 3000, 70, 0);
    expect(split.inputGpuSeconds).toBeCloseTo(1, 6);
    expect(split.outputGpuSeconds).toBeCloseTo(1, 6);
    expect(split.inputWh).toBeCloseTo(50, 6);
    expect(split.outputWh).toBeCloseTo(50, 6);
    expect(split.inputWh + split.outputWh).toBeCloseTo(100, 9);

    // Multi-day summary aggregates valid deltas and splits Wh.
    const d1 = Date.parse('2026-10-20T12:00:00Z');
    const d2 = Date.parse('2026-10-21T12:00:00Z');
    const summary = summarizeVllmWindow([
      { ts: d1, hostname: '4090', model: 'qwen', queries: 0, hits: 0, promptTokens: 0, generationTokens: 0, requests: 0 },
      { ts: d1 + 60_000, hostname: '4090', model: 'qwen', queries: 3000, hits: 0, promptTokens: 3000, generationTokens: 70, requests: 4 },
      { ts: d2, hostname: '4090', model: 'qwen', queries: 3000, hits: 0, promptTokens: 3000, generationTokens: 70, requests: 4 },
      { ts: d2 + 60_000, hostname: '4090', model: 'qwen', queries: 6000, hits: 0, promptTokens: 6000, generationTokens: 140, requests: 9 },
    ], { activeWh: 80 });
    expect(summary.promptTokens).toBe(6000);
    expect(summary.generationTokens).toBe(140);
    expect(summary.requests).toBe(9);
    expect(summary.inputWh).toBeCloseTo(40, 6);
    expect(summary.outputWh).toBeCloseTo(40, 6);
    expect(summary.byDay.map((d) => [d.day, d.promptTokens, d.generationTokens, d.requests])).toEqual([
      ['2026-10-20', 3000, 70, 4],
      ['2026-10-21', 3000, 70, 5],
    ]);
  });

  it('covers diffSinglePair edge cases: zero dt, requestsTotal, null counters, hit clamping, query/request ceilings, and counter resets', () => {
    const T = Date.parse('2026-10-22T00:00:00Z');
    const deltas = computeVllmDeltas([
      // Duplicate timestamp (dtS === 0) is skipped.
      { ts: T, hostname: 'box1', model: 'm', queries: 100, hits: 50, promptTokens: 100, generationTokens: 10, requestsTotal: 2 },
      { ts: T, hostname: 'box1', model: 'm', queries: 100, hits: 50, promptTokens: 100, generationTokens: 10, requestsTotal: 2 },
      // Uses requestsTotal fallback, clamps hits > queries, handles null/undefined counters cleanly.
      { ts: T + 10_000, hostname: 'box1', model: 'm', queries: 110, hits: 90, promptTokens: null, generationTokens: undefined, requestsTotal: 7 },
      // Backward step on hits only.
      { ts: T + 20_000, hostname: 'box1', model: 'm', queries: 120, hits: 10, promptTokens: 50, generationTokens: 5, requests: 8 },
      // Query ceiling breach: +500k queries in 10s = 50k tok/s > 20k default ceiling.
      { ts: T + 30_000, hostname: 'box1', model: 'm', queries: 500_120, hits: 10, promptTokens: 100, generationTokens: 10, requests: 9 },
      // Requests ceiling breach: +10k requests in 10s = 1000 req/s > 500 default ceiling.
      { ts: T + 40_000, hostname: 'box1', model: 'm', queries: 500_200, hits: 20, promptTokens: 200, generationTokens: 20, requests: 10_009 },
    ]);
    expect(deltas).toHaveLength(4);
    expect(deltas[0]).toMatchObject({
      hostname: 'box1',
      queries: 10,
      hits: 10, // clamped from 40 to queries (10)
      promptTokens: 0,
      generationTokens: 0,
      requests: 5,
      reset: false,
      rejected: false,
    });
    expect(deltas[1]).toMatchObject({ hostname: 'box1', reset: true, rejected: false, rejectReason: 'counter_reset' });
    expect(deltas[2]).toMatchObject({ hostname: 'box1', reset: false, rejected: true, rejectReason: 'query_ceiling' });
    expect(deltas[3]).toMatchObject({ hostname: 'box1', reset: false, rejected: true, rejectReason: 'requests_ceiling' });

    // Separate series with all optional counters null/undefined normalizes to zero.
    const emptySeries = computeVllmDeltas([
      { ts: T, model: 'empty' },
      { ts: T + 10_000, model: 'empty' },
    ]);
    expect(emptySeries).toEqual([
      {
        fromTs: T,
        toTs: T + 10_000,
        dtS: 10,
        model: 'empty',
        queries: 0,
        hits: 0,
        promptTokens: 0,
        generationTokens: 0,
        requests: 0,
        reset: false,
        rejected: false,
      },
    ]);
  });
});
