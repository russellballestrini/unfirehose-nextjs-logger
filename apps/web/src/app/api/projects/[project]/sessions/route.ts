import { readFile, readdir } from 'fs/promises';
import path from 'path';
import { claudePaths } from '@unturf/unfirehose/claude-paths';
import { harnessFor } from '@unturf/unfirehose/session-paths';
import { resolveProjectPath } from '@unturf/unfirehose/project-name';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@unturf/unfirehose/db/schema';
import type { SessionsIndex } from '@unturf/unfirehose/types';
import { storedProjectSessions } from '@unturf/unfirehose/db/session-messages';
import { isSafePathSegment } from '@/lib/sql-filters';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ project: string }> }
) {
  const { project } = await params;
  if (!isSafePathSegment(project)) {
    return NextResponse.json({ error: 'Invalid project' }, { status: 400 });
  }
  const { adapter, slug } = harnessFor(project);
  const isClaude = adapter.name === 'claude-code';

  try {
    let index: SessionsIndex;
    if (adapter.stored) {
      // A harness in a format of its own (Codex, Gemini CLI, Continue) has
      // no directory of session files; its sessions are the rows ingest stored.
      index = {
        originalPath: (await resolveProjectPath(project)) ?? undefined,
        entries: storedProjectSessions(getDb(), project),
      } as SessionsIndex;
    } else try {
      // Only claude-code maintains a sessions-index.json file; skip for native harnesses.
      if (!isClaude) throw new Error('no index for native harnesses');
      const raw = await readFile(claudePaths.sessionsIndex(project), 'utf-8');
      index = JSON.parse(raw);
      // Backfill originalPath if missing from index
      if (!index.originalPath) {
        index.originalPath = (await resolveProjectPath(project)) ?? undefined;
      }
    } catch {
      // No index — build from JSONL filenames + enrich from DB
      // For non-claude harnesses, derive the project dir from the adapter.
      const projectDir = isClaude
        ? claudePaths.projectDir(project)
        : path.dirname(adapter.sessionFile(slug, 'dummy'));
      const files = await readdir(projectDir).catch(() => [] as string[]);
      const jsonlFiles = files.filter((f) => f.endsWith('.jsonl'));
      const sessionIds = jsonlFiles.map((f) => f.replace('.jsonl', ''));

      const db = getDb();
      const dbSessions = sessionIds.length > 0
        ? db.prepare(
            `SELECT s.session_uuid, s.git_branch, s.first_prompt, s.last_message_at,
                    COUNT(m.id) as message_count
             FROM sessions s
             LEFT JOIN messages m ON m.session_id = s.id
             WHERE s.session_uuid IN (${sessionIds.map(() => '?').join(',')})
             GROUP BY s.session_uuid`
          ).all(...sessionIds) as Array<{
            session_uuid: string; git_branch: string | null;
            first_prompt: string | null; last_message_at: string | null;
            message_count: number;
          }>
        : [];
      const dbMap = new Map(dbSessions.map(r => [r.session_uuid, r]));

      // Try to resolve the original filesystem path from the project name
      const derivedPath = (await resolveProjectPath(project)) ?? undefined;

      index = {
        originalPath: derivedPath,
        entries: sessionIds.map((id) => {
          const row = dbMap.get(id);
          return {
            sessionId: id,
            messageCount: row?.message_count ?? 0,
            gitBranch: row?.git_branch ?? undefined,
            firstPrompt: row?.first_prompt ?? undefined,
            modified: row?.last_message_at ?? undefined,
          };
        }),
      };
    }

    const url = new URL(request.url);
    const sort = url.searchParams.get('sort') ?? 'modified';
    const order = url.searchParams.get('order') ?? 'desc';

    const sorted = [...index.entries].sort((a, b) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const aVal = String((a as any)[sort] ?? '');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bVal = String((b as any)[sort] ?? '');
      return order === 'desc' ? bVal.localeCompare(aVal) : aVal.localeCompare(bVal);
    });

    // Augment with display names from DB
    const db = getDb();
    const uuids = sorted.map(s => s.sessionId);
    const displayNames: Record<string, string> = {};
    if (uuids.length > 0) {
      const rows = db.prepare(
        `SELECT session_uuid, display_name FROM sessions WHERE session_uuid IN (${uuids.map(() => '?').join(',')})`
      ).all(...uuids) as Array<{ session_uuid: string; display_name: string | null }>;
      for (const row of rows) {
        if (row.display_name) displayNames[row.session_uuid] = row.display_name;
      }
    }

    // Provenance verdict per session, as ingest recorded it. Absent for a
    // session ingest has not reached; the session page recomputes live.
    const chains: Record<string, { state: string; breaks: number; firstBreak: number | null; anchor: string | null }> = {};
    if (uuids.length > 0) {
      const rows = db.prepare(
        `SELECT session_uuid, state, breaks, first_break, anchor_state FROM session_chain
          WHERE session_uuid IN (${uuids.map(() => '?').join(',')})`
      ).all(...uuids) as Array<{ session_uuid: string; state: string; breaks: number; first_break: number | null; anchor_state: string | null }>;
      for (const row of rows) {
        chains[row.session_uuid] = { state: row.state, breaks: row.breaks, firstBreak: row.first_break, anchor: row.anchor_state };
      }
    }

    return NextResponse.json({
      project,
      originalPath: index.originalPath,
      sessions: sorted.map(s => ({
        ...s,
        displayName: displayNames[s.sessionId] ?? null,
        chain: chains[s.sessionId] ?? null,
      })),
    });
  } catch (err) {
    return NextResponse.json(
      { error: 'Failed to list sessions', detail: String(err) },
      { status: 500 }
    );
  }
}
