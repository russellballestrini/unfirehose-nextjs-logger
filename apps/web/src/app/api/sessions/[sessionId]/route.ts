import { harnessFor } from '@unturf/unfirehose/session-paths';
import { streamJsonl } from '@unturf/unfirehose/jsonl-reader';
import { NextRequest, NextResponse } from 'next/server';
import { stat } from 'fs/promises';
import { getDb } from '@unturf/unfirehose/db/schema';
import { storedSessionMessages } from '@unturf/unfirehose/db/session-messages';
import { clampInt, isSafePathSegment, sessionProjectError } from '@/lib/sql-filters';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Stream or collect a session's messages as canonical unfirehose/1.0 entries.
 * The harness adapter resolves the on-disk JSONL path and normalizes the source
 * shape (claude-code, uncloseai-cli, etc.) into unfirehose/1.0 before emit.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const { sessionId } = await params;
  const sp = new URL(request.url).searchParams;
  const project = sp.get('project');
  const typesParam = sp.get('types');
  const isStream = sp.get('stream') === 'true';
  const offset = clampInt(sp.get('offset'), 0, 0, 1_000_000);
  const limit = clampInt(sp.get('limit'), 500, 1, 20_000);

  const projectErr = sessionProjectError(project, 'project query param required');
  if (projectErr) return NextResponse.json({ error: projectErr }, { status: 400 });
  if (!isSafePathSegment(sessionId)) {
    return NextResponse.json({ error: 'Invalid sessionId' }, { status: 400 });
  }

  const { adapter, slug } = harnessFor(project!);
  // A harness in a format of its own (Codex, Gemini CLI, Continue) has no
  // session file to stream; its session is the rows ingest stored.
  const filePath = adapter.stored ? null : adapter.sessionFile(slug, sessionId);

  if (filePath) {
    try {
      await stat(filePath);
    } catch {
      return NextResponse.json(
        { error: 'Session file not found', harness: adapter.name },
        { status: 404 }
      );
    }
  } else if (!(getDb().prepare('SELECT 1 FROM sessions WHERE session_uuid = ?').get(sessionId))) {
    return NextResponse.json(
      { error: 'Session not found', harness: adapter.name },
      { status: 404 }
    );
  }

  // `types` filter operates on the canonical role: user, assistant, system, tool.
  // Default: all roles. Front-end can pass e.g. types=user,assistant.
  const roleFilter = typesParam
    ? new Set(typesParam.split(',').map((t) => t.trim()).filter(Boolean))
    : null;

  async function* source(): AsyncGenerator<any> {
    if (!filePath) {
      yield* storedSessionMessages(getDb(), sessionId);
      return;
    }
    for await (const raw of streamJsonl<any>(filePath)) {
      const msg = adapter.normalize(raw);
      if (msg) yield msg;
    }
  }

  async function* normalized(maxItems: number): AsyncGenerator<any> {
    // Raw lines — no type filter at reader level (the filter must run after normalize).
    let matched = 0;
    let emitted = 0;
    for await (const msg of source()) {
      if (roleFilter && !roleFilter.has(msg.role)) continue;
      matched++;
      if (matched <= offset) continue;
      yield msg;
      emitted++;
      if (emitted >= maxItems) break;
    }
  }

  if (isStream) {
    const encoder = new TextEncoder();
    const gen = normalized(limit);
    const readable = new ReadableStream({
      async pull(controller) {
        const { done, value } = await gen.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(JSON.stringify(value) + '\n'));
      },
      cancel() {
        gen.return(undefined);
      },
    });
    return new Response(readable, {
      headers: {
        'Content-Type': 'application/x-ndjson',
        'Transfer-Encoding': 'chunked',
        'Cache-Control': 'no-cache',
      },
    });
  }

  // Peek one extra item so the viewer knows whether more messages follow
  // without scanning the rest of a huge transcript.
  const entries: any[] = [];
  for await (const msg of normalized(limit + 1)) entries.push(msg);
  const hasMore = entries.length > limit;
  if (hasMore) entries.pop();
  return NextResponse.json({ entries, count: entries.length, offset, limit, hasMore });
}
