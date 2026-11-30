import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  createTestDb,
  seedProject,
  seedSession,
  seedMessage,
} from '@unturf/unfirehose/test/db-helper';
import {
  parseFleetIdentity,
  parseFleetRange,
  sinceForRange,
  splitReplicatedMember,
  type FleetResponse,
} from '@/lib/fleet';

const db = createTestDb();

vi.mock('@unturf/unfirehose/db/schema', () => ({ getDb: () => db }));
vi.mock('os', () => ({ hostname: () => 'workstation' }));

const { GET } = await import('./route');

function req(url: string) {
  return new NextRequest(new URL(url, 'http://localhost:3000'));
}

function clearDb() {
  db.exec('DELETE FROM session_chain');
  db.exec('DELETE FROM messages');
  db.exec('DELETE FROM sessions');
  db.exec('DELETE FROM projects');
}

beforeEach(() => {
  clearDb();
});

describe('fleet identity helpers', () => {
  it('parses local fleet worker paths from session_chain file_path', () => {
    const id = parseFleetIdentity({
      filePath: '/home/fox/git/arborist/bench/missions/software_factory/results/2026-09-16_abc/fleet/workers/worker_003/home/.uncloseai/unfirehose/proj/s1.jsonl',
      localHost: 'workstation',
    });
    expect(id).toEqual({
      host: 'workstation',
      seat: 'worker_003',
      origin: 'fleet-worker',
      mission: 'software_factory',
      run: '2026-09-16_abc',
    });
  });

  it('parses mesh-replicated seat paths and splits host and seat names', () => {
    const id = parseFleetIdentity({
      filePath: '/missions/vault/results/2026-09-15_def/fleet/telemetry/replicated/cammy_worker_002/home/.uncloseai/unfirehose/proj/s2.jsonl',
      localHost: 'workstation',
    });
    expect(id).toEqual({
      host: 'cammy',
      seat: 'worker_002',
      origin: 'replicated',
      mission: 'vault',
      run: '2026-09-15_def',
    });

    expect(splitReplicatedMember('ryu__seat_a')).toEqual({ host: 'ryu', seat: 'seat_a' });
    expect(splitReplicatedMember('worker_01@neoblanka')).toEqual({ host: 'neoblanka', seat: 'worker_01' });
    expect(splitReplicatedMember('member_b')).toEqual({ host: 'member_b', seat: 'member_b' });
  });

  it('falls back to encoded project names and finally local host', () => {
    const encoded = parseFleetIdentity({
      projectName: 'uncloseai:home-fox-git-arborist-bench-missions-m1-results-r1-fleet-workers-worker_008-workspace-agent',
      localHost: 'workstation',
    });
    expect(encoded).toEqual({
      host: 'workstation',
      seat: 'worker_008',
      origin: 'fleet-worker',
      mission: null,
      run: null,
    });

    const local = parseFleetIdentity({
      projectPath: '/home/fox/git/unfirehose',
      projectName: '-home-fox-git-unfirehose',
      localHost: 'workstation',
    });
    expect(local).toEqual({
      host: 'workstation',
      seat: 'local',
      origin: 'local',
      mission: null,
      run: null,
    });
  });

  it('validates ranges and computes cutoffs', () => {
    expect(parseFleetRange('24h')).toBe('24h');
    expect(parseFleetRange('all')).toBe('all');
    expect(parseFleetRange('bogus')).toBe('7d');
    expect(parseFleetRange(null)).toBe('7d');
    expect(sinceForRange('all')).toBeNull();
    expect(sinceForRange('24h', Date.parse('2026-10-02T12:00:00.000Z'))).toBe('2026-10-01T12:00:00.000Z');
  });
});

describe('GET /api/fleet', () => {
  it('returns empty structure on an empty database', async () => {
    const res = await GET(req('/api/fleet?range=7d'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as FleetResponse;
    expect(data.range).toBe('7d');
    expect(data.localHost).toBe('workstation');
    expect(data.summary.activeHosts).toBe(0);
    expect(data.summary.activeSeats).toBe(0);
    expect(data.seats).toEqual([]);
    expect(data.recentSessions).toEqual([]);
  });

  it('aggregates local host, local fleet workers, and replicated remote seats with cost and filters', async () => {
    const nowIso = new Date(Date.now() - 3600_000).toISOString();
    const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();

    const pLocal = seedProject(db, '-home-fox-git-app', 'app');
    const pFleet = seedProject(db, 'uncloseai:home-user-proj', 'proj');

    // 1. Local host session
    const sLocal = seedSession(db, pLocal, 'sess-local');
    db.prepare('UPDATE sessions SET harness = ? WHERE id = ?').run('claude-code', sLocal);
    seedMessage(db, sLocal, {
      type: 'assistant',
      model: 'claude-sonnet-4-6',
      timestamp: nowIso,
      inputTokens: 1000,
      outputTokens: 500,
    });

    // 2. Local fleet worker session
    const sWorker = seedSession(db, pFleet, 'sess-worker-1');
    db.prepare('UPDATE sessions SET harness = ? WHERE id = ?').run('uncloseai', sWorker);
    db.prepare('INSERT INTO session_chain (session_uuid, state, file_path) VALUES (?, ?, ?)').run(
      'sess-worker-1',
      'verified',
      '/home/fox/git/arborist/bench/missions/factory/results/2026-11-30_a/fleet/workers/worker_001/home/.uncloseai/unfirehose/home-user-proj/sess-worker-1.jsonl',
    );
    seedMessage(db, sWorker, {
      type: 'assistant',
      model: 'claude-sonnet-4-6',
      timestamp: nowIso,
      inputTokens: 2000,
      outputTokens: 1000,
    });

    // 3. Replicated remote host seat with measured (observed) invoice cost
    const sRemote = seedSession(db, pFleet, 'sess-remote-1');
    db.prepare('UPDATE sessions SET harness = ? WHERE id = ?').run('uncloseai', sRemote);
    db.prepare('INSERT INTO session_chain (session_uuid, state, file_path) VALUES (?, ?, ?)').run(
      'sess-remote-1',
      'verified',
      '/home/fox/git/arborist/bench/missions/factory/results/2026-11-30_a/fleet/telemetry/replicated/cammy_worker_002/home/.uncloseai/unfirehose/home-user-proj/sess-remote-1.jsonl',
    );
    const msgRemote = seedMessage(db, sRemote, {
      type: 'assistant',
      model: 'claude-sonnet-4-6',
      timestamp: nowIso,
      inputTokens: 4000,
      outputTokens: 1000,
    });
    db.prepare('UPDATE messages SET observed_cost_usd = ? WHERE id = ?').run(0.1234, msgRemote);

    // 4. Old session outside 7d range (visible only with range=all or 90d)
    const sOld = seedSession(db, pLocal, 'sess-old');
    db.prepare('UPDATE sessions SET harness = ? WHERE id = ?').run('claude-code', sOld);
    seedMessage(db, sOld, {
      type: 'assistant',
      model: 'claude-sonnet-4-6',
      timestamp: oldIso,
      inputTokens: 500,
      outputTokens: 200,
    });

    // Default 7d range should include 3 sessions across 2 hosts and 3 seats
    const res = await GET(req('/api/fleet?range=7d'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as FleetResponse;

    expect(data.summary.activeHosts).toBe(2);
    expect(data.summary.activeSeats).toBe(3);
    expect(data.summary.fleetSeats).toBe(2);
    expect(data.summary.sessions).toBe(3);
    expect(data.summary.totalTokens).toBe(9500);
    expect(data.summary.measuredCostUSD).toBeCloseTo(0.1234, 4);
    expect(data.availableHosts).toEqual(['cammy', 'workstation']);
    expect(data.availableSeats).toEqual(['local', 'worker_001', 'worker_002']);

    // Filter by host=cammy
    const resCammy = await GET(req('/api/fleet?range=7d&host=cammy'));
    const dataCammy = (await resCammy.json()) as FleetResponse;
    expect(dataCammy.summary.sessions).toBe(1);
    expect(dataCammy.summary.activeHosts).toBe(1);
    expect(dataCammy.seats).toHaveLength(1);
    expect(dataCammy.seats[0].host).toBe('cammy');
    expect(dataCammy.seats[0].seat).toBe('worker_002');
    expect(dataCammy.seats[0].origin).toBe('replicated');
    expect(dataCammy.seats[0].costUSD).toBeCloseTo(0.1234, 4);
    // Available filter options remain populated for the full range
    expect(dataCammy.availableHosts).toEqual(['cammy', 'workstation']);

    // Filter by seat=worker_001
    const resSeat = await GET(req('/api/fleet?range=7d&seat=worker_001'));
    const dataSeat = (await resSeat.json()) as FleetResponse;
    expect(dataSeat.summary.sessions).toBe(1);
    expect(dataSeat.recentSessions[0].sessionUuid).toBe('sess-worker-1');

    // Range=all includes the 40-day-old session
    const resAll = await GET(req('/api/fleet?range=all'));
    const dataAll = (await resAll.json()) as FleetResponse;
    expect(dataAll.summary.sessions).toBe(4);
  });

  it('bounds recentSessions with limit parameter', async () => {
    const nowIso = new Date().toISOString();
    const p = seedProject(db, '-home-fox-git-app', 'app');
    for (let i = 0; i < 4; i++) {
      const s = seedSession(db, p, `sess-${i}`);
      seedMessage(db, s, { type: 'assistant', model: 'claude-sonnet-4-6', timestamp: nowIso, inputTokens: 100, outputTokens: 50 });
    }
    const res = await GET(req('/api/fleet?range=24h&limit=2'));
    const data = (await res.json()) as FleetResponse;
    expect(data.summary.sessions).toBe(4);
    expect(data.recentSessions).toHaveLength(2);
  });
});
