import { NextRequest } from 'next/server';
import { execFile } from 'child_process';
import { getDb } from '@unturf/unfirehose/db/schema';
import { clampInt, isSafeTmuxName, isValidHost, shellQuote } from '@/lib/security';

const ALLOWED_SPECIAL_KEYS = new Set(
  'Enter Escape Tab BSpace DC Up Down Left Right Home End PageUp PageDown C-c C-d C-z C-l C-a C-e C-k C-u C-w C-r C-p C-n C-b C-f'.split(' '),
);

function runTmux(
  tmuxArgs: string[],
  host: string | undefined,
  opts: { timeout: number; maxBuffer?: number },
): Promise<string> {
  const isLocal = !host || host === 'localhost';
  if (!isLocal && !isValidHost(host)) {
    return Promise.reject(new Error('Invalid hostname'));
  }
  const cmd = isLocal ? 'tmux' : 'ssh';
  const args = isLocal
    ? tmuxArgs
    : [
        '-o', 'ConnectTimeout=5',
        '-o', 'StrictHostKeyChecking=accept-new',
        '--',
        host!,
        `tmux ${tmuxArgs.map(shellQuote).join(' ')}`,
      ];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function capturePane(session: string, window?: string, host?: string): Promise<string> {
  const target = window ? `${session}:${window}` : session;
  const isLocal = !host || host === 'localhost';
  return runTmux(['capture-pane', '-p', '-t', target, '-e'], host, {
    timeout: isLocal ? 1000 : 10000,
    maxBuffer: 1024 * 256,
  });
}

async function listSessions(host?: string): Promise<string[]> {
  const stdout = await runTmux(['list-sessions', '-F', '#{session_name}'], host, {
    timeout: host && host !== 'localhost' ? 10000 : 3000,
  });
  return stdout.trim().split('\n').filter(Boolean);
}

async function listWindows(
  session: string,
  host?: string,
): Promise<{ index: string; name: string; active: boolean }[]> {
  const stdout = await runTmux(
    ['list-windows', '-t', session, '-F', '#{window_index}:#{window_name}:#{window_active}'],
    host,
    { timeout: host && host !== 'localhost' ? 10000 : 3000 },
  );
  return stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [index, name, active] = line.split(':');
    return { index, name, active: active === '1' };
  });
}

function loadDeployments() {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const deployments: Record<string, { todos: { id: number; uuid: string | null }[]; status: string; startedAt: string | null }> = {};
  try {
    const db = getDb();
    const rows = db.prepare(
      'SELECT tmux_session, todo_ids, status, started_at FROM agent_deployments ORDER BY started_at DESC',
    ).all() as any[];
    const allTodoIds = new Set<number>();
    for (const r of rows) {
      for (const id of JSON.parse(r.todo_ids || '[]')) allTodoIds.add(id);
    }
    const uuidMap = new Map<number, string | null>();
    if (allTodoIds.size > 0) {
      const placeholders = [...allTodoIds].map(() => '?').join(',');
      const uuidRows = db.prepare(`SELECT id, uuid FROM todos WHERE id IN (${placeholders})`).all(...allTodoIds) as any[];
      for (const u of uuidRows) uuidMap.set(u.id, u.uuid);
    }
    for (const r of rows) {
      if (!deployments[r.tmux_session]) {
        const ids: number[] = JSON.parse(r.todo_ids || '[]');
        deployments[r.tmux_session] = {
          todos: ids.map((id) => ({ id, uuid: uuidMap.get(id) ?? null })),
          status: r.status,
          startedAt: r.started_at,
        };
      }
    }
  } catch { /* non-fatal */ }
  return deployments;
}

// GET /api/tmux/stream?session=xxx&window=yyy — SSE stream of pane content
// GET /api/tmux/stream — list sessions
// GET /api/tmux/stream?session=xxx&windows=1 — list windows
export async function GET(request: NextRequest) {
  const session = request.nextUrl.searchParams.get('session');
  const window = request.nextUrl.searchParams.get('window') ?? undefined;
  const wantWindows = request.nextUrl.searchParams.get('windows');
  const host = request.nextUrl.searchParams.get('host') ?? undefined;

  if (host && host !== 'localhost' && !isValidHost(host)) {
    return Response.json({ sessions: [], error: 'invalid host' }, { status: 400 });
  }

  // List sessions
  if (!session) {
    try {
      const sessions = await listSessions(host);
      return Response.json({ sessions, deployments: loadDeployments() });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const msg = String((err as { stderr?: string } | null)?.stderr ?? err ?? '');
      if (code === 'ENOENT' || /tmux:.*not found|command not found/i.test(msg)) {
        return Response.json({ sessions: [], tmuxMissing: true, error: 'Please install tmux to use this feature.' });
      }
      return Response.json({ sessions: [], error: 'tmux not running' });
    }
  }

  if (!isSafeTmuxName(session)) {
    return Response.json({ error: 'invalid session name' }, { status: 400 });
  }
  if (window !== undefined && !isSafeTmuxName(window)) {
    return Response.json({ error: 'invalid window name' }, { status: 400 });
  }

  // List windows
  if (wantWindows) {
    try {
      const windows = await listWindows(session, host);
      return Response.json({ windows });
    } catch {
      return Response.json({ windows: [], error: 'session not found' });
    }
  }

  // SSE stream
  const encoder = new TextEncoder();
  let alive = true;
  let lastContent = '';
  let interval: ReturnType<typeof setInterval> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanup = () => {
    alive = false;
    if (interval) { clearInterval(interval); interval = null; }
    if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    if (streamController) {
      const ctrl = streamController;
      streamController = null;
      try { ctrl.close(); } catch { /* already closed */ }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      streamController = controller;
      request.signal?.addEventListener('abort', cleanup, { once: true });

      const send = (data: string) => {
        if (!alive) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch { cleanup(); }
      };

      // Initial capture
      try {
        const content = await capturePane(session, window, host);
        lastContent = content;
        send(content);
      } catch (err) {
        send(`Error: ${String(err)}`);
        cleanup();
        return;
      }

      if (!alive) return;

      // Poll — local at 33ms (~30fps), remote at 300ms
      const isLocal = !host || host === 'localhost';
      const pollMs = isLocal ? 33 : 300;
      let polling = false;
      interval = setInterval(async () => {
        if (!alive) { cleanup(); return; }
        if (polling) return;
        polling = true;
        try {
          const content = await capturePane(session, window, host);
          if (alive && content !== lastContent) {
            lastContent = content;
            send(content);
          }
        } catch (err) {
          send(`Error: ${String(err)}`);
          cleanup();
        } finally {
          polling = false;
        }
      }, pollMs);

      // Clean up after 30 minutes max
      maxTimer = setTimeout(cleanup, 30 * 60 * 1000);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}

// POST /api/tmux/stream — send keys to a tmux session
async function sendKeys(target: string, keys: string, host?: string): Promise<void> {
  await runTmux(['send-keys', '-t', target, '-l', '--', keys], host, {
    timeout: host && host !== 'localhost' ? 10000 : 3000,
  });
}

async function resizeWindow(target: string, cols: number, rows: number, host?: string): Promise<void> {
  try {
    await runTmux(['resize-window', '-t', target, '-x', String(cols), '-y', String(rows)], host, {
      timeout: host && host !== 'localhost' ? 10000 : 3000,
    });
  } catch { /* best-effort */ }
}

async function sendSpecialKey(target: string, key: string, host?: string): Promise<void> {
  await runTmux(['send-keys', '-t', target, key], host, {
    timeout: host && host !== 'localhost' ? 10000 : 3000,
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { session, keys, special, host, window: win, action, cols, rows } = body;
    if (!session || typeof session !== 'string') {
      return Response.json({ error: 'session required' }, { status: 400 });
    }
    if (!isSafeTmuxName(session)) {
      return Response.json({ error: 'invalid session name' }, { status: 400 });
    }
    if (win !== undefined && win !== null && win !== '' && !isSafeTmuxName(win)) {
      return Response.json({ error: 'invalid window name' }, { status: 400 });
    }
    if (host && host !== 'localhost' && !isValidHost(host)) {
      return Response.json({ error: 'invalid host' }, { status: 400 });
    }

    const target = win ? `${session}:${win}` : session;

    if (action === 'resize') {
      if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isFinite(cols) || !Number.isFinite(rows)) {
        return Response.json({ error: 'cols and rows required' }, { status: 400 });
      }
      await resizeWindow(target, clampInt(cols, 80, 40, 500), clampInt(rows, 24, 10, 200), host);
      return Response.json({ ok: true });
    }

    if (special && typeof special === 'string') {
      if (!ALLOWED_SPECIAL_KEYS.has(special)) {
        return Response.json({ error: 'key not allowed' }, { status: 400 });
      }
      await sendSpecialKey(target, special, host);
    } else if (keys && typeof keys === 'string') {
      if (keys.length > 4096) {
        return Response.json({ error: 'input too long' }, { status: 400 });
      }
      await sendKeys(target, keys, host);
    } else {
      return Response.json({ error: 'keys or special required' }, { status: 400 });
    }

    try {
      const content = await capturePane(session, win, host);
      return Response.json({ ok: true, content });
    } catch {
      return Response.json({ ok: true });
    }
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 500 });
  }
}
