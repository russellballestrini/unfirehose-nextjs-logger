import { NextRequest, NextResponse } from 'next/server';
import { hostname as osHostname } from 'os';
import { getDb } from '@unturf/unfirehose/db/schema';
import { costForUsage } from '@unturf/unfirehose/pricing';
import { ensurePricingHydrated } from '@unturf/unfirehose/pricing-sync';
import { clampInt } from '@/lib/security';
import {
  parseFleetIdentity,
  parseFleetRange,
  sinceForRange,
  type FleetHostSummary,
  type FleetResponse,
  type FleetSeatIdentity,
  type FleetSeatSummary,
  type FleetSessionRow,
} from '@/lib/fleet';

export const dynamic = 'force-dynamic';

const MAX_SESSIONS_SCAN = 10_000;

interface SessionQueryRow {
  session_id: number;
  session_uuid: string;
  display_name: string | null;
  harness: string | null;
  project_name: string;
  project_display_name: string;
  project_path: string | null;
  last_cwd_seen: string | null;
  chain_file_path: string | null;
  message_count: number;
  last_active: string | null;
}

interface UsageQueryRow {
  session_id: number;
  model: string;
  provider: string | null;
  endpoint: string | null;
  day: string | null;
  msg_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  observed_cost: number;
  observed_count: number;
}

interface SessionCostTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUSD: number;
  measuredCostUSD: number;
  energyCostUSD: number;
  models: Set<string>;
}

type SeatAccumulator = FleetSeatSummary & {
  harnessSet: Set<string>;
  modelSet: Set<string>;
  missionSet: Set<string>;
};

type HostAccumulator = FleetHostSummary & {
  seatKeys: Set<string>;
};

function emptyCostTotals(): SessionCostTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUSD: 0,
    measuredCostUSD: 0,
    energyCostUSD: 0,
    models: new Set<string>(),
  };
}

function cleanFilter(raw: string | null, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function newerIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function aggregateSessionUsage(usageRows: UsageQueryRow[]): Map<number, SessionCostTotals> {
  const bySession = new Map<number, SessionCostTotals>();

  for (const r of usageRows) {
    let slot = bySession.get(r.session_id);
    if (!slot) {
      slot = emptyCostTotals();
      bySession.set(r.session_id, slot);
    }

    const fullyObserved = r.observed_count > 0 && r.observed_count === r.msg_count;
    const breakdown = costForUsage({
      model: r.model,
      input: r.input_tokens,
      output: r.output_tokens,
      cacheRead: r.cache_read_tokens,
      cacheWrite: r.cache_write_tokens,
      provider: r.provider,
      endpoint: r.endpoint,
      at: r.day,
      observedUSD: fullyObserved ? r.observed_cost : null,
    });

    slot.inputTokens += r.input_tokens;
    slot.outputTokens += r.output_tokens;
    slot.cacheReadTokens += r.cache_read_tokens;
    slot.cacheWriteTokens += r.cache_write_tokens;
    slot.costUSD += breakdown.total;
    slot.measuredCostUSD += r.observed_count > 0 ? r.observed_cost : 0;
    slot.energyCostUSD += breakdown.energy;
    slot.models.add(r.model);
  }

  return bySession;
}

function accumulateSeat(
  seatMap: Map<string, SeatAccumulator>,
  id: FleetSeatIdentity,
  s: SessionQueryRow,
  u: SessionCostTotals,
  sessionTotalTokens: number,
  harness: string,
): void {
  const key = `${id.host}\0${id.seat}`;
  let entry = seatMap.get(key);
  if (!entry) {
    entry = {
      host: id.host,
      seat: id.seat,
      origin: id.origin,
      sessions: 0,
      messages: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUSD: 0,
      measuredCostUSD: 0,
      energyCostUSD: 0,
      harnesses: [],
      models: [],
      missions: [],
      lastActive: null,
      harnessSet: new Set<string>(),
      modelSet: new Set<string>(),
      missionSet: new Set<string>(),
    };
    seatMap.set(key, entry);
  }
  entry.sessions += 1;
  entry.messages += s.message_count;
  entry.inputTokens += u.inputTokens;
  entry.outputTokens += u.outputTokens;
  entry.cacheReadTokens += u.cacheReadTokens;
  entry.cacheWriteTokens += u.cacheWriteTokens;
  entry.totalTokens += sessionTotalTokens;
  entry.costUSD += u.costUSD;
  entry.measuredCostUSD += u.measuredCostUSD;
  entry.energyCostUSD += u.energyCostUSD;
  entry.harnessSet.add(harness);
  for (const m of u.models) entry.modelSet.add(m);
  if (id.mission) entry.missionSet.add(id.mission);
  entry.lastActive = newerIso(entry.lastActive, s.last_active);
}

function accumulateHost(
  hostMap: Map<string, HostAccumulator>,
  id: FleetSeatIdentity,
  s: SessionQueryRow,
  u: SessionCostTotals,
  sessionTotalTokens: number,
): void {
  let entry = hostMap.get(id.host);
  if (!entry) {
    entry = {
      host: id.host,
      seatCount: 0,
      replicated: id.origin === 'replicated',
      sessions: 0,
      messages: 0,
      totalTokens: 0,
      costUSD: 0,
      measuredCostUSD: 0,
      energyCostUSD: 0,
      lastActive: null,
      seatKeys: new Set<string>(),
    };
    hostMap.set(id.host, entry);
  }
  entry.seatKeys.add(id.seat);
  entry.seatCount = entry.seatKeys.size;
  entry.replicated = entry.replicated || id.origin === 'replicated';
  entry.sessions += 1;
  entry.messages += s.message_count;
  entry.totalTokens += sessionTotalTokens;
  entry.costUSD += u.costUSD;
  entry.measuredCostUSD += u.measuredCostUSD;
  entry.energyCostUSD += u.energyCostUSD;
  entry.lastActive = newerIso(entry.lastActive, s.last_active);
}

function toSessionRow(
  s: SessionQueryRow,
  id: FleetSeatIdentity,
  u: SessionCostTotals,
  sessionTotalTokens: number,
  harness: string,
): FleetSessionRow {
  return {
    sessionUuid: s.session_uuid,
    displayName: s.display_name || s.session_uuid,
    projectName: s.project_name,
    projectDisplayName: s.project_display_name,
    host: id.host,
    seat: id.seat,
    origin: id.origin,
    mission: id.mission,
    run: id.run,
    harness,
    models: [...u.models].sort(),
    messages: s.message_count,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    totalTokens: sessionTotalTokens,
    costUSD: u.costUSD,
    measuredCostUSD: u.measuredCostUSD,
    energyCostUSD: u.energyCostUSD,
    lastActive: s.last_active,
  };
}

function sortByRecentAndCost<T extends { lastActive: string | null; costUSD: number }>(items: T[]): T[] {
  return items.sort(
    (a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? '') || b.costUSD - a.costUSD,
  );
}

/**
 * GET /api/fleet — fleet activity across hosts and seats (local workers,
 * mesh-replicated seats, and local host sessions).
 */
export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const range = parseFleetRange(sp.get('range'));
    const hostFilter = cleanFilter(sp.get('host'), 253);
    const seatFilter = cleanFilter(sp.get('seat'), 128);
    const limit = clampInt(sp.get('limit'), 50, 1, 200);
    const since = sinceForRange(range);
    const localHost = osHostname() || 'localhost';

    const db = getDb();
    ensurePricingHydrated(db);

    const sessionRows = db.prepare(`
      SELECT
        s.id AS session_id,
        s.session_uuid,
        COALESCE(s.display_name, s.first_prompt, s.session_uuid) AS display_name,
        COALESCE(s.harness, 'claude-code') AS harness,
        p.name AS project_name,
        COALESCE(p.display_name, p.name) AS project_display_name,
        p.path AS project_path,
        p.last_cwd_seen,
        sc.file_path AS chain_file_path,
        COUNT(m.id) AS message_count,
        MAX(m.timestamp) AS last_active
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      JOIN projects p ON p.id = s.project_id
      LEFT JOIN session_chain sc ON sc.session_uuid = s.session_uuid
      WHERE (? IS NULL OR m.timestamp >= ?)
      GROUP BY s.id
      ORDER BY last_active DESC
      LIMIT ?
    `).all(since, since, MAX_SESSIONS_SCAN + 1) as SessionQueryRow[];

    const truncated = sessionRows.length > MAX_SESSIONS_SCAN;
    const boundedSessions = truncated ? sessionRows.slice(0, MAX_SESSIONS_SCAN) : sessionRows;

    const usageRows = db.prepare(`
      SELECT
        m.session_id,
        m.model,
        m.provider,
        m.endpoint,
        substr(m.timestamp, 1, 10) AS day,
        COUNT(*) AS msg_count,
        SUM(COALESCE(m.input_tokens, 0)) AS input_tokens,
        SUM(COALESCE(m.output_tokens, 0)) AS output_tokens,
        SUM(COALESCE(m.cache_read_tokens, 0)) AS cache_read_tokens,
        SUM(COALESCE(m.cache_creation_tokens, 0)) AS cache_write_tokens,
        SUM(CASE WHEN m.observed_cost_usd IS NOT NULL THEN m.observed_cost_usd ELSE 0 END) AS observed_cost,
        SUM(CASE WHEN m.observed_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS observed_count
      FROM messages m
      WHERE (? IS NULL OR m.timestamp >= ?)
        AND m.model IS NOT NULL
        AND m.model != '<synthetic>'
      GROUP BY m.session_id, m.model, m.provider, m.endpoint, day
    `).all(since, since) as UsageQueryRow[];

    const usageBySession = aggregateSessionUsage(usageRows);
    const availableHostSet = new Set<string>();
    const availableSeatSet = new Set<string>();
    const seatMap = new Map<string, SeatAccumulator>();
    const hostMap = new Map<string, HostAccumulator>();
    const recentSessions: FleetSessionRow[] = [];

    const summary = {
      activeHosts: 0,
      activeSeats: 0,
      fleetSeats: 0,
      sessions: 0,
      messages: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUSD: 0,
      measuredCostUSD: 0,
      energyCostUSD: 0,
    };

    for (const s of boundedSessions) {
      const id = parseFleetIdentity({
        filePath: s.chain_file_path,
        projectPath: s.project_path,
        lastCwdSeen: s.last_cwd_seen,
        projectName: s.project_name,
        localHost,
      });

      availableHostSet.add(id.host);
      availableSeatSet.add(id.seat);

      if (hostFilter && id.host !== hostFilter) continue;
      if (seatFilter && id.seat !== seatFilter) continue;

      const u = usageBySession.get(s.session_id) ?? emptyCostTotals();
      const sessionTotalTokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
      const harness = s.harness || 'claude-code';

      summary.sessions += 1;
      summary.messages += s.message_count;
      summary.inputTokens += u.inputTokens;
      summary.outputTokens += u.outputTokens;
      summary.totalTokens += sessionTotalTokens;
      summary.costUSD += u.costUSD;
      summary.measuredCostUSD += u.measuredCostUSD;
      summary.energyCostUSD += u.energyCostUSD;

      accumulateSeat(seatMap, id, s, u, sessionTotalTokens, harness);
      accumulateHost(hostMap, id, s, u, sessionTotalTokens);

      if (recentSessions.length < limit) {
        recentSessions.push(toSessionRow(s, id, u, sessionTotalTokens, harness));
      }
    }

    const seats: FleetSeatSummary[] = sortByRecentAndCost(
      [...seatMap.values()].map(({ harnessSet, modelSet, missionSet, ...rest }) => ({
        ...rest,
        harnesses: [...harnessSet].sort(),
        models: [...modelSet].sort(),
        missions: [...missionSet].sort(),
      })),
    );

    const hosts: FleetHostSummary[] = sortByRecentAndCost(
      [...hostMap.values()].map((h) => ({
        host: h.host,
        seatCount: h.seatCount,
        replicated: h.replicated,
        sessions: h.sessions,
        messages: h.messages,
        totalTokens: h.totalTokens,
        costUSD: h.costUSD,
        measuredCostUSD: h.measuredCostUSD,
        energyCostUSD: h.energyCostUSD,
        lastActive: h.lastActive,
      })),
    );

    summary.activeHosts = hosts.length;
    summary.activeSeats = seats.length;
    summary.fleetSeats = seats.filter((s) => s.origin !== 'local').length;

    const payload: FleetResponse = {
      range,
      localHost,
      filters: { host: hostFilter, seat: seatFilter },
      summary,
      availableHosts: [...availableHostSet].sort(),
      availableSeats: [...availableSeatSet].sort(),
      hosts,
      seats,
      recentSessions,
      truncated,
    };

    return NextResponse.json(payload);
  } catch {
    return NextResponse.json({ error: 'Failed to load fleet activity' }, { status: 500 });
  }
}
