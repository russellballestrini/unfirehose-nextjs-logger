// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('@unturf/unfirehose-ui/PageContext', () => ({ PageContext: () => null }));
vi.mock('@unturf/unfirehose-ui/useChainStates', () => ({
  useChainStates: () => ({
    'sess-1111': { state: 'verified', anchor: '2026-12-22' },
  }),
}));
vi.mock('./RewritesTab', () => ({
  fetchRewriteCount: vi.fn(async () => 2),
  RewritesTab: ({ onTotal }: { onTotal: (n: number) => void }) => (
    <div data-testid="rewrites-tab">
      <button type="button" onClick={() => onTotal(3)}>Update rewrites</button>
    </div>
  ),
  RewritesTabBadge: ({ count }: { count: number }) => (count > 0 ? <span>({count})</span> : null),
}));

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

import LivePage from './page';

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LivePage', () => {
  it('streams sessions and entries via EventSource, toggles filters/tabs, and handles hover/tap/clear/reconnect', async () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<LivePage />);
      expect(MockEventSource.instances).toHaveLength(1);
      const es = MockEventSource.instances[0]!;

      await act(async () => {
        es.onopen?.();
        await Promise.resolve();
      });

      expect(screen.getByText('streaming')).toBeTruthy();
      expect(screen.getByText(/Watching for activity across all sessions/)).toBeTruthy();

      act(() => {
        es.onmessage?.({
          data: JSON.stringify({
            type: 'sessions',
            sessions: [
              { project: '-home-x-git-a', projectName: 'repo-a', sessionId: 'sess-1111', harness: 'claude-code' },
              { project: '-home-x-git-a', projectName: 'repo-a', sessionId: 'sess-1112', harness: 'claude-code' },
              { project: '-home-x-git-b', projectName: 'repo-b', sessionId: 'sess-2222', harness: 'codex' },
            ],
          }),
        });
        es.onmessage?.({ data: 'not-json' });
        es.onmessage?.({
          data: JSON.stringify({
            type: 'entry',
            project: '-home-x-git-a',
            projectName: 'repo-a',
            sessionId: 'sess-1111',
            harness: 'claude-code',
            entry: {
              type: 'assistant',
              timestamp: '2026-12-22T09:00:00Z',
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'Checking the route first.' },
                  { type: 'text', text: 'Done reading.' },
                ],
              },
            },
          }),
        });
        es.onmessage?.({
          data: JSON.stringify({
            type: 'entry',
            project: '-home-x-git-b',
            projectName: 'repo-b',
            sessionId: 'sess-2222',
            harness: 'codex',
            entry: {
              type: 'user',
              timestamp: '2026-12-22T09:00:05Z',
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"ok":true}', is_error: false }],
              },
            },
          }),
        });
      });

      expect(screen.getByText('3 hot sessions')).toBeTruthy();
      expect(screen.getByText('Done reading.')).toBeTruthy();

      // Toggle filters
      fireEvent.click(screen.getByLabelText('Show reasoning'));
      fireEvent.click(screen.getByLabelText(/Reasoning only/));
      fireEvent.click(screen.getByLabelText('Auto-scroll'));
      fireEvent.click(screen.getByLabelText('Pretty shell'));

      // Hover & touch tap on stream entry
      const entryRow = container.querySelector('.cursor-pointer.border-l-2') ?? screen.getByText('Done reading.').closest('div')!;
      fireEvent.mouseEnter(entryRow);
      act(() => { vi.advanceTimersByTime(200); });
      fireEvent.mouseLeave(entryRow);
      act(() => { vi.advanceTimersByTime(200); });
      fireEvent.pointerDown(entryRow, { pointerType: 'touch' });
      fireEvent.click(entryRow);

      // Switch to Rewrites tab and back
      fireEvent.click(screen.getByRole('tab', { name: /Rewrites/ }));
      expect(screen.getByTestId('rewrites-tab')).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: /Feed/ }));

      // Clear entries & trigger reconnect
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      act(() => {
        es.onerror?.();
        vi.advanceTimersByTime(3100);
      });
      expect(es.closed).toBe(true);
      expect(MockEventSource.instances.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
