/**
 * Offline shadow reconciler CLI for exported `agent-traces/v1` bundles.
 *
 * Usage:
 *   npx tsx scripts/reconcile-traces.ts <traces.jsonl> <index.jsonl> <roster.json>
 *
 * Exit codes:
 *   0 — BALANCED (every roster trace matches 1:1 with zero discrepancies)
 *   1 — REVIEW   (complete inputs, one or more per-trace discrepancies)
 *   2 — HOLD     (missing/omitted IDs, mutated-ID collision, unreadable/malformed input)
 */
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import {
  reconcileTraceBundle,
  type ExpectedTraceRosterItem,
  type TraceReconcileReport,
} from '../packages/core/trace-reconcile';

export interface ReconcileCliResult {
  exitCode: 0 | 1 | 2;
  output: string;
  report?: TraceReconcileReport;
}

function holdResult(reason: string): ReconcileCliResult {
  return {
    exitCode: 2,
    output: JSON.stringify({ verdict: 'HOLD', exitCode: 2, error: reason }, null, 2),
  };
}

export function runReconcileCli(argv: readonly string[]): ReconcileCliResult {
  if (argv.length !== 3) {
    return holdResult('Usage: reconcile-traces.ts <traces.jsonl> <index.jsonl> <roster.json>');
  }
  const [tracesPath, indexPath, rosterPath] = argv as [string, string, string];
  let tracesRaw: string;
  let indexRaw: string;
  let rosterRaw: string;
  try {
    tracesRaw = readFileSync(tracesPath, 'utf8');
    indexRaw = readFileSync(indexPath, 'utf8');
    rosterRaw = readFileSync(rosterPath, 'utf8');
  } catch (err) {
    return holdResult(`Failed to read input file: ${err instanceof Error ? err.message : String(err)}`);
  }

  let roster: unknown;
  try {
    roster = JSON.parse(rosterRaw);
  } catch {
    return holdResult('Invalid JSON in roster file');
  }
  if (!Array.isArray(roster)) {
    return holdResult('Roster file must contain a JSON array');
  }

  const report = reconcileTraceBundle(tracesRaw, indexRaw, roster as ExpectedTraceRosterItem[]);
  return {
    exitCode: report.exitCode,
    output: JSON.stringify(report, null, 2),
    report,
  };
}

/* c8 ignore start */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = runReconcileCli(process.argv.slice(2));
  process.stdout.write(`${res.output}\n`);
  process.exitCode = res.exitCode;
}
/* c8 ignore stop */
