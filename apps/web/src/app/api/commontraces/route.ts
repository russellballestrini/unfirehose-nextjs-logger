import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@unturf/unfirehose/db/schema';
import type { TrainingExportFilters } from '@unturf/unfirehose/training-export';
import {
  deleteFromCommonTraces,
  disconnectCommonTraces,
  getCommonTracesStatus,
  pollDeviceLogin,
  prepareCommonTraces,
  recordCommonTracesUpload,
  removeCommonTracesUpload,
  resolveCommonTracesCredentials,
  saveCommonTracesSettings,
  startDeviceLogin,
  uploadToCommonTraces,
  type CommonTracesOutcome,
} from '@/lib/commontraces';

const NO_STORE = { headers: { 'Cache-Control': 'no-store' } };
const MAX_UPLOAD_BATCH = 25;
const VALID_OUTCOMES = new Set<CommonTracesOutcome>(['success', 'partial', 'failed', 'unsure']);

function buildFiltersFromBody(body: Record<string, unknown>, defaultObfuscatePaths: boolean): TrainingExportFilters {
  const sessionIds: string[] = [];
  if (typeof body.sessionId === 'string' && body.sessionId.trim()) {
    sessionIds.push(body.sessionId.trim());
  }
  if (Array.isArray(body.sessionIds)) {
    for (const id of body.sessionIds) {
      if (typeof id === 'string' && id.trim()) sessionIds.push(id.trim());
    }
  }
  const customTerms = Array.isArray(body.customTerms)
    ? body.customTerms.map((t) => String(t).trim()).filter(Boolean)
    : typeof body.customTerms === 'string'
      ? body.customTerms.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

  return {
    format: 'sft',
    project: typeof body.project === 'string' && body.project.trim() ? body.project.trim() : undefined,
    model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
    harness: typeof body.harness === 'string' && body.harness.trim() ? body.harness.trim() : undefined,
    from: typeof body.from === 'string' && body.from.trim() ? body.from.trim() : undefined,
    to: typeof body.to === 'string' && body.to.trim() ? body.to.trim() : undefined,
    toolErrors:
      body.toolErrors === 'keep' || body.toolErrors === 'turn' || body.toolErrors === 'session'
        ? body.toolErrors
        : 'turn',
    minTurns: typeof body.minTurns === 'number' && body.minTurns > 0 ? body.minTurns : undefined,
    maxTurns: typeof body.maxTurns === 'number' && body.maxTurns > 0 ? body.maxTurns : undefined,
    reasoning: Boolean(body.reasoning),
    tools: body.tools !== false,
    metadata: true,
    obfuscatePaths: body.obfuscatePaths !== undefined ? Boolean(body.obfuscatePaths) : defaultObfuscatePaths,
    includeSealedThinking: Boolean(body.includeSealedThinking),
    customTerms: customTerms.length > 0 ? customTerms : undefined,
    sessionIds: sessionIds.length > 0 ? sessionIds : undefined,
    limit: typeof body.limit === 'number' && body.limit > 0 ? Math.min(body.limit, MAX_UPLOAD_BATCH) : MAX_UPLOAD_BATCH,
  };
}

/**
 * GET /api/commontraces — connection status (never exposes raw tokens).
 */
export async function GET() {
  return NextResponse.json(getCommonTracesStatus(), NO_STORE);
}

/**
 * POST /api/commontraces — device login, settings, local sanitize preview, and direct upload.
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const action = String(body.action ?? '');

  try {
    if (action === 'device-start') {
      const site = typeof body.site === 'string' ? body.site : getCommonTracesStatus().site;
      const started = await startDeviceLogin(site);
      return NextResponse.json(started, NO_STORE);
    }

    if (action === 'device-poll') {
      const deviceCode = typeof body.device_code === 'string' ? body.device_code.trim() : '';
      if (!deviceCode) return NextResponse.json({ error: 'device_code required' }, { status: 400 });
      const site = typeof body.site === 'string' ? body.site : getCommonTracesStatus().site;
      const polled = await pollDeviceLogin(site, deviceCode);
      return NextResponse.json({ ...polled, statusInfo: getCommonTracesStatus() }, NO_STORE);
    }

    if (action === 'save-settings') {
      const status = saveCommonTracesSettings({
        apiToken: typeof body.apiToken === 'string' ? body.apiToken : undefined,
        site: typeof body.site === 'string' ? body.site : undefined,
        defaultObfuscatePaths: typeof body.defaultObfuscatePaths === 'boolean' ? body.defaultObfuscatePaths : undefined,
      });
      return NextResponse.json({ ok: true, ...status }, NO_STORE);
    }

    if (action === 'delete') {
      const creds = resolveCommonTracesCredentials();
      if (!creds) {
        return NextResponse.json(
          { error: 'CommonTraces is not connected. Sign in or add an API token in Settings → API Keys.' },
          { status: 401 },
        );
      }
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return NextResponse.json({ error: 'Trace id required' }, { status: 400 });
      const deleted = await deleteFromCommonTraces({ site: creds.site, token: creds.token, id });
      const uploads = removeCommonTracesUpload(deleted.id);
      return NextResponse.json({ ok: true, ...deleted, uploads }, NO_STORE);
    }

    if (action === 'disconnect') {
      const status = disconnectCommonTraces();
      return NextResponse.json({ ok: true, ...status }, NO_STORE);
    }

    if (action === 'preview') {
      const status = getCommonTracesStatus();
      const filters = buildFiltersFromBody(body, status.defaultObfuscatePaths);
      const { dryRun, traces } = prepareCommonTraces(getDb(), filters);
      return NextResponse.json(
        {
          stats: dryRun.stats,
          bytes: traces.reduce((s, t) => s + t.bytes, 0),
          redactionPreviews: dryRun.redactionPreviews,
          suspiciousFindings: dryRun.suspiciousFindings,
          traces: traces.map((t) => ({
            sessionId: t.sessionId,
            title: t.title,
            bytes: t.bytes,
            turns: t.turns,
            messages: t.messages,
          })),
        },
        NO_STORE,
      );
    }

    if (action === 'upload') {
      const creds = resolveCommonTracesCredentials();
      if (!creds) {
        return NextResponse.json(
          { error: 'CommonTraces is not connected. Sign in or add an API token in Settings → API Keys.' },
          { status: 401 },
        );
      }
      const status = getCommonTracesStatus();
      const filters = buildFiltersFromBody(body, status.defaultObfuscatePaths);
      const { dryRun, traces } = prepareCommonTraces(getDb(), filters);
      if (traces.length === 0) {
        return NextResponse.json({ error: 'No matching sessions to upload after filtering.' }, { status: 400 });
      }

      const customTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : null;
      const notes = typeof body.notes === 'string' ? body.notes : '';
      const outcome: CommonTracesOutcome = VALID_OUTCOMES.has(body.outcome as CommonTracesOutcome)
        ? (body.outcome as CommonTracesOutcome)
        : 'unsure';
      const publish = Boolean(body.publish);

      const uploaded: Array<{
        sessionId: string;
        title: string;
        id: string;
        reviewUrl: string;
        publicUrl?: string;
      }> = [];
      const errors: Array<{ sessionId: string; error: string }> = [];

      for (const trace of traces.slice(0, MAX_UPLOAD_BATCH)) {
        const title = traces.length === 1 && customTitle ? customTitle : trace.title;
        try {
          const res = await uploadToCommonTraces({
            site: creds.site,
            token: creds.token,
            content: trace.jsonl,
            title,
            notes,
            outcome,
            publish,
          });
          if (res.id) {
            recordCommonTracesUpload({
              id: res.id,
              sessionId: trace.sessionId,
              title,
              reviewUrl: res.reviewUrl,
              publicUrl: res.publicUrl,
              uploadedAt: new Date().toISOString(),
            });
          }
          uploaded.push({
            sessionId: trace.sessionId,
            title,
            id: res.id,
            reviewUrl: res.reviewUrl,
            publicUrl: res.publicUrl,
          });
        } catch (err) {
          errors.push({
            sessionId: trace.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return NextResponse.json(
        {
          ok: uploaded.length > 0 && errors.length === 0,
          uploaded,
          errors,
          stats: dryRun.stats,
          suspiciousCount: dryRun.suspiciousFindings.length,
        },
        { status: uploaded.length > 0 ? 200 : 502, headers: NO_STORE.headers },
      );
    }

    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400, headers: NO_STORE.headers },
    );
  }
}
