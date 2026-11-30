/**
 * The scrobble payload: lifetime stats, streaks, badges, activity shapes.
 *
 * Lives in core rather than the route because the worker precomputes it.
 * Built from two scans of `messages` — it used to be eight, for 11.6s per
 * cache miss — and even two is seconds against 1.6M rows, so a visitor
 * should never be the one paying for them.
 */

import type Database from 'better-sqlite3';
import { getDb } from './db/schema';
import { getSetting } from './db/ingest';
import { costForUsage } from './pricing';
import { ensurePricingHydrated } from './pricing-sync';
import { storePayload, readPayload, payloadCurrent, messagesWatermark } from './precomputed';
import { TOOL_CALL_SQL } from './block-types';
import { weekKey } from './scrobble-range';
import type { DailyGrain, ModelDaily, HarnessDaily, ToolDaily } from './scrobble-range';

/** Re-exported: the pure half lives beside the range fold, this file needs the database. */
export { weekKey };

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface WeekVelocity {
  week: string;
  /** Sessions that had at least one message in this week. */
  sessions: number;
  messages: number;
  /** The week we are in: its numbers are still growing. */
  partial?: boolean;
}

/** One (session, day) of the scan the payload is built from. */
export interface SessionDay {
  id: number;
  date: string | null;
  messages: number;
  first_ts: string | null;
  last_ts: string | null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Messages per week, and the sessions that were active in each, folded from
 * the (session, day) rows the builder already has.
 *
 * A message belongs to the week it happened; a session counts in every week
 * it was active. This used to be its own scan of `messages` with a strftime
 * per row — 3.75s against 1.6M rows, on top of the scan that already had
 * every session's days. Now it is a fold over ~50k rows.
 */
export function weeklyVelocity(days: SessionDay[], today = new Date().toISOString()): WeekVelocity[] {
  const weeks = new Map<string, { messages: number; sessions: Set<number> }>();
  for (const d of days) {
    if (!d.date || !ISO_DAY.test(d.date)) continue;
    const key = weekKey(d.date);
    const w = weeks.get(key) ?? { messages: 0, sessions: new Set<number>() };
    w.messages += d.messages ?? 0;
    w.sessions.add(d.id);
    weeks.set(key, w);
  }
  const thisWeek = weekKey(today);
  return [...weeks.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, w]) => ({
      week,
      sessions: w.sessions.size,
      messages: w.messages,
      ...(week === thisWeek ? { partial: true } : {}),
    }));
}

export const SCROBBLE_CACHE_KEY = 'scrobble_payload';

const DOW_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface GrainRow {
  model: string | null;
  date: string;
  hour: number;
  messages: number;
  inp: number | null;
  out: number | null;
  cr: number | null;
  cw: number | null;
  first_ts: string | null;
  last_ts: string | null;
}

interface SessionSummary {
  id: number;
  harness: string;
  messages: number;
  first_ts: string | null;
  last_ts: string | null;
}

interface ModelDayBucket {
  model: string;
  date: string;
  inp: number;
  out: number;
  cr: number;
  cw: number;
  messages: number;
}

function earlierTs(cur: string | null, candidate: string | null): string | null {
  if (!candidate) return cur;
  return !cur || candidate < cur ? candidate : cur;
}

function laterTs(cur: string | null, candidate: string | null): string | null {
  if (!candidate) return cur;
  return !cur || candidate > cur ? candidate : cur;
}

function getOrCreateDay(dayGrain: Map<string, DailyGrain>, date: string): DailyGrain {
  let d = dayGrain.get(date);
  if (!d) {
    d = {
      date, messages: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
      costSplit: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, hours: new Array(24).fill(0),
    };
    dayGrain.set(date, d);
  }
  return d;
}

function loadGrainRows(db: Database.Database): GrainRow[] {
  // One scan of `messages`, four grouping columns.
  //
  // This route used to run five separate full scans of a 1.6M-row table —
  // models, lifetime, streaks, heatmap, daily — for 6.8s of an 11.6s
  // response. Every one of them is derivable from the same grouped rows:
  // (model, day, weekday, hour) collapses 1.6M messages to ~30k rows, and
  // the aggregates below are folded from those in memory.
  return db.prepare(`
    -- substr, not strftime: our timestamps are ISO-8601 text, so the day
    -- and hour are already in the string. strftime reparses every one of
    -- 1.6M rows and cost 2.5s of this scan. The weekday still needs date
    -- arithmetic, so it is computed once per DAY in the fold below.
    SELECT model,
           substr(timestamp, 1, 10)               AS date,
           CAST(substr(timestamp, 12, 2) AS INTEGER) AS hour,
           COUNT(*)                     AS messages,
           SUM(input_tokens)            AS inp,
           SUM(output_tokens)           AS out,
           SUM(cache_read_tokens)       AS cr,
           SUM(cache_creation_tokens)   AS cw,
           MIN(timestamp)               AS first_ts,
           MAX(timestamp)               AS last_ts
      FROM messages
     WHERE timestamp IS NOT NULL
     GROUP BY model, date, hour
  `).all() as GrainRow[];
}

function loadSessionData(db: Database.Database): {
  sessionDays: SessionDay[];
  harnessOf: Map<number, string>;
  sessionRows: SessionSummary[];
} {
  // Per session and day, one row. Folded below into one row per session
  // (harness, span, volume) and into the weekly series, so the weeks come
  // from a scan the payload already needed rather than a third one. The
  // harness is a small lookup rather than a join across the whole table.
  const sessionDays = db.prepare(`
    SELECT session_id                  AS id,
           substr(timestamp, 1, 10)    AS date,
           COUNT(*)                    AS messages,
           MIN(timestamp)              AS first_ts,
           MAX(timestamp)              AS last_ts
      FROM messages
     GROUP BY session_id, date
  `).all() as SessionDay[];
  const harnessOf = new Map<number, string>();
  for (const s of db.prepare("SELECT id, COALESCE(harness, 'claude-code') AS harness FROM sessions").all() as any[]) {
    harnessOf.set(s.id, s.harness);
  }
  const perSession = new Map<number, SessionSummary>();
  for (const d of sessionDays) {
    const harness = harnessOf.get(d.id);
    if (harness === undefined) continue; // a message whose session is gone, as the join used to drop
    const s0 = perSession.get(d.id) ?? { id: d.id, harness, messages: 0, first_ts: null, last_ts: null };
    s0.messages += d.messages ?? 0;
    s0.first_ts = earlierTs(s0.first_ts, d.first_ts);
    s0.last_ts = laterTs(s0.last_ts, d.last_ts);
    perSession.set(d.id, s0);
  }
  return { sessionDays, harnessOf, sessionRows: [...perSession.values()] };
}

function accumulateModelGrain(
  g: GrainRow,
  msgs: number,
  tokenTotals: { input: number; output: number; cacheRead: number; cacheWrite: number },
  dayGrain: Map<string, DailyGrain>,
  modelDay: Map<string, ModelDayBucket>,
): void {
  const inp = g.inp ?? 0;
  const out = g.out ?? 0;
  const cr = g.cr ?? 0;
  const cw = g.cw ?? 0;

  tokenTotals.input += inp;
  tokenTotals.output += out;
  tokenTotals.cacheRead += cr;
  tokenTotals.cacheWrite += cw;

  if (g.date) {
    const day = getOrCreateDay(dayGrain, g.date);
    day.inputTokens += inp;
    day.outputTokens += out;
    day.cacheRead += cr;
    day.cacheWrite += cw;
  }

  const key = `${g.model}\u0000${g.date}`;
  const md = modelDay.get(key) ?? { model: g.model!, date: g.date, inp: 0, out: 0, cr: 0, cw: 0, messages: 0 };
  md.inp += inp;
  md.out += out;
  md.cr += cr;
  md.cw += cw;
  md.messages += msgs;
  modelDay.set(key, md);
}

function foldMessageGrain(grain: GrainRow[], dayGrain: Map<string, DailyGrain>) {
  let totalMessages = 0;
  let firstActivity: string | null = null;
  let lastActivity: string | null = null;
  const activeDaySet = new Set<string>();
  const hourMap = new Map<number, number>();
  const dowMap = new Map<number, number>();
  const heatKey = new Map<string, { dow: number; hour: number; count: number }>();
  // Cost books at the price in force on the day the tokens were spent, so
  // the (model, day) pair is the unit — the finer hour grouping folds into
  // it first, otherwise a day's price would be applied 24 times.
  const modelDay = new Map<string, ModelDayBucket>();
  const tokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  // UTC weekday per calendar day, memoised — one Date construction per day
  // instead of per row.
  const dowCache = new Map<string, number>();
  const dowOf = (date: string) => {
    let d = dowCache.get(date);
    if (d === undefined) { d = new Date(`${date}T00:00:00Z`).getUTCDay(); dowCache.set(date, d); }
    return d;
  };

  for (const g of grain) {
    const dow = dowOf(g.date);
    const msgs = g.messages ?? 0;
    totalMessages += msgs;
    firstActivity = earlierTs(firstActivity, g.first_ts);
    lastActivity = laterTs(lastActivity, g.last_ts);

    hourMap.set(g.hour, (hourMap.get(g.hour) ?? 0) + msgs);
    dowMap.set(dow, (dowMap.get(dow) ?? 0) + msgs);
    const hk = `${dow}:${g.hour}`;
    const cell = heatKey.get(hk) ?? { dow, hour: g.hour, count: 0 };
    cell.count += msgs;
    heatKey.set(hk, cell);

    if (g.date) {
      activeDaySet.add(g.date);
      const day = getOrCreateDay(dayGrain, g.date);
      day.messages += msgs;
      if (g.hour >= 0 && g.hour < 24) day.hours[g.hour] += msgs;
    }

    if (g.model && g.model !== '<synthetic>') {
      accumulateModelGrain(g, msgs, tokenTotals, dayGrain, modelDay);
    }
  }

  return {
    totalMessages,
    firstActivity,
    lastActivity,
    activeDaySet,
    hourMap,
    dowMap,
    heatmapRows: [...heatKey.values()],
    tokenTotals,
    modelDay,
  };
}

function aggregateModelCosts(modelDay: Map<string, ModelDayBucket>, dayGrain: Map<string, DailyGrain>) {
  let totalCost = 0;
  const costSplit = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const modelAgg = new Map<string, { model: string; messages: number; inputTokens: number; outputTokens: number }>();
  const dailyAgg: Record<string, { cost: number; count: number }> = {};
  const modelDaily: ModelDaily[] = [];

  for (const m of modelDay.values()) {
    const c = costForUsage({ model: m.model, input: m.inp, output: m.out, cacheRead: m.cr, cacheWrite: m.cw, at: m.date });
    totalCost += c.total;
    costSplit.input += c.input;
    costSplit.output += c.output;
    costSplit.cacheRead += c.cacheRead;
    costSplit.cacheWrite += c.cacheWrite;

    const prev = modelAgg.get(m.model) ?? { model: m.model, messages: 0, inputTokens: 0, outputTokens: 0 };
    prev.messages += m.messages;
    prev.inputTokens += m.inp;
    prev.outputTokens += m.out;
    modelAgg.set(m.model, prev);

    // Every day there is. This was gated to the last ninety; the page now
    // carries the range selector, and it needs the whole series to select
    // from — a day is one row, and there are a few hundred of them.
    if (!dailyAgg[m.date]) dailyAgg[m.date] = { cost: 0, count: 0 };
    dailyAgg[m.date].cost += c.total;
    dailyAgg[m.date].count += m.messages;

    const day = getOrCreateDay(dayGrain, m.date);
    day.costUSD += c.total;
    day.costSplit.input += c.input;
    day.costSplit.output += c.output;
    day.costSplit.cacheRead += c.cacheRead;
    day.costSplit.cacheWrite += c.cacheWrite;

    modelDaily.push({ date: m.date, model: m.model, messages: m.messages, inputTokens: m.inp, outputTokens: m.out });
  }

  const models = [...modelAgg.values()].sort((a, b) => b.messages - a.messages);
  const dailyCost = Object.entries(dailyAgg)
    .map(([date, d]) => ({ date, costUSD: Math.round(d.cost * 100) / 100 }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const dailyMessages = Object.entries(dailyAgg)
    .map(([date, d]) => ({ date, count: d.count }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { totalCost, costSplit, models, modelDaily, dailyCost, dailyMessages };
}

function aggregateHarnessStats(
  sessionDays: SessionDay[],
  sessionRows: SessionSummary[],
  harnessOf: Map<number, string>,
  dayGrain: Map<string, DailyGrain>,
) {
  const harnessAgg = new Map<string, { harness: string; sessions: number; messages: number }>();
  // A session belongs to the day it began, so a range's session count is
  // "sessions started in the range" and the days sum to the lifetime.
  const harnessDay = new Map<string, HarnessDaily>();
  const harnessDayOf = (harness: string, date: string) => {
    const k = `${harness}\u0000${date}`;
    let h = harnessDay.get(k);
    if (!h) { h = { date, harness, sessions: 0, messages: 0 }; harnessDay.set(k, h); }
    return h;
  };

  for (const d of sessionDays) {
    const harness = harnessOf.get(d.id);
    if (harness === undefined || !d.date) continue;
    harnessDayOf(harness, d.date).messages += d.messages ?? 0;
  }

  let durationSum = 0;
  let durationCount = 0;
  for (const s0 of sessionRows) {
    const h = harnessAgg.get(s0.harness) ?? { harness: s0.harness, sessions: 0, messages: 0 };
    h.sessions += 1;
    h.messages += s0.messages ?? 0;
    harnessAgg.set(s0.harness, h);

    if (s0.first_ts) {
      const started = s0.first_ts.slice(0, 10);
      getOrCreateDay(dayGrain, started).sessions += 1;
      harnessDayOf(s0.harness, started).sessions += 1;
    }

    if (s0.messages > 1 && s0.first_ts && s0.last_ts) {
      durationSum += new Date(s0.last_ts).getTime() - new Date(s0.first_ts).getTime();
      durationCount += 1;
    }
  }

  const harnesses = [...harnessAgg.values()].sort((a, b) => b.sessions - a.sessions);
  const avgDurationMs = Math.round(durationCount ? durationSum / durationCount : 0);
  return { harnesses, harnessDay, avgDurationMs };
}

function loadToolsAndProjects(db: Database.Database) {
  const tools = db.prepare(`
    SELECT tool_name, COUNT(*) as count
    FROM content_blocks
    WHERE block_type ${TOOL_CALL_SQL} AND tool_name IS NOT NULL
    GROUP BY tool_name ORDER BY count DESC LIMIT 30
  `).all() as any[];
  // The same tools by the day they were called — cheap (a few hundred
  // rows on 1.7M blocks) because the type index does the narrowing.
  const toolDaily = db.prepare(`
    SELECT cb.tool_name AS name, substr(m.timestamp, 1, 10) AS date, COUNT(*) AS count
    FROM content_blocks cb JOIN messages m ON m.id = cb.message_id
    WHERE cb.block_type ${TOOL_CALL_SQL} AND cb.tool_name IS NOT NULL AND m.timestamp IS NOT NULL
    GROUP BY cb.tool_name, date
  `).all() as ToolDaily[];
  const projectStats = db.prepare(`
    SELECT p.name, p.display_name,
           COALESCE(pv.visibility, 'private') as visibility,
           COUNT(DISTINCT s.id) as sessions,
           COUNT(DISTINCT m.id) as messages,
           COUNT(DISTINCT DATE(m.timestamp)) as active_days,
           SUM(m.input_tokens) as input_tokens,
           SUM(m.output_tokens) as output_tokens,
           MIN(m.timestamp) as first_activity,
           MAX(m.timestamp) as last_activity
    FROM projects p
    LEFT JOIN project_visibility pv ON pv.project_id = p.id
    LEFT JOIN sessions s ON s.project_id = p.id
    LEFT JOIN messages m ON m.session_id = s.id
    WHERE COALESCE(pv.visibility, 'private') IN ('public', 'unlisted')
    GROUP BY p.id
    ORDER BY messages DESC
  `).all() as any[];
  return { tools, toolDaily, projectStats };
}

function buildActivitySummary(
  hourMap: Map<number, number>,
  dowMap: Map<number, number>,
  heatmapRows: { dow: number; hour: number; count: number }[],
) {
  const hourOfDay = [...hourMap.entries()].sort((a, b) => a[0] - b[0]).map(([hour, count]) => ({ hour, count }));
  const dayOfWeek = [...dowMap.entries()].sort((a, b) => a[0] - b[0]).map(([dow, count]) => ({
    day: DOW_NAMES[dow],
    count,
  }));
  const heatmap = heatmapRows.map((d) => ({ dow: d.dow, hour: d.hour, count: d.count }));
  return { hourOfDay, dayOfWeek, heatmap };
}

/** Build the payload. Seconds of work; call it from the worker. */
export function buildScrobblePayload(db: Database.Database = getDb()): any {
  ensurePricingHydrated(db);

  const handle = getSetting('unfirehose_handle') ?? 'anonymous';
  const displayName = getSetting('unfirehose_display_name') ?? handle;

  const grain = loadGrainRows(db);
  const { sessionDays, harnessOf, sessionRows } = loadSessionData(db);
  // One row per calendar day with the hour histogram, so the page can
  // re-fold the heatmap, the hour-of-day bars and every stat for a range
  // without a second payload. The lifetime figures above are these summed.
  const dayGrain = new Map<string, DailyGrain>();

  const grainAgg = foldMessageGrain(grain, dayGrain);
  const costAgg = aggregateModelCosts(grainAgg.modelDay, dayGrain);
  const harnessAgg = aggregateHarnessStats(sessionDays, sessionRows, harnessOf, dayGrain);
  const { tools, toolDaily, projectStats } = loadToolsAndProjects(db);

  const { currentStreak, longestStreak } = calcStreaks([...grainAgg.activeDaySet].sort().reverse());
  // Every week there is; the page carries the range selector.
  const weeklyVelocityRows = weeklyVelocity(sessionDays);

  const badges = computeBadges({
    totalSessions: sessionRows.length,
    totalMessages: grainAgg.totalMessages,
    activeDays: grainAgg.activeDaySet.size,
    currentStreak,
    longestStreak,
    totalCost: costAgg.totalCost,
    projectCount: projectStats.length,
    toolCount: tools.length,
    harnessCount: harnessAgg.harnesses.length,
  });

  return {
    $schema: 'unfirehose-scrobble/1.0',
    generatedAt: new Date().toISOString(),
    handle,
    displayName,
    lifetime: {
      totalSessions: sessionRows.length,
      totalMessages: grainAgg.totalMessages,
      activeDays: grainAgg.activeDaySet.size,
      firstActivity: grainAgg.firstActivity,
      lastActivity: grainAgg.lastActivity,
      totalInputTokens: grainAgg.tokenTotals.input,
      totalOutputTokens: grainAgg.tokenTotals.output,
      totalCacheRead: grainAgg.tokenTotals.cacheRead,
      totalCacheWrite: grainAgg.tokenTotals.cacheWrite,
      totalCostUSD: Math.round(costAgg.totalCost * 100) / 100,
      costSplit: costAgg.costSplit,
    },
    streaks: { current: currentStreak, longest: longestStreak },
    badges,
    activity: buildActivitySummary(grainAgg.hourMap, grainAgg.dowMap, grainAgg.heatmapRows),
    timeSeries: {
      dailyMessages: costAgg.dailyMessages,
      dailyCost: costAgg.dailyCost,
      weeklyVelocity: weeklyVelocityRows,
    },
    // The day grain everything above is folded from, so a reader can
    // re-fold it for any range. See `sliceScrobble` in scrobble-range.ts.
    daily: [...dayGrain.values()]
      .map((d) => ({ ...d, costUSD: Math.round(d.costUSD * 100) / 100 }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    modelDaily: costAgg.modelDaily.sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model)),
    harnessDaily: [...harnessAgg.harnessDay.values()].sort((a, b) => a.date.localeCompare(b.date) || a.harness.localeCompare(b.harness)),
    toolDaily: toolDaily.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name)),
    models: costAgg.models,
    harnesses: harnessAgg.harnesses.map((h) => ({ harness: h.harness, sessions: h.sessions, messages: h.messages })),
    tools: tools.map((t: any) => ({ name: t.tool_name, count: t.count })),
    projects: projectStats.map((p: any) => ({
      name: p.display_name || p.name,
      visibility: p.visibility,
      sessions: p.sessions,
      messages: p.messages,
      activeDays: p.active_days,
      inputTokens: p.input_tokens ?? 0,
      outputTokens: p.output_tokens ?? 0,
      firstActivity: p.first_activity,
      lastActivity: p.last_activity,
    })),
    sessionStats: { avgDurationMs: harnessAgg.avgDurationMs },
  };
}

/**
 * Store the payload so a page load never computes it. The worker calls this;
 * the route reads what it left.
 */
export function refreshScrobblePayload(
  db: Database.Database = getDb(),
  opts: { unlessCurrentMs?: number } = {},
): any | null {
  const watermark = messagesWatermark();
  if (opts.unlessCurrentMs !== undefined && payloadCurrent(SCROBBLE_CACHE_KEY, opts.unlessCurrentMs, watermark)) return null;
  const payload = buildScrobblePayload(db);
  storePayload(SCROBBLE_CACHE_KEY, payload, watermark);
  return payload;
}

/** The stored payload when it is fresh enough, else null. */
export function readScrobblePayload(maxAgeMs = 10 * 60_000) {
  return readPayload<any>(SCROBBLE_CACHE_KEY, maxAgeMs);
}

function calcStreaks(sortedDatesDesc: string[]): { currentStreak: number; longestStreak: number } {
  if (sortedDatesDesc.length === 0) return { currentStreak: 0, longestStreak: 0 };

  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];

  let currentStreak = 0;
  if (sortedDatesDesc[0] === today || sortedDatesDesc[0] === yesterday) {
    currentStreak = 1;
    for (let i = 1; i < sortedDatesDesc.length; i++) {
      const prev = new Date(sortedDatesDesc[i - 1]);
      const curr = new Date(sortedDatesDesc[i]);
      const diff = (prev.getTime() - curr.getTime()) / 86400000;
      if (diff === 1) currentStreak++;
      else break;
    }
  }

  const asc = [...sortedDatesDesc].reverse();
  let longestStreak = 1;
  let run = 1;
  for (let i = 1; i < asc.length; i++) {
    const prev = new Date(asc[i - 1]);
    const curr = new Date(asc[i]);
    const diff = (curr.getTime() - prev.getTime()) / 86400000;
    if (diff === 1) {
      run++;
      if (run > longestStreak) longestStreak = run;
    } else {
      run = 1;
    }
  }

  return { currentStreak, longestStreak };
}

interface BadgeInput {
  totalSessions: number;
  totalMessages: number;
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  totalCost: number;
  projectCount: number;
  toolCount: number;
  harnessCount: number;
}

interface Badge {
  id: string;
  name: string;
  description: string;
  earned: boolean;
  tier?: 'bronze' | 'silver' | 'gold' | 'diamond';
  progress?: number;
}

function computeBadges(input: BadgeInput): Badge[] {
  const badges: Badge[] = [];

  const tiered = (metric: number, tiers: { n: number; tier: Badge['tier']; name: string; desc: string }[]) => {
    for (const t of tiers) {
      badges.push({
        id: `${t.name.toLowerCase().replace(/\s+/g, '-')}-${t.n}`,
        name: t.name,
        description: t.desc,
        earned: metric >= t.n,
        tier: t.tier,
        progress: Math.min(1, metric / t.n),
      });
    }
  };

  tiered(input.totalSessions, [
    { n: 10, tier: 'bronze', name: 'First Steps', desc: '10 sessions' },
    { n: 100, tier: 'silver', name: 'Regular', desc: '100 sessions' },
    { n: 500, tier: 'gold', name: 'Power User', desc: '500 sessions' },
    { n: 1000, tier: 'diamond', name: 'Machine Whisperer', desc: '1000 sessions' },
  ]);

  tiered(input.totalMessages, [
    { n: 1000, tier: 'bronze', name: 'Chatty', desc: '1K messages' },
    { n: 10000, tier: 'silver', name: 'Prolific', desc: '10K messages' },
    { n: 100000, tier: 'gold', name: 'Torrent', desc: '100K messages' },
    { n: 500000, tier: 'diamond', name: 'Firehose', desc: '500K messages' },
  ]);

  tiered(input.longestStreak, [
    { n: 3, tier: 'bronze', name: 'Consistent', desc: '3-day streak' },
    { n: 7, tier: 'silver', name: 'Weekly Warrior', desc: '7-day streak' },
    { n: 30, tier: 'gold', name: 'Monthly Machine', desc: '30-day streak' },
    { n: 100, tier: 'diamond', name: 'Unstoppable', desc: '100-day streak' },
  ]);

  tiered(input.totalCost, [
    { n: 10, tier: 'bronze', name: 'Penny Pincher', desc: '$10 spent' },
    { n: 100, tier: 'silver', name: 'Investor', desc: '$100 spent' },
    { n: 1000, tier: 'gold', name: 'Whale', desc: '$1K spent' },
    { n: 10000, tier: 'diamond', name: 'Deep Pocket', desc: '$10K spent' },
  ]);

  tiered(input.activeDays, [
    { n: 7, tier: 'bronze', name: 'Week One', desc: '7 active days' },
    { n: 30, tier: 'silver', name: 'Monthly', desc: '30 active days' },
    { n: 100, tier: 'gold', name: 'Centurion', desc: '100 active days' },
    { n: 365, tier: 'diamond', name: 'Year Round', desc: '365 active days' },
  ]);

  if (input.projectCount >= 5)
    badges.push({ id: 'polyglot', name: 'Polyglot', description: '5+ public projects', earned: true, tier: 'silver' });
  if (input.projectCount >= 20)
    badges.push({ id: 'architect', name: 'Architect', description: '20+ public projects', earned: true, tier: 'gold' });
  if (input.harnessCount >= 2)
    badges.push({ id: 'multi-harness', name: 'Multi-Harness', description: '2+ harness types', earned: true, tier: 'silver' });
  if (input.harnessCount >= 4)
    badges.push({ id: 'harness-collector', name: 'Harness Collector', description: '4+ harness types', earned: true, tier: 'gold' });
  if (input.toolCount >= 10)
    badges.push({ id: 'toolsmith', name: 'Toolsmith', description: '10+ distinct tools used', earned: true, tier: 'silver' });
  if (input.toolCount >= 25)
    badges.push({ id: 'swiss-army', name: 'Swiss Army', description: '25+ distinct tools used', earned: true, tier: 'gold' });

  return badges;
}
