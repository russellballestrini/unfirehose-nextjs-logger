export type FleetRange = '24h' | '7d' | '28d' | '90d' | 'all';
export type FleetOrigin = 'replicated' | 'fleet-worker' | 'local';

export const FLEET_RANGES: readonly FleetRange[] = ['24h', '7d', '28d', '90d', 'all'];

const RANGE_HOURS: Record<Exclude<FleetRange, 'all'>, number> = {
  '24h': 24,
  '7d': 24 * 7,
  '28d': 24 * 28,
  '90d': 24 * 90,
};

export interface FleetSeatIdentity {
  host: string;
  seat: string;
  origin: FleetOrigin;
  mission: string | null;
  run: string | null;
}

export interface FleetSeatSummary {
  host: string;
  seat: string;
  origin: FleetOrigin;
  sessions: number;
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUSD: number;
  measuredCostUSD: number;
  energyCostUSD: number;
  harnesses: string[];
  models: string[];
  missions: string[];
  lastActive: string | null;
}

export interface FleetHostSummary {
  host: string;
  seatCount: number;
  replicated: boolean;
  sessions: number;
  messages: number;
  totalTokens: number;
  costUSD: number;
  measuredCostUSD: number;
  energyCostUSD: number;
  lastActive: string | null;
}

export interface FleetSessionRow {
  sessionUuid: string;
  displayName: string;
  projectName: string;
  projectDisplayName: string;
  host: string;
  seat: string;
  origin: FleetOrigin;
  mission: string | null;
  run: string | null;
  harness: string;
  models: string[];
  messages: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUSD: number;
  measuredCostUSD: number;
  energyCostUSD: number;
  lastActive: string | null;
}

export interface FleetResponse {
  range: FleetRange;
  localHost: string;
  filters: { host: string | null; seat: string | null };
  summary: {
    activeHosts: number;
    activeSeats: number;
    fleetSeats: number;
    sessions: number;
    messages: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    costUSD: number;
    measuredCostUSD: number;
    energyCostUSD: number;
  };
  availableHosts: string[];
  availableSeats: string[];
  hosts: FleetHostSummary[];
  seats: FleetSeatSummary[];
  recentSessions: FleetSessionRow[];
  truncated: boolean;
}

/** Parse and validate a range query parameter; falls back to '7d'. */
export function parseFleetRange(raw: string | null | undefined): FleetRange {
  if (raw && (FLEET_RANGES as readonly string[]).includes(raw)) {
    return raw as FleetRange;
  }
  return '7d';
}

/** Compute an ISO timestamp cutoff for a fleet range, or null for 'all'. */
export function sinceForRange(range: FleetRange, nowMs = Date.now()): string | null {
  if (range === 'all') return null;
  return new Date(nowMs - RANGE_HOURS[range] * 3_600_000).toISOString();
}

/** Split a replicated member directory name into host and seat. */
export function splitReplicatedMember(member: string): { host: string; seat: string } {
  const dunder = /^(.+?)__(.+)$/.exec(member);
  if (dunder) return { host: dunder[1], seat: dunder[2] };

  const at = /^(.+?)@(.+)$/.exec(member);
  if (at) return { seat: at[1], host: at[2] };

  const workerSuffix = /^(.+?)[-_]((?:worker|seat)[_-]?\d+[A-Za-z0-9_-]*)$/i.exec(member);
  if (workerSuffix) return { host: workerSuffix[1], seat: workerSuffix[2] };

  return { host: member, seat: member };
}

const REPLICATED_FULL_RE = /(?:^|\/)([^/]+)\/results\/([^/]+)\/fleet\/telemetry\/replicated\/([^/]+)(?:\/|$)/;
const REPLICATED_SHORT_RE = /\/fleet\/telemetry\/replicated\/([^/]+)(?:\/|$)/;
const WORKER_FULL_RE = /(?:^|\/)([^/]+)\/results\/([^/]+)\/fleet\/workers\/([^/]+)(?:\/|$)/;
const WORKER_SHORT_RE = /\/fleet\/workers\/([^/]+)(?:\/|$)/;
const ENCODED_REPLICATED_RE = /-fleet-telemetry-replicated-([^-]+)(?:-home|-workspace|$)/;
const ENCODED_WORKER_RE = /-fleet-workers-([^-]+)(?:-home|-workspace|$)/;

function matchFleetPath(p: string, localHost: string): FleetSeatIdentity | null {
  const repFull = REPLICATED_FULL_RE.exec(p);
  if (repFull) {
    const { host, seat } = splitReplicatedMember(repFull[3]);
    return { host, seat, origin: 'replicated', mission: repFull[1], run: repFull[2] };
  }
  const repShort = REPLICATED_SHORT_RE.exec(p);
  if (repShort) {
    const { host, seat } = splitReplicatedMember(repShort[1]);
    return { host, seat, origin: 'replicated', mission: null, run: null };
  }
  const workerFull = WORKER_FULL_RE.exec(p);
  if (workerFull) {
    return {
      host: localHost,
      seat: workerFull[3],
      origin: 'fleet-worker',
      mission: workerFull[1],
      run: workerFull[2],
    };
  }
  const workerShort = WORKER_SHORT_RE.exec(p);
  if (workerShort) {
    return {
      host: localHost,
      seat: workerShort[1],
      origin: 'fleet-worker',
      mission: null,
      run: null,
    };
  }
  return null;
}

/**
 * Derive host and seat identity for a session from its journal file path,
 * project filesystem path, last seen cwd, or encoded project name.
 */
export function parseFleetIdentity(input: {
  filePath?: string | null;
  projectPath?: string | null;
  lastCwdSeen?: string | null;
  projectName?: string | null;
  localHost: string;
}): FleetSeatIdentity {
  for (const candidate of [input.filePath, input.projectPath, input.lastCwdSeen]) {
    if (!candidate) continue;
    const matched = matchFleetPath(candidate, input.localHost);
    if (matched) return matched;
  }

  if (input.projectName) {
    const encRep = ENCODED_REPLICATED_RE.exec(input.projectName);
    if (encRep) {
      const { host, seat } = splitReplicatedMember(encRep[1]);
      return { host, seat, origin: 'replicated', mission: null, run: null };
    }
    const encWorker = ENCODED_WORKER_RE.exec(input.projectName);
    if (encWorker) {
      return { host: input.localHost, seat: encWorker[1], origin: 'fleet-worker', mission: null, run: null };
    }
  }

  return { host: input.localHost, seat: 'local', origin: 'local', mission: null, run: null };
}
