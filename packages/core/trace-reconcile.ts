/**
 * X12 / X40 shadow reconciliation for `agent-traces/v1` export bundles.
 *
 * Implements the three-state reconciliation contract (`BALANCED` / `REVIEW` / `HOLD`):
 * - Requires an independently supplied external roster (never inferred from the JSONL).
 * - Deduplicates identical repeat deliveries, but emits `HOLD` on mutated-ID collisions.
 * - Reconciles every trace individually (turns, exact UTF-8 bytes, license, optional SHA-256),
 *   exposing offsetting `+k / -k` discrepancies that zero-sum aggregates conceal.
 */
import { createHash } from 'crypto';
import type { AgentTraceExample, TraceIndexEntry } from './agent-traces-bundle';

export type ReconcileVerdict = 'BALANCED' | 'REVIEW' | 'HOLD';

export interface ExpectedTraceRosterItem {
  trace_id: string;
  turns: number;
  license?: string;
  sha256?: string;
}

export interface TraceDiscrepancy {
  trace_id: string;
  field: 'turns' | 'bytes' | 'license' | 'sha256';
  expected: string | number;
  observed: string | number;
}

export interface TraceReconcileReport {
  verdict: ReconcileVerdict;
  exitCode: 0 | 1 | 2;
  rosterCount: number;
  tracesObserved: number;
  indexObserved: number;
  duplicateIdenticalDeliveries: number;
  mutatedIdCollisions: string[];
  missingFromTraces: string[];
  missingFromIndex: string[];
  unexpectedIds: string[];
  parseErrors: string[];
  discrepancies: TraceDiscrepancy[];
  /** Signed sum of (observedTurns - expectedTurns); can be 0 when errors cancel. */
  aggregateTurnDelta: number;
  /** Sum of |observedTurns - expectedTurns|; catches offsetting +k/-k errors. */
  absoluteTurnDiscrepancy: number;
}

interface ParsedTraceRecord {
  trace: AgentTraceExample;
  bytes: number;
  sha256: string;
}

function sha256Hex(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest('hex');
}

function parseJsonlLines(raw: string, label: string, errors: string[]): Array<{ line: string; obj: Record<string, unknown> }> {
  const out: Array<{ line: string; obj: Record<string, unknown> }> = [];
  if (!raw) return out;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`${label}:${i + 1}: expected JSON object`);
        continue;
      }
      out.push({ line, obj: parsed as Record<string, unknown> });
    } catch {
      errors.push(`${label}:${i + 1}: invalid JSON`);
    }
  }
  return out;
}

function parseTracesMap(
  raw: string,
  errors: string[],
): { map: Map<string, ParsedTraceRecord>; duplicates: number; collisions: string[] } {
  const map = new Map<string, ParsedTraceRecord>();
  let duplicates = 0;
  const collisions = new Set<string>();

  for (const { line, obj } of parseJsonlLines(raw, 'traces', errors)) {
    const id = typeof obj.trace_id === 'string' ? obj.trace_id : '';
    if (!id) {
      errors.push('traces: missing trace_id');
      continue;
    }
    const lineWithNl = `${line}\n`;
    const digest = sha256Hex(lineWithNl);
    const existing = map.get(id);
    if (existing) {
      if (existing.sha256 === digest) duplicates++;
      else collisions.add(id);
      continue;
    }
    map.set(id, {
      trace: obj as unknown as AgentTraceExample,
      bytes: Buffer.byteLength(lineWithNl, 'utf8'),
      sha256: digest,
    });
  }
  return { map, duplicates, collisions: [...collisions].sort() };
}

function parseIndexMap(raw: string, errors: string[]): { map: Map<string, TraceIndexEntry>; collisions: string[] } {
  const map = new Map<string, TraceIndexEntry>();
  const collisions = new Set<string>();

  for (const { line, obj } of parseJsonlLines(raw, 'index', errors)) {
    const id = typeof obj.trace_id === 'string' ? obj.trace_id : '';
    if (!id) {
      errors.push('index: missing trace_id');
      continue;
    }
    const existing = map.get(id);
    if (existing) {
      if (JSON.stringify(existing) !== line) collisions.add(id);
      continue;
    }
    map.set(id, obj as unknown as TraceIndexEntry);
  }
  return { map, collisions: [...collisions].sort() };
}

function compareItem(
  expected: ExpectedTraceRosterItem,
  rec: ParsedTraceRecord,
  idx: TraceIndexEntry,
  discrepancies: TraceDiscrepancy[],
): number {
  const observedTurns = Number(rec.trace.metadata?.turns ?? 0);
  const delta = observedTurns - expected.turns;
  if (delta !== 0) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'turns', expected: expected.turns, observed: observedTurns });
  }
  if (idx.turns !== observedTurns) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'turns', expected: observedTurns, observed: idx.turns });
  }
  if (idx.bytes !== rec.bytes) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'bytes', expected: rec.bytes, observed: idx.bytes });
  }
  if (expected.license && rec.trace.license !== expected.license) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'license', expected: expected.license, observed: rec.trace.license });
  }
  if (idx.license !== rec.trace.license) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'license', expected: rec.trace.license, observed: idx.license });
  }
  if (expected.sha256 && rec.sha256 !== expected.sha256) {
    discrepancies.push({ trace_id: expected.trace_id, field: 'sha256', expected: expected.sha256, observed: rec.sha256 });
  }
  return delta;
}

/**
 * Reconcile an exported `traces.jsonl` + `index.jsonl` bundle against an
 * independently authored external roster.
 */
export function reconcileTraceBundle(
  tracesJsonl: string,
  indexJsonl: string,
  roster: ReadonlyArray<ExpectedTraceRosterItem>,
): TraceReconcileReport {
  const parseErrors: string[] = [];
  const traces = parseTracesMap(tracesJsonl, parseErrors);
  const index = parseIndexMap(indexJsonl, parseErrors);

  const rosterIds = new Set(roster.map((r) => r.trace_id));
  const missingFromTraces: string[] = [];
  const missingFromIndex: string[] = [];
  const unexpectedIds = new Set<string>();
  const discrepancies: TraceDiscrepancy[] = [];
  let aggregateTurnDelta = 0;
  let absoluteTurnDiscrepancy = 0;

  for (const id of traces.map.keys()) if (!rosterIds.has(id)) unexpectedIds.add(id);
  for (const id of index.map.keys()) if (!rosterIds.has(id)) unexpectedIds.add(id);

  for (const item of roster) {
    const rec = traces.map.get(item.trace_id);
    const idx = index.map.get(item.trace_id);
    if (!rec) missingFromTraces.push(item.trace_id);
    if (!idx) missingFromIndex.push(item.trace_id);
    if (rec && idx) {
      const delta = compareItem(item, rec, idx, discrepancies);
      aggregateTurnDelta += delta;
      absoluteTurnDiscrepancy += Math.abs(delta);
    }
  }

  const mutatedIdCollisions = [...new Set([...traces.collisions, ...index.collisions])].sort();
  const hasHold =
    parseErrors.length > 0 ||
    mutatedIdCollisions.length > 0 ||
    missingFromTraces.length > 0 ||
    missingFromIndex.length > 0 ||
    unexpectedIds.size > 0;

  const verdict: ReconcileVerdict = hasHold ? 'HOLD' : discrepancies.length > 0 ? 'REVIEW' : 'BALANCED';
  const exitCode: 0 | 1 | 2 = verdict === 'BALANCED' ? 0 : verdict === 'REVIEW' ? 1 : 2;

  return {
    verdict,
    exitCode,
    rosterCount: roster.length,
    tracesObserved: traces.map.size,
    indexObserved: index.map.size,
    duplicateIdenticalDeliveries: traces.duplicates,
    mutatedIdCollisions,
    missingFromTraces,
    missingFromIndex,
    unexpectedIds: [...unexpectedIds].sort(),
    parseErrors,
    discrepancies,
    aggregateTurnDelta,
    absoluteTurnDiscrepancy,
  };
}
