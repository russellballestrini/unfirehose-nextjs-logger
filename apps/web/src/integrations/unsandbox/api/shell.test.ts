import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Typing into a container's shell from a browser.
 *
 * Every keystroke on our terminal page becomes one of these, and what goes
 * down the socket is raw bytes to a root shell inside a container. So the
 * boundary is the point: a session id is matched against a pattern before
 * it reaches a URL, a special key must be one of a fixed set rather than
 * an arbitrary escape sequence, and a paste is bounded.
 *
 * The socket is mocked. Key material is fabricated.
 */

const settings: Record<string, string> = {};
vi.mock('@unturf/unfirehose/db/ingest', () => ({ getSetting: (k: string) => settings[k] ?? null }));

/** What the route sent down the socket, in order. */
let frames: Array<string | Buffer>;
let readyState: number;
let sockets: FakeSocket[] = [];

class FakeSocket {
  static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
  readyState = readyState;
  closed = false;
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor() { sockets.push(this); }
  send(data: string | Buffer) { frames.push(data); }
  once(ev: string, cb: (e?: unknown) => void) { if (ev === 'open' && this.readyState === 1) cb(); }
  on(ev: string, cb: (...args: unknown[]) => void) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, []);
    this.handlers.get(ev)!.push(cb);
  }
  emit(ev: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(ev) ?? []) cb(...args);
  }
  close() { this.closed = true; this.readyState = FakeSocket.CLOSED; }
  removeAllListeners() {}
}
vi.mock('ws', () => ({ default: Object.assign(FakeSocket, { OPEN: 1, CONNECTING: 0, CLOSED: 3 }) }));

const { GET, POST, HEAD } = await import('./shell');

let fetched: string[];
let sessions: unknown[];

beforeEach(() => {
  frames = []; fetched = []; readyState = 1; sockets = [];
  sessions = [];
  for (const k of Object.keys(settings)) delete settings[k];
  settings.unsandbox_public_key = 'pk_test';
  settings.unsandbox_secret_key = 'sk_test';
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(url.replace('https://api.unsandbox.com', ''));
    return { ok: true, status: 200, json: async () => ({ sessions }) };
  });
});
afterEach(() => vi.unstubAllGlobals());

const post = (body: unknown) => POST({ json: async () => body } as never);
const sent = () => frames.map(f => (Buffer.isBuffer(f) ? f.toString('binary') : f));

describe('POST /api/unsandbox/shell', () => {
  it('refuses before a key is configured', async () => {
    delete settings.unsandbox_secret_key;
    expect((await post({ session_id: 'abc', keys: 'ls' })).status).toBe(400);
  });

  it('refuses a session id that is not one', async () => {
    // It goes into a URL and a signed path. Anything with a slash or a
    // space in it is not a session, whatever else it might be.
    for (const session_id of ['', '../../sessions', 'a b', 'a/b', 42]) {
      expect((await post({ session_id, keys: 'ls' })).status).toBe(400);
    }
    expect(frames).toEqual([]);
  });

  it('sends typed characters as utf-8 bytes', async () => {
    expect(await (await post({ session_id: 'sess1', keys: 'ls -la' })).json()).toEqual({ ok: true });
    expect(sent()).toEqual(['ls -la']);
  });

  it('bounds a paste rather than pushing it all at a shell', async () => {
    // A stray paste of a whole file is otherwise one frame the container
    // has to consume before anything else is read.
    const res = await post({ session_id: 'sess1', keys: 'x'.repeat(5000) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('input too long');
    expect(frames).toEqual([]);
  });

  it('turns a named key into its escape sequence', async () => {
    await post({ session_id: 'sess1', special: 'C-c' });
    await post({ session_id: 'sess1', special: 'Up' });
    expect(sent()).toEqual(['\x03', '\x1b[A']);
  });

  it('refuses a key that is not on the list', async () => {
    // The alternative is forwarding an arbitrary escape sequence, which is
    // a terminal control channel, not a keystroke.
    const res = await post({ session_id: 'sess1', special: '\x1b]0;title\x07' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('key not allowed');
    expect(frames).toEqual([]);
  });

  it('refuses a request that says nothing to do', async () => {
    expect((await post({ session_id: 'sess1' })).status).toBe(400);
  });

  it('resizes within bounds the far end can hold', async () => {
    await post({ session_id: 'sess1', action: 'resize', cols: 120, rows: 40 });
    expect(JSON.parse(sent()[0])).toEqual({ type: 'resize', cols: 120, rows: 40 });
  });

  it('clamps a resize instead of forwarding a nonsense geometry', async () => {
    // A zero-column terminal is not a small one, it is a broken one, and
    // the container has no reason to be told about it.
    await post({ session_id: 'sess1', action: 'resize', cols: 0, rows: 100_000 });
    expect(JSON.parse(sent()[0])).toEqual({ type: 'resize', cols: 40, rows: 200 });
  });

  it('refuses a resize with no geometry', async () => {
    expect((await post({ session_id: 'sess1', action: 'resize' })).status).toBe(400);
  });

  it('looks a service up in the session list before using it as a session', async () => {
    sessions = [{ session_id: 'real-session-id', service_id: 'unsb-service-abc' }];
    await post({ session_id: 'unsb-service-abc', keys: 'ls' });
    expect(fetched).toContain('/sessions');
    expect(sent()).toEqual(['ls']);
  });

  it('falls back to the service id when the lookup finds nothing', async () => {
    // The portal's own convention is that they are the same. Failing here
    // would break every service terminal whenever the list call did.
    sessions = [];
    await post({ session_id: 'unsb-service-abc', keys: 'ls' });
    expect(sent()).toEqual(['ls']);
  });

  it('does not look up a plain session id', async () => {
    await post({ session_id: 'sess1', keys: 'ls' });
    expect(fetched).toEqual([]);
  });

  it('says the shell is not connected rather than dropping the keystroke', async () => {
    // A fresh id, because an open socket is cached per session — which is
    // the point of the cache, and why this needs one it has never seen.
    readyState = 3;
    const res = await post({ session_id: 'sessClosed', keys: 'ls' });
    expect(res.status).toBe(503);
    expect(frames).toEqual([]);
  });
});

describe('HEAD', () => {
  it('answers, so a page can check the route is alive', async () => {
    expect(await (await HEAD({} as never)).json()).toEqual({ ok: true });
  });
});

/**
 * The stream a terminal reads from.
 *
 * A service can be frozen, sleeping, or unreachable, and each of those
 * looks identical to a container that is simply slow — an empty terminal.
 * So the stream says which before it says anything else, and stays open
 * afterwards, because the client can wake a frozen service and reconnect.
 * Closing on a frozen service would leave somebody with a blank screen and
 * nothing to click.
 */
describe('GET /api/unsandbox/shell', () => {
  /** The first frames of the stream, decoded. */
  const read = async (res: Response, frames = 1) => {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const out: string[] = [];
    const dec = new TextDecoder();
    for (let i = 0; i < frames; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(dec.decode(value));
    }
    await reader.cancel();
    return out.join('');
  };

  const get = (query: string) =>
    GET({
      nextUrl: { searchParams: new URLSearchParams(query) },
      signal: { addEventListener() {} },
    } as never);

  it('refuses a session id that is not one', async () => {
    for (const q of ['', 'session_id=a b', 'session_id=../etc']) {
      expect((await get(q)).status).toBe(400);
    }
  });

  it('refuses before any key is configured', async () => {
    delete settings.unsandbox_secret_key;
    expect((await get('session_id=sess1')).status).toBe(400);
  });

  it('says a service is frozen before it says anything else', async () => {
    // A frozen container and a slow one both show an empty terminal.
    // Only one of them can be fixed by clicking wake.
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200, json: async () => ({ state: 'frozen' }),
    }));
    const frame = await read(await get('session_id=unsb-service-abc'));
    expect(JSON.parse(frame.replace(/^data: /, ''))).toMatchObject({
      type: 'service_state', state: 'frozen',
    });
  });

  it('names an unreachable container as one that failed to start', async () => {
    // Nothing will wake this; it needs a redeploy, and saying so is the
    // difference between a click and an afternoon.
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200, json: async () => ({ state: 'unreachable' }),
    }));
    const frame = await read(await get('session_id=unsb-service-abc'));
    expect(frame).toContain('failed to start');
  });

  it('reports a service the API has never heard of', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));
    const frame = await read(await get('session_id=unsb-service-gone'));
    expect(JSON.parse(frame.replace(/^data: /, ''))).toMatchObject({ state: 'not_found' });
  });

  it('connects rather than reporting state for a plain session', async () => {
    // Only services have a lifecycle; a bare session id skips the check
    // entirely, which is one fewer round trip per terminal opened.
    const res = await get('session_id=sess-plain');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await (res.body as ReadableStream<Uint8Array>).cancel();
  });

  it('keeps other viewers alive when one cancels, and closes the idle socket when the last viewer leaves', async () => {
    const res1 = await get('session_id=sess-shared');
    const res2 = await get('session_id=sess-shared');
    const r1 = (res1.body as ReadableStream<Uint8Array>).getReader();
    const r2 = (res2.body as ReadableStream<Uint8Array>).getReader();

    // Wait a tick for async start() to attach listeners and open the socket
    await new Promise((r) => setTimeout(r, 10));
    const ws = sockets.at(-1)!;
    expect(ws.closed).toBe(false);

    // Cancelling viewer 1 must NOT wipe viewer 2 or close the socket
    await r1.cancel();
    expect(ws.closed).toBe(false);

    // Viewer 2 still receives messages from the shared socket
    ws.emit('message', Buffer.from('hello'), true);
    const chunk = await r2.read();
    expect(new TextDecoder().decode(chunk.value)).toContain(Buffer.from('hello').toString('base64'));

    // Cancelling the last viewer closes the idle socket
    await r2.cancel();
    expect(ws.closed).toBe(true);
  });
});
