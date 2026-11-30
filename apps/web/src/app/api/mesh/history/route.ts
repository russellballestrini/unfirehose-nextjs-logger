import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@unturf/unfirehose/db/schema';
import { insertMeshSnapshots } from '@unturf/unfirehose/db/mesh-snapshots';
import { readEnergyAttribution } from '@unturf/unfirehose/energy-attribution';
import { Timing } from '@/lib/timing';
import { hasAny } from '@/lib/ever';
import { rollupTimeline, decimatePeaks, distinctHostnames } from '@/lib/mesh-history';
import { clampInt } from '@/lib/security';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * GET /api/mesh/history?hours=24&hostname=all
 * Returns time-series data for mesh node metrics (watts, load, ISP cost).
 *
 * POST /api/mesh/history
 * Records a snapshot of current mesh state (called by the mesh polling interval).
 */

export async function GET(req: NextRequest) {
  const t = new Timing();
  const hours = clampInt(req.nextUrl.searchParams.get('hours'), 24, 1, 24 * 365 * 5);
  const hostname = req.nextUrl.searchParams.get('hostname') ?? 'all';
  const db = getDb();
  t.mark('db_open');

  // SQLite datetime('now') uses 'YYYY-MM-DD HH:MM:SS' format (no T, no Z)
  const sinceDate = new Date(Date.now() - hours * 3600_000);
  const since = sinceDate.toISOString().replace('T', ' ').slice(0, 19);

  // Tier dispatch: hot (mesh_snapshots, 15s × 28d) handles recent requests;
  // requests reaching past the 28-day boundary UNION the cold tier
  // (mesh_snapshots_15m, smoothed) so the chart stays continuous. Column
  // shape is the same so downstream aggregation is tier-agnostic.
  const HOT_RETENTION_DAYS = 28;
  const hotBoundary = new Date(Date.now() - HOT_RETENTION_DAYS * 86400_000)
    .toISOString().replace('T', ' ').slice(0, 19);
  const needsCold = since < hotBoundary;
  const SELECT_COLS = `timestamp, hostname, cpu_cores, load_avg_1, load_avg_5, load_avg_15,
       mem_total_gb, mem_used_gb, power_watts, gpu_power_watts, gpu_util,
       gpu_mem_used_mb, gpu_mem_total_mb, power_source, claude_processes,
       agent_processes, harness_counts`;

  let rows: any[];
  if (!needsCold) {
    const sql = `
      SELECT ${SELECT_COLS} FROM mesh_snapshots
      WHERE timestamp > ?${hostname === 'all' ? '' : ' AND hostname = ?'}
      ORDER BY timestamp ASC
    `;
    rows = hostname === 'all'
      ? db.prepare(sql).all(since)
      : db.prepare(sql).all(since, hostname);
  } else {
    // Cold tier covers everything from `since` up to the 28-day boundary;
    // hot tier covers boundary → now. The UNION ALL keeps order via a final
    // ORDER BY so timeline aggregation sees a single monotonic stream.
    const sql = `
      SELECT ${SELECT_COLS} FROM mesh_snapshots_15m
      WHERE timestamp > ? AND timestamp <= ?${hostname === 'all' ? '' : ' AND hostname = ?'}
      UNION ALL
      SELECT ${SELECT_COLS} FROM mesh_snapshots
      WHERE timestamp > ?${hostname === 'all' ? '' : ' AND hostname = ?'}
      ORDER BY timestamp ASC
    `;
    rows = hostname === 'all'
      ? db.prepare(sql).all(since, hotBoundary, hotBoundary)
      : db.prepare(sql).all(since, hotBoundary, hostname, hotBoundary, hostname);
  }
  t.mark(needsCold ? 'query_tiered' : 'query');

  // Match storage granularity exactly — 15s buckets serve two purposes:
  //   1. Hot-tier rows are already at 15s (the worker probe cadence), so
  //      this is a no-op compression: every row keeps its own bucket.
  //   2. Cold-tier rows arrive at 15-minute boundaries and naturally
  //      land in unique 15s buckets — also passed through unchanged.
  //   3. Multiple POSTs from concurrent dashboard tabs within the same
  //      15s window dedupe to the latest snapshot (the original reason
  //      bucketing exists at all).
  // No further downsampling — uPlot canvas renders 100k+ points cheaply.
  const timeline = rollupTimeline(rows, 15);

  // Both fleet pages read the per-node breakdown, so it stays unless a caller
  // says it does not need it. Downsampling alone takes 24h from 7.97 MB to
  // 892 KB; asking for one hostname takes it further.
  const wantNodes = req.nextUrl.searchParams.get('nodes') !== '0';
  const points = clampInt(req.nextUrl.searchParams.get('points'), 600, 50, 5000);

  let series = decimatePeaks(timeline, points);
  if (!wantNodes) {
    series = series.map((point) => {
      const rest = { ...point };
      delete rest.nodes;
      return rest;
    });
  }

  const hostnames = distinctHostnames(rows);
  t.mark('aggregate');

  // An empty window is a quiet one unless no probe was ever recorded, in
  // either tier; the fleet panel's empty state says which.
  const hasAnySnapshots = rows.length > 0 || hasAny(db, 'mesh_snapshots') || hasAny(db, 'mesh_snapshots_15m');

  // Each node's draw over the window, split into its standing (idle) cost,
  // what our own sessions on it explain, and other work (ticket 4004). Read
  // from the tables our sampler pre-aggregates, never joined here per row.
  const energy = readEnergyAttribution(db, {
    from: sinceDate.getTime(), to: Date.now(),
    hostname: hostname === 'all' ? undefined : hostname,
  });
  // The per-group rows stay here; the folds are what a page draws.
  const energySummary = { ...energy, groups: undefined };
  t.mark('energy');

  return NextResponse.json(
    { timeline: series, hostnames, hours, count: rows.length, sampled: series.length, of: timeline.length, hasAnySnapshots, energy: energySummary },
    { headers: { 'Server-Timing': t.header() } },
  );
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  const nodes: any[] = body.nodes ?? [];
  const db = getDb();

  if (nodes.length === 0) {
    return NextResponse.json({ error: 'No nodes provided' }, { status: 400 });
  }

  insertMeshSnapshots(db, nodes);

  // No prune here — the worker's rollup tick folds 15s rows past the
  // 28-day boundary into mesh_snapshots_15m and deletes the source rows
  // in the same transaction (snake-eats-tail). This route stays pure
  // append-only.
  return NextResponse.json({ ok: true, recorded: nodes.filter((n: any) => n.reachable).length });
}
