import { NextRequest, NextResponse } from 'next/server';
import {
  listMemoryCollections,
  readMemoryFiles,
  saveMemoryFile,
  backupProjectMemories,
  backupAllMemories,
  bundleMemoriesMarkdown,
  type MemoryScope,
} from '@/lib/memories';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function parseScope(raw: unknown): MemoryScope | null {
  return raw === 'claude' || raw === 'uncloseai' || raw === 'codex' || raw === 'gemini' || raw === 'house'
    ? raw
    : null;
}

export async function GET(request: NextRequest) {
  const sp = new URL(request.url).searchParams;
  const scope = parseScope(sp.get('scope'));
  const name = sp.get('name');
  const download = sp.get('download') === '1';

  if (!scope && !name) {
    return NextResponse.json(listMemoryCollections());
  }
  if (!scope || !name) {
    return NextResponse.json({ error: 'scope (claude|house) and name are required' }, { status: 400 });
  }

  try {
    const files = readMemoryFiles(scope, name);
    if (download) {
      const md = bundleMemoriesMarkdown(name, files);
      const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
      return new Response(md, {
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safe}-memories.md"`,
          'Cache-Control': 'no-cache',
        },
      });
    }
    return NextResponse.json({ scope, name, files });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const action = body?.action;

    if (action === 'backup-all') {
      return NextResponse.json({ ok: true, ...backupAllMemories() });
    }

    if (action === 'backup') {
      if (typeof body?.project !== 'string' || !body.project) {
        return NextResponse.json({ error: 'project required' }, { status: 400 });
      }
      const houseName = typeof body?.house === 'string' && body.house.trim() ? body.house.trim() : undefined;
      const scope = parseScope(body?.scope) ?? 'claude';
      if (scope === 'house') {
        return NextResponse.json({ error: 'cannot back up a house into itself' }, { status: 400 });
      }
      return NextResponse.json({ ok: true, ...backupProjectMemories(body.project, houseName, undefined, scope) });
    }

    if (action === 'save') {
      const scope = parseScope(body?.scope);
      if (!scope || typeof body?.name !== 'string' || typeof body?.file !== 'string' || typeof body?.content !== 'string') {
        return NextResponse.json({ error: 'scope, name, file, and content required' }, { status: 400 });
      }
      const saved = saveMemoryFile(scope, body.name, body.file, body.content);
      return NextResponse.json({ ok: true, file: saved });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}
