import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { buildTraceIndexEntry, type AgentTraceExample } from '../packages/core/agent-traces-bundle';
import { runReconcileCli } from './reconcile-traces';

const dir = mkdtempSync(path.join(tmpdir(), 'reconcile-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeTrace(id: string, turns: number): AgentTraceExample {
  return {
    trace_id: id,
    schema: 'agent-traces/v1',
    license: 'cc0-1.0',
    source: 'claude-code',
    model: 'demo-model',
    created_at: '2026-12-22T10:00:00Z',
    messages: [
      { role: 'user', content: `Prompt ${id}` },
      { role: 'assistant', content: `Answer ${id}` },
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

describe('runReconcileCli', () => {
  it('returns exit 0 (BALANCED) for a valid bundle and external roster', () => {
    const t1 = makeTrace('s-1', 4);
    const tracesPath = path.join(dir, 'ok-traces.jsonl');
    const indexPath = path.join(dir, 'ok-index.jsonl');
    const rosterPath = path.join(dir, 'ok-roster.json');
    writeFileSync(tracesPath, `${JSON.stringify(t1)}\n`);
    writeFileSync(indexPath, `${JSON.stringify(buildTraceIndexEntry(t1))}\n`);
    writeFileSync(rosterPath, JSON.stringify([{ trace_id: 's-1', turns: 4, license: 'cc0-1.0' }]));

    const res = runReconcileCli([tracesPath, indexPath, rosterPath]);
    expect(res.exitCode).toBe(0);
    expect(res.report?.verdict).toBe('BALANCED');
  });

  it('returns exit 1 (REVIEW) on offsetting turn errors', () => {
    const t1 = makeTrace('s-1', 6);
    const t2 = makeTrace('s-2', 2);
    const tracesPath = path.join(dir, 'rev-traces.jsonl');
    const indexPath = path.join(dir, 'rev-index.jsonl');
    const rosterPath = path.join(dir, 'rev-roster.json');
    writeFileSync(tracesPath, `${JSON.stringify(t1)}\n${JSON.stringify(t2)}\n`);
    writeFileSync(indexPath, `${JSON.stringify(buildTraceIndexEntry(t1))}\n${JSON.stringify(buildTraceIndexEntry(t2))}\n`);
    writeFileSync(rosterPath, JSON.stringify([
      { trace_id: 's-1', turns: 4 },
      { trace_id: 's-2', turns: 4 },
    ]));

    const res = runReconcileCli([tracesPath, indexPath, rosterPath]);
    expect(res.exitCode).toBe(1);
    expect(res.report?.verdict).toBe('REVIEW');
    expect(res.report?.aggregateTurnDelta).toBe(0);
    expect(res.report?.absoluteTurnDiscrepancy).toBe(4);
  });

  it('returns exit 2 (HOLD) on bad args, missing files, invalid JSON, or non-array roster', () => {
    expect(runReconcileCli([]).exitCode).toBe(2);
    expect(runReconcileCli([path.join(dir, 'nope.jsonl'), path.join(dir, 'nope2.jsonl'), path.join(dir, 'nope3.json')]).exitCode).toBe(2);

    const empty = path.join(dir, 'empty.jsonl');
    const badJson = path.join(dir, 'bad-roster.json');
    const objJson = path.join(dir, 'obj-roster.json');
    writeFileSync(empty, '');
    writeFileSync(badJson, '{bad');
    writeFileSync(objJson, '{}');

    expect(runReconcileCli([empty, empty, badJson]).exitCode).toBe(2);
    expect(runReconcileCli([empty, empty, objJson]).exitCode).toBe(2);
  });
});
