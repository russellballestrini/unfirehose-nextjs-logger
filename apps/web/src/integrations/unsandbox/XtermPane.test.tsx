// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { XtermPane } from './XtermPane';

interface MockTerm {
  loadAddon: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
  onResize: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  keyHandler?: (e: KeyboardEvent) => boolean;
  resizeCb?: (sz: { cols: number; rows: number }) => void;
  dataCb?: (d: string) => void;
}

let lastTerm: MockTerm;
let lastFit: { fit: ReturnType<typeof vi.fn> };
let lastRoCb: (() => void) | null = null;
let roDisconnect = vi.fn();
let esInstances: Array<{
  url: string;
  onmessage: ((e: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    write = vi.fn();
    dispose = vi.fn();
    keyHandler?: (e: KeyboardEvent) => boolean;
    resizeCb?: (sz: { cols: number; rows: number }) => void;
    dataCb?: (d: string) => void;
    attachCustomKeyEventHandler = vi.fn((fn: (e: KeyboardEvent) => boolean) => { this.keyHandler = fn; });
    onResize = vi.fn((fn: (sz: { cols: number; rows: number }) => void) => { this.resizeCb = fn; });
    onData = vi.fn((fn: (d: string) => void) => { this.dataCb = fn; });
    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      lastTerm = this;
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn();
    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      lastFit = this;
    }
  },
}));

describe('XtermPane', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    esInstances = [];
    lastRoCb = null;
    roDisconnect = vi.fn();
    fetchMock.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { lastRoCb = cb; }
      observe = vi.fn();
      disconnect = roDisconnect;
    });
    vi.stubGlobal('EventSource', class {
      url: string;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        esInstances.push(this);
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('wires keyboard, resize, sendKeys, SSE events, reconnects, and cleanup', async () => {
    const sendKeysRef: { current: ((k: string) => void) | null } = { current: null };
    const onConnect = vi.fn();
    const onServiceState = vi.fn();

    const { unmount } = render(
      <XtermPane
        sessionId="sess-1"
        interactive={true}
        sendKeysRef={sendKeysRef}
        onConnect={onConnect}
        onServiceState={onServiceState}
      />,
    );

    // Wait for dynamic imports + 50ms fit delay under real timers
    await vi.waitFor(() => {
      expect(esInstances).toHaveLength(1);
    });
    vi.useFakeTimers();

    expect(lastTerm.open).toHaveBeenCalledTimes(1);
    expect(lastFit.fit).toHaveBeenCalledTimes(1);
    expect(esInstances).toHaveLength(1);
    expect(onConnect).toHaveBeenCalledWith(true);

    // Custom key handler: Ctrl+C intercepted, non-ctrl and keyup passed through
    expect(lastTerm.keyHandler?.({ type: 'keyup', ctrlKey: true, key: 'c' } as KeyboardEvent)).toBe(true);
    expect(lastTerm.keyHandler?.({ type: 'keydown', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, key: 'c' } as KeyboardEvent)).toBe(false);
    expect(lastTerm.keyHandler?.({ type: 'keydown', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, key: 'q' } as KeyboardEvent)).toBe(true);

    // Resize, onData, sendKeysRef, ResizeObserver callback
    lastTerm.resizeCb?.({ cols: 120, rows: 40 });
    lastTerm.dataCb?.('ls\r');
    sendKeysRef.current?.('echo hi\r');
    lastRoCb?.();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(lastFit.fit).toHaveBeenCalledTimes(2);

    // SSE messages: output, service_state (stopped + running reconnect), error, close, bad JSON, onerror
    const es0 = esInstances[0];
    es0.onmessage?.({ data: JSON.stringify({ type: 'output', data: btoa('hello') }) });
    expect(lastTerm.write).toHaveBeenCalled();
    expect(onServiceState).toHaveBeenCalledWith(null, '');

    es0.onmessage?.({ data: JSON.stringify({ type: 'service_state', state: 'stopped', data: 'Sleeping' }) });
    expect(onServiceState).toHaveBeenCalledWith('stopped', 'Sleeping');

    es0.onmessage?.({ data: JSON.stringify({ type: 'error', data: 'boom' }) });
    expect(lastTerm.write).toHaveBeenCalledWith(expect.stringContaining('[error: boom]'));

    es0.onmessage?.({ data: 'not-json' });

    es0.onmessage?.({ data: JSON.stringify({ type: 'service_state', state: 'running', data: 'Up' }) });
    expect(es0.close).toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(esInstances).toHaveLength(2);

    // Close triggers 2s reconnect
    esInstances[1].onmessage?.({ data: JSON.stringify({ type: 'close' }) });
    expect(onConnect).toHaveBeenCalledWith(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(esInstances).toHaveLength(3);

    // onerror triggers 3s reconnect
    esInstances[2].onerror?.();
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(esInstances).toHaveLength(4);

    // Unmount disposes term, closes EventSource, clears sendKeysRef
    unmount();
    expect(lastTerm.dispose).toHaveBeenCalledTimes(1);
    expect(sendKeysRef.current).toBeNull();
    expect(esInstances[3].close).toHaveBeenCalled();
  });
});
