import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { buildTraceIndexEntry, type AgentTraceExample } from './agent-traces-bundle';
import { reconcileTraceBundle, type ExpectedTraceRosterItem } from './trace-reconcile';

function makeTrace(id: string, turns: number, license = 'cc0-1.0'): AgentTraceExample {
  return {
    trace_id: id,
    schema: 'agent-traces/v1',
    license,
    source: 'claude-code',
    model: 'demo-model',
    created_at: '2026-12-22T09:00:00Z',
    messages: [
      { role: 'user', content: `Task ${id}` },
      { role: 'assistant', content: `Done ${id}` },
    ],
    metadata: {
      project: 'demo',
      git_branch: 'main',
      turns,
      tool_error_count: 0,
      recovered_errors: 0,
      sealed_thinking_blocks: 0,
      sealed_thinking_bytes: 0,
    },
  };
}

describe('reconcileTraceBundle (X12 / X40 shadow reconciliation)', () => {
  it('returns BALANCED (0) for a clean bundle and tolerates identical repeat deliveries', () => {
    const t1 = makeTrace('t-1', 3);
    const t2 = makeTrace('t-2', 5);
    const line1 = `${JSON.stringify(t1)}\n`;
    const line2 = `${JSON.stringify(t2)}\n`;
    const sha1 = createHash('sha256').update(line1, 'utf8').digest('hex');

    const tracesJsonl = line1 + line1 + line2; // duplicate identical delivery of t-1
    const indexJsonl = `${JSON.stringify(buildTraceIndexEntry(t1))}\n${JSON.stringify(buildTraceIndexEntry(t2))}\n`;
    const roster: ExpectedTraceRosterItem[] = [
      { trace_id: 't-1', turns: 3, license: 'cc0-1.0', sha256: sha1 },
      { trace_id: 't-2', turns: 5, license: 'cc0-1.0' },
    ];

    const report = reconcileTraceBundle(tracesJsonl, indexJsonl, roster);
    expect(report).toMatchObject({
      verdict: 'BALANCED',
      exitCode: 0,
      rosterCount: 2,
      tracesObserved: 2,
      indexObserved: 2,
      duplicateIdenticalDeliveries: 1,
      aggregateTurnDelta: 0,
      absoluteTurnDiscrepancy: 0,
    });
  });

  it('returns REVIEW (1) and catches +2/-2 offsetting turn errors even when aggregate delta is 0', () => {
    const t1 = makeTrace('t-1', 5, 'mit'); // expected 3 (+2), license mismatch
    const t2 = makeTrace('t-2', 3, 'cc0-1.0'); // expected 5 (-2)
    const idx1 = { ...buildTraceIndexEntry(t1), bytes: 9999, turns: 4, license: 'cc0-1.0' };
    const idx2 = buildTraceIndexEntry(t2);

    const report = reconcileTraceBundle(
      `${JSON.stringify(t1)}\n${JSON.stringify(t2)}\n`,
      `${JSON.stringify(idx1)}\n${JSON.stringify(idx2)}\n`,
      [
        { trace_id: 't-1', turns: 3, license: 'cc0-1.0', sha256: 'deadbeef' },
        { trace_id: 't-2', turns: 5, license: 'cc0-1.0' },
      ],
    );

    expect(report.verdict).toBe('REVIEW');
    expect(report.exitCode).toBe(1);
    expect(report.aggregateTurnDelta).toBe(0);
    expect(report.absoluteTurnDiscrepancy).toBe(4);
    expect(report.discrepancies.map((d) => d.field)).toEqual(
      expect.arrayContaining(['turns', 'bytes', 'license', 'sha256']),
    );
  });

  it('returns HOLD (2) on mutated-ID collision, omitted roster entry, unexpected ID, or malformed JSONL', () => {
    const t1a = makeTrace('t-1', 3);
    const t1b = makeTrace('t-1', 4); // same ID, mutated payload!
    const tExtra = makeTrace('t-extra', 2);
    const idx1 = buildTraceIndexEntry(t1a);
    const idx1Mut = { ...idx1, turns: 99 };

    const report = reconcileTraceBundle(
      `${JSON.stringify(t1a)}\n${JSON.stringify(t1b)}\n${JSON.stringify(tExtra)}\n{bad json\n[]\n{"no_id":1}\n`,
      `${JSON.stringify(idx1)}\n${JSON.stringify(idx1Mut)}\n{"no_id":2}\n`,
      [
        { trace_id: 't-1', turns: 3 },
        { trace_id: 't-missing', turns: 2 },
      ],
    );

    expect(report.verdict).toBe('HOLD');
    expect(report.exitCode).toBe(2);
    expect(report.mutatedIdCollisions).toEqual(['t-1']);
    expect(report.missingFromTraces).toEqual(['t-missing']);
    expect(report.missingFromIndex).toEqual(['t-missing']);
    expect(report.unexpectedIds).toEqual(['t-extra']);
    expect(report.parseErrors.length).toBeGreaterThanOrEqual(4);
  });
});
