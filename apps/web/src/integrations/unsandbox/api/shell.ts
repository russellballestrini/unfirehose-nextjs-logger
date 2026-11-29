import { NextRequest } from 'next/server';
import { getSetting } from '@unturf/unfirehose/db/ingest';
import WebSocket from 'ws';
import { clampInt, isSafeId } from '@/lib/security';
import { authHeaders } from '../auth';

const API_BASE = 'https://api.unsandbox.com';
const WSS_BASE = 'wss://api.unsandbox.com';

// Service IDs start with 'unsb-service-'
const IS_SERVICE_RE = /^unsb-service-/;

// Global map: session_id → WebSocket (lives while listeners are attached)
const shells = new Map<string, WebSocket>();
// Listeners registered by SSE connections
const listeners = new Map<string, Set<(data: string) => void>>();

function getListeners(sessionId: string): Set<(data: string) => void> {
  if (!listeners.has(sessionId)) listeners.set(sessionId, new Set());
  return listeners.get(sessionId)!;
}

function closeIdleShell(sessionId: string): void {
  const remaining = listeners.get(sessionId);
  if (remaining && remaining.size > 0) return;
  const ws = shells.get(sessionId);
  if (!ws) return;
  shells.delete(sessionId);
  try {
    ws.close();
  } catch { /* already closed */ }
}

function detachListener(sessionId: string, fn: (data: string) => void): void {
  const set = listeners.get(sessionId);
  if (!set) return;
  set.delete(fn);
  if (set.size === 0) {
    listeners.delete(sessionId);
    closeIdleShell(sessionId);
  }
}

// Check service state before connecting — returns error string or null if OK
async function checkServiceState(sessionId: string, publicKey: string, secretKey: string): Promise<{ error: string; state: string } | null> {
  if (!IS_SERVICE_RE.test(sessionId)) return null;

  try {
    const hdrs = authHeaders(publicKey, secretKey, 'GET', `/services/${sessionId}`);
    const res = await fetch(`${API_BASE}/services/${sessionId}`, { headers: hdrs, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { error: `Service not found (${res.status})`, state: 'not_found' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc: any = await res.json();
    const state = svc.state ?? svc.status ?? 'unknown';
    if (state === 'running') return null;
    if (state === 'frozen' || state === 'sleeping') {
      return { error: `Service is ${state}. Wake it first.`, state };
    }
    if (state === 'unreachable') {
      return { error: 'Service is unreachable — container failed to start. Check bootstrap logs or redeploy.', state };
    }
    return { error: `Service state: ${state}`, state };
  } catch {
    return null;
  }
}

// Find the session ID for a service
async function resolveSessionId(serviceId: string, publicKey: string, secretKey: string): Promise<string> {
  if (!IS_SERVICE_RE.test(serviceId)) return serviceId;

  try {
    const hdrs = authHeaders(publicKey, secretKey, 'GET', '/sessions');
    const res = await fetch(`${API_BASE}/sessions`, { headers: hdrs, signal: AbortSignal.timeout(10000) });
    if (res.ok) {
      const data = await res.json();
      const sessions = data.sessions ?? data;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const match = sessions.find((s: any) => {
        const sid = s.session_id || s.id;
        return sid === serviceId || sid === `svc:${serviceId}` || s.service_id === serviceId;
      });
      if (match) return match.session_id || match.id;
    }
  } catch { /* fall through */ }

  return serviceId;
}

function connectShell(sessionId: string, publicKey: string, secretKey: string): WebSocket {
  const existing = shells.get(sessionId);
  if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
    return existing;
  }

  const wsPath = `/sessions/${sessionId}/shell`;
  const hdrs = authHeaders(publicKey, secretKey, 'GET', wsPath);
  const ws = new WebSocket(`${WSS_BASE}${wsPath}`, { headers: hdrs });

  shells.set(sessionId, ws);

  ws.on('message', (data: Buffer | string, isBinary: boolean) => {
    const set = listeners.get(sessionId);
    if (!set?.size) return;
    const out = isBinary
      ? JSON.stringify({ type: 'output', data: (data as Buffer).toString('base64') })
      : JSON.stringify({ type: 'control', data: data.toString() });
    set.forEach((fn) => fn(out));
  });

  ws.on('close', () => {
    if (shells.get(sessionId) === ws) shells.delete(sessionId);
    const set = listeners.get(sessionId);
    if (!set?.size) return;
    const msg = JSON.stringify({ type: 'close' });
    set.forEach((fn) => fn(msg));
  });

  ws.on('error', (err: Error) => {
    if (shells.get(sessionId) === ws) shells.delete(sessionId);
    const set = listeners.get(sessionId);
    if (!set?.size) return;
    const msg = JSON.stringify({ type: 'error', data: err.message });
    set.forEach((fn) => fn(msg));
  });

  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'resize', cols: 220, rows: 50 }));
  });

  return ws;
}

// GET /api/unsandbox/shell?session_id=xxx — SSE stream of shell output
export async function GET(request: NextRequest) {
  const sessionId = request.nextUrl.searchParams.get('session_id');
  if (!isSafeId(sessionId)) {
    return Response.json({ error: 'session_id required' }, { status: 400 });
  }

  const publicKey = getSetting('unsandbox_public_key');
  const secretKey = getSetting('unsandbox_secret_key');
  if (!publicKey || !secretKey) {
    return Response.json({ error: 'No unsandbox keys configured' }, { status: 400 });
  }

  const encoder = new TextEncoder();
  let alive = true;
  let cleaned = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let recheckTimer: ReturnType<typeof setInterval> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let attachedSend: ((data: string) => void) | null = null;
  let attachedResolvedId: string | null = null;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    alive = false;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
    if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
    if (attachedSend) {
      const fn = attachedSend;
      attachedSend = null;
      detachListener(sessionId, fn);
      if (attachedResolvedId && attachedResolvedId !== sessionId) {
        detachListener(attachedResolvedId, fn);
      }
    }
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
          controller.enqueue(encoder.encode(`data: ${data}\n\n`));
        } catch {
          cleanup();
        }
      };

      const stateErr = await checkServiceState(sessionId, publicKey, secretKey);
      if (!alive) return;
      if (stateErr) {
        send(JSON.stringify({ type: 'service_state', data: stateErr.error, state: stateErr.state }));
        pingTimer = setInterval(() => {
          if (!alive) { cleanup(); return; }
          try { controller.enqueue(encoder.encode(': ping\n\n')); } catch { cleanup(); }
        }, 5000);
        recheckTimer = setInterval(async () => {
          if (!alive) { cleanup(); return; }
          const recheck = await checkServiceState(sessionId, publicKey, secretKey);
          if (!recheck && alive) {
            send(JSON.stringify({ type: 'service_state', data: 'Service is now running', state: 'running' }));
            cleanup();
          }
        }, 10000);
        return;
      }

      const resolvedId = await resolveSessionId(sessionId, publicKey, secretKey);
      if (!alive) return;

      attachedSend = send;
      attachedResolvedId = resolvedId;

      getListeners(sessionId).add(send);
      if (resolvedId !== sessionId) {
        getListeners(resolvedId).add(send);
      }

      let ws: WebSocket;
      try {
        ws = connectShell(resolvedId, publicKey, secretKey);
      } catch (err) {
        send(JSON.stringify({ type: 'error', data: String(err) }));
        cleanup();
        return;
      }

      const wakePrompt = () => {
        if (!alive) return;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(Buffer.from('\r'));
        } else {
          ws.once('open', () => {
            if (alive) setTimeout(() => { if (alive && ws.readyState === WebSocket.OPEN) ws.send(Buffer.from('\r')); }, 150);
          });
        }
      };
      wakeTimer = setTimeout(wakePrompt, 300);

      pingTimer = setInterval(() => {
        if (!alive) { cleanup(); return; }
        try { controller.enqueue(encoder.encode(': ping\n\n')); } catch { cleanup(); }
      }, 15000);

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

const SPECIAL_MAP: Record<string, string> = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', BSpace: '\x7f', DC: '\x1b[3~',
  Up: '\x1b[A', Down: '\x1b[B', Left: '\x1b[D', Right: '\x1b[C',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
  'C-c': '\x03', 'C-d': '\x04', 'C-z': '\x1a', 'C-l': '\x0c', 'C-a': '\x01',
  'C-e': '\x05', 'C-k': '\x0b', 'C-u': '\x15', 'C-w': '\x17', 'C-r': '\x12',
  'C-p': '\x10', 'C-n': '\x0e', 'C-b': '\x02', 'C-f': '\x06',
};

// POST /api/unsandbox/shell — send keys or resize
export async function POST(request: NextRequest) {
  const publicKey = getSetting('unsandbox_public_key');
  const secretKey = getSetting('unsandbox_secret_key');
  if (!publicKey || !secretKey) {
    return Response.json({ error: 'No unsandbox keys configured' }, { status: 400 });
  }

  const body = await request.json();
  const { session_id, keys, special, action, cols, rows } = body;

  if (!isSafeId(session_id)) {
    return Response.json({ error: 'session_id required' }, { status: 400 });
  }

  const resolvedId = IS_SERVICE_RE.test(session_id)
    ? await resolveSessionId(session_id, publicKey, secretKey)
    : session_id;

  const ws = connectShell(resolvedId, publicKey, secretKey);

  if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
    return Response.json({ error: 'shell not connected' }, { status: 503 });
  }

  const waitOpen = (): Promise<void> => {
    if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 5000);
      ws.once('open', () => { clearTimeout(t); resolve(); });
      ws.once('error', (e: Error) => { clearTimeout(t); reject(e); });
    });
  };

  try {
    await waitOpen();
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 503 });
  }

  if (action === 'resize') {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isFinite(cols) || !Number.isFinite(rows)) {
      return Response.json({ error: 'cols and rows required' }, { status: 400 });
    }
    ws.send(JSON.stringify({
      type: 'resize',
      cols: clampInt(cols, 80, 40, 500),
      rows: clampInt(rows, 24, 10, 200),
    }));
    return Response.json({ ok: true });
  }

  if (special && typeof special === 'string') {
    if (!Object.hasOwn(SPECIAL_MAP, special)) {
      return Response.json({ error: 'key not allowed' }, { status: 400 });
    }
    ws.send(Buffer.from(SPECIAL_MAP[special], 'binary'));
  } else if (keys && typeof keys === 'string') {
    if (keys.length > 4096) return Response.json({ error: 'input too long' }, { status: 400 });
    ws.send(Buffer.from(keys, 'utf-8'));
  } else {
    return Response.json({ error: 'keys, special, or action required' }, { status: 400 });
  }

  return Response.json({ ok: true });
}

export async function HEAD(request: NextRequest) {
  void request;
  return Response.json({ ok: true });
}
