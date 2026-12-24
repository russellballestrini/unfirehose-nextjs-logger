// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { Suspense } from 'react';

let swrMap: Record<string, { data: unknown; isLoading?: boolean }> = {};

vi.mock('swr', () => ({
  default: (key: string) => {
    for (const [prefix, val] of Object.entries(swrMap)) {
      if (String(key).startsWith(prefix)) {
        return { data: val.data, error: undefined, isLoading: val.isLoading ?? false, mutate: vi.fn() };
      }
    }
    return { data: undefined, error: undefined, isLoading: false, mutate: vi.fn() };
  },
}));

vi.mock('@unturf/unfirehose-ui/viewer/MessageBlock', () => ({
  MessageBlock: ({ entry, showThinking, showTools, prettyShell }: {
    entry: { role?: string; type?: string; content?: Array<{ text?: string }> };
    showThinking: boolean;
    showTools: boolean;
    prettyShell: boolean;
  }) => (
    <div
      data-testid="msg-block"
      data-role={entry.role ?? entry.type}
      data-thinking={String(showThinking)}
      data-tools={String(showTools)}
      data-pretty={String(prettyShell)}
    >
      {entry.content?.map((b) => b.text).filter(Boolean).join(' ')}
    </div>
  ),
}));

vi.mock('@unturf/unfirehose-ui/PageContext', () => ({
  PageContext: () => null,
}));

vi.mock('@unturf/unfirehose-ui/SessionPopover', () => ({
  SessionPopover: ({ sessionId, projectPath }: { sessionId: string; projectPath?: string }) => (
    <div data-testid="session-popover" data-session={sessionId} data-path={projectPath ?? ''} />
  ),
}));

vi.mock('@unturf/unfirehose-ui/ReasoningBadge', () => ({
  ReasoningBadge: ({ count, sealed }: { count: number; sealed?: number }) => (
    <span data-testid="reasoning-badge">{count}/{sealed ?? 0}</span>
  ),
}));

vi.mock('@unturf/unfirehose-ui/ChainBadge', () => ({
  ChainBadge: ({ state, source }: { state: string; source?: string }) => (
    <span data-testid="chain-badge">{state}:{source}</span>
  ),
}));

const SessionViewerPage = (await import('./page')).default;

function resolvedParams(project: string, sessionId: string): Promise<{ project: string; sessionId: string }> {
  const p = Promise.resolve({ project, sessionId }) as Promise<{ project: string; sessionId: string }> & {
    status?: string;
    value?: { project: string; sessionId: string };
  };
  p.status = 'fulfilled';
  p.value = { project, sessionId };
  return p;
}

const renderPage = async (project = '-home-fox-git-demo', sessionId = 'sess-12345678') => {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <Suspense fallback={<div>suspense</div>}>
        <SessionViewerPage params={resolvedParams(project, sessionId)} />
      </Suspense>,
    );
    await Promise.resolve();
  });
  return view;
};

describe('SessionViewerPage', () => {
  beforeEach(() => {
    swrMap = {};
    window.localStorage.clear();
    window.location.hash = '';
  });

  afterEach(cleanup);

  it('renders loading state before session entries arrive', async () => {
    swrMap = {
      '/api/sessions/': { data: undefined, isLoading: true },
    };
    const { container } = await renderPage();
    expect(container.textContent).toContain('Loading session data');
    expect(container.textContent).toContain('0 entries (loading');
  });

  it('renders empty state when session has no ingested entries', async () => {
    swrMap = {
      '/api/sessions/': { data: { entries: [], count: 0 }, isLoading: false },
    };
    const { container } = await renderPage();
    expect(container.textContent).toContain('Nothing from it has been ingested yet');
    expect(container.querySelector('a[href="/projects/-home-fox-git-demo"]')).not.toBeNull();
  });

  it('renders entries, reasoning stats, chain badge, tmux watch link, and harness badge', async () => {
    swrMap = {
      '/api/projects/': { data: { originalPath: '/home/fox/git/demo' } },
      '/api/tmux/stream': { data: { sessions: ['other', 'demo'] } },
      '/api/sessions/sess-12345678/chain': {
        data: {
          state: 'intact',
          recorded: { anchor_state: 'intact' },
          live: { breaks: 0, first_break: null, first_break_reason: null, root_computed: 'abc', entries: 4 },
          lanes: null,
          closeReason: null,
        },
      },
      '/api/sessions/sess-12345678?': {
        data: {
          count: 5,
          entries: [
            { uuid: 'u1', role: 'user', content: [{ type: 'text', text: 'hello world' }] },
            {
              uuid: 'u2',
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'plan step' },
                { type: 'tool-call', toolCallId: 'tc-42' },
                { type: 'text', text: 'done' },
              ],
            },
            {
              uuid: 'u3',
              type: 'assistant',
              content: [{ type: 'thinking', thinking: '' }],
            },
            { role: 'tool', content: [{ type: 'text', text: 'tool output' }] },
            { role: 'progress', content: [{ type: 'text', text: 'should be filtered out' }] },
          ],
        },
      },
    };

    window.location.hash = '#tool-tc-42';
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    const { container, getByTestId, getAllByTestId, getByLabelText, getByText } = await renderPage();

    expect(container.textContent).toContain('claude-code');
    expect(container.textContent).toContain('4 entries');
    expect(getByTestId('reasoning-badge').textContent).toBe('2/1');
    expect(getByTestId('chain-badge').textContent).toBe('intact:live');
    expect(container.querySelector('a[href="/tmux/demo"]')).not.toBeNull();
    expect(getAllByTestId('msg-block')).toHaveLength(4);
    expect(scrollIntoView).toHaveBeenCalled();

    const toolWrapper = container.querySelector('[data-tool-ids="tc-42"]') as HTMLElement;
    expect(toolWrapper.style.outline).toContain('2px solid');

    // Toggle Thinking off, then turn Reasoning only on (which re-enables Thinking)
    const thinkingCb = getByLabelText('Thinking') as HTMLInputElement;
    fireEvent.click(thinkingCb);
    expect(thinkingCb.checked).toBe(false);

    const reasoningOnlyCb = getByLabelText('Reasoning only') as HTMLInputElement;
    fireEvent.click(reasoningOnlyCb);
    expect(reasoningOnlyCb.checked).toBe(true);
    expect(thinkingCb.checked).toBe(true);
    expect(getAllByTestId('msg-block')).toHaveLength(2);

    // Toggle Tools, Pretty shell, Auto-scroll, and Jump to end
    fireEvent.click(getByLabelText('Tools'));
    fireEvent.click(getByLabelText('Pretty shell'));
    fireEvent.click(getByLabelText('Auto-scroll'));
    fireEvent.click(getByText('Jump to end'));

    expect(getAllByTestId('msg-block')[0].getAttribute('data-tools')).toBe('false');
    expect(getAllByTestId('msg-block')[0].getAttribute('data-pretty')).toBe('true');
  });

  it('derives native harness name, recorded chain source, and quiet empty state when all entries are filtered out', async () => {
    swrMap = {
      '/api/tmux/stream': { data: { sessions: ['mychat-run'] } },
      '/api/sessions/sess-99/chain': {
        data: { state: 'unanchored', recorded: null, live: null },
      },
      '/api/sessions/sess-99?': {
        data: {
          count: 1,
          entries: [
            { role: 'progress', content: [{ type: 'text', text: 'non-role entry' }] },
          ],
        },
      },
    };

    const { container, getByTestId, getByLabelText, getByText } = await renderPage('unknown-harness%3Amychat', 'sess-99');
    expect(container.textContent).toContain('unknown-harness');
    expect(getByTestId('chain-badge').textContent).toBe('unanchored:recorded');
    expect((getByLabelText('Reasoning only') as HTMLInputElement).disabled).toBe(true);
    expect(container.textContent).toContain('No entry in this session matches our filter.');

    fireEvent.click(getByText('Show every entry'));
    expect(container.textContent).toContain('0 entries');
  });

  it('loads additional pages when hasMore is true via Load next 500 and Load all', async () => {
    swrMap = {
      '/api/sessions/sess-big?': {
        data: {
          count: 1,
          hasMore: true,
          entries: [
            { uuid: 'u1', role: 'user', content: [{ type: 'text', text: 'first page' }] },
          ],
        },
      },
    };

    const origFetch = globalThis.fetch;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          count: 1,
          hasMore: true,
          entries: [{ uuid: 'u2', role: 'assistant', content: [{ type: 'text', text: 'second page' }] }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          count: 1,
          hasMore: false,
          entries: [{ uuid: 'u3', role: 'user', content: [{ type: 'text', text: 'final page' }] }],
        }),
      });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      const { container, getByText, getAllByText, getAllByTestId, queryByText } = await renderPage('demo', 'sess-big');
      expect(getAllByTestId('msg-block')).toHaveLength(1);
      expect(container.textContent).toContain('1+ entries');

      await act(async () => {
        fireEvent.click(getByText('Load next 500'));
      });
      expect(getAllByTestId('msg-block')).toHaveLength(2);
      expect(fetchMock.mock.calls[0][0]).toContain('offset=1&limit=500');

      await act(async () => {
        // Rapid duplicate clicks before re-render must only trigger one fetch.
        fireEvent.click(getAllByText('Load all')[0]);
        fireEvent.click(getAllByText('Load all')[0]);
      });
      expect(getAllByTestId('msg-block')).toHaveLength(3);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toContain('offset=2&limit=20000');
      expect(queryByText('Load next 500')).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
