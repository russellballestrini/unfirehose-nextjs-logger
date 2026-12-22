import { NextRequest, NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import { getDb } from '@unturf/unfirehose/db/schema';
import {
  buildCc0DatasetCard,
  dryRunTrainingExport,
  parseTrainingExportQuery,
  rankExportCandidates,
  resolveProjectId,
  trainingExportFacets,
  trainingExportLines,
  type TrainingExportFilters,
} from '@unturf/unfirehose/training-export';
import { redactForExport } from '@unturf/unfirehose/pii';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };

function resolveExportScope(
  db: Database.Database,
  project: string | undefined,
): { scope: string } | { error: NextResponse } {
  if (!project) return { scope: 'all' };
  const id = resolveProjectId(db, project);
  if (id === null) {
    return { error: NextResponse.json({ error: `Project not found: "${project}"` }, { status: 404 }) };
  }
  // The display name, never the encoded dir: that one carries a username.
  const row = db.prepare('SELECT display_name FROM projects WHERE id = ?').get(id) as { display_name: string };
  const scope = redactForExport(row.display_name).text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return { scope };
}

function streamTrainingExport(
  db: Database.Database,
  filters: TrainingExportFilters,
  scope: string,
): NextResponse {
  const lines = trainingExportLines(db, filters);
  const encoder = new TextEncoder();
  // Pull, not push: the next session is read only when the client has taken
  // the last chunk, so a slow download never piles our database up in memory.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      let chunk = '';
      try {
        while (chunk.length < 64 * 1024) {
          const next = lines.next();
          if (next.done) {
            if (chunk) controller.enqueue(encoder.encode(chunk));
            controller.close();
            return;
          }
          chunk += next.value;
        }
        controller.enqueue(encoder.encode(chunk));
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      lines.return(undefined);
    },
  });

  const day = new Date().toISOString().slice(0, 10);
  const prefix = filters.format === 'agent-traces' ? 'unfirehose-agent-traces' : 'unfirehose-training';
  return new NextResponse(body, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Content-Disposition': `attachment; filename="${prefix}-${scope}-${day}.jsonl"`,
      'Cache-Control': 'no-store',
    },
  });
}

function isTruthyParam(q: URLSearchParams, key: string): boolean {
  const v = q.get(key);
  return v === '1' || v === 'true';
}

/**
 * GET /api/training-export?project=&model=&harness=&from=&to=&toolErrors=&minTurns=&maxTurns=&reasoning=&tools=&metadata=&toolResultMaxChars=&limit=&format=&obfuscatePaths=&customTerms=&sessionIds=&includeSealedThinking=&dryRun=1&facets=1&candidates=1&card=1
 *
 * Our sessions as supervised fine-tuning data (ticket 4011 item 8) or
 * `agent-traces/v1` CC0 JSONL, every string redacted for secrets, home paths
 * and PII. Streams NDJSON as a download; `dryRun=1` returns counts, redactions,
 * masked previews, suspicious high-entropy findings, byte size and our first
 * example; `facets=1` answers available harnesses and models; `candidates=1`
 * ranks triage candidates; `card=1` generates a CC0 Dataset Card README.
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams;
  const filters = parseTrainingExportQuery(q);
  if ('error' in filters) return NextResponse.json({ error: filters.error }, { status: 400 });

  const db = getDb();
  const resolved = resolveExportScope(db, filters.project);
  if ('error' in resolved) return resolved.error;
  const { scope } = resolved;

  if (q.get('facets') === '1') {
    return NextResponse.json(trainingExportFacets(db, filters.project), NO_STORE);
  }

  if (q.get('candidates') === '1') {
    const candidates = rankExportCandidates(db, {
      project: filters.project,
      harness: filters.harness,
      model: filters.model,
      publicOnly: q.get('publicOnly') === '1',
      limit: filters.limit,
    });
    return NextResponse.json({ candidates }, NO_STORE);
  }

  if (q.get('card') === '1') {
    const res = dryRunTrainingExport(db, filters);
    const card = buildCc0DatasetCard(res.stats, {
      title: scope === 'all' ? 'Agent Traces Dataset' : `${scope} Agent Traces`,
      license: filters.license,
      format: filters.format,
      obfuscatePaths: filters.obfuscatePaths,
      customTermsCount: filters.customTerms?.length,
    });
    return NextResponse.json({ card, stats: res.stats }, NO_STORE);
  }

  if (isTruthyParam(q, 'dryRun')) {
    try {
      return NextResponse.json(dryRunTrainingExport(db, filters), NO_STORE);
    } catch (err) {
      return NextResponse.json({ error: 'Failed to build training export', detail: String(err) }, { status: 500 });
    }
  }

  return streamTrainingExport(db, filters, scope);
}
