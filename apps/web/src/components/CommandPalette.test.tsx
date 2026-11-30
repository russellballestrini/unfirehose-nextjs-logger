// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import {
  CommandPalette,
  COMMAND_PALETTE_OPEN_EVENT,
  PALETTE_RECENT_KEY,
  filterBuiltinCommands,
  recordRecentItem,
  readRecentItems,
} from './CommandPalette';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: vi.fn() }),
}));

const EMPTY_SEARCH = {
  query: '',
  limit: 5,
  groups: {
    projects: [
      { id: 'project:1', category: 'project', title: 'alpha', subtitle: '/home/fox/git/alpha', href: '/projects/-home-fox-git-alpha' },
    ],
    sessions: [
      { id: 'session:s1', category: 'session', title: 'Refactor auth', subtitle: 'alpha · feat/auth', href: '/projects/-home-fox-git-alpha/s1', meta: 'claude-code' },
    ],
    nodes: [
      { id: 'node:guile', category: 'node', title: 'guile.foxhop.net', subtitle: 'ssh guile', href: '/permacomputer/guile' },
    ],
    todos: [
      { id: 'todo:7', category: 'todo', title: 'Wire command palette', subtitle: 'alpha', href: '/todos/7', meta: 'pending' },
    ],
    actions: [
      { id: 'action:3', category: 'action', title: 'git status', subtitle: 'Bash · alpha', href: '/projects/-home-fox-git-alpha/s1#tool-t1', meta: 'git' },
    ],
    messages: [],
  },
};

const QUERY_SEARCH = {
  query: 'quantum',
  limit: 5,
  groups: {
    projects: [],
    sessions: [],
    nodes: [],
    todos: [],
    actions: [],
    messages: [
      { id: 'message:99', category: 'message', title: 'inspect the quantum scheduler', subtitle: 'alpha', href: '/projects/-home-fox-git-alpha/s1', meta: 'thinking' },
    ],
  },
};

beforeEach(() => {
  localStorage.clear();
  pushMock.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  global.fetch = vi.fn().mockImplementation(async (url: string) => {
    const isQuery = String(url).includes('q=quantum');
    return {
      ok: true,
      status: 200,
      json: async () => (isQuery ? QUERY_SEARCH : EMPTY_SEARCH),
    };
  }) as unknown as typeof fetch;
});

afterEach(cleanup);

describe('CommandPalette helpers', () => {
  it('filters built-in navigation commands including Fleet and Docs', () => {
    expect(filterBuiltinCommands('fleet').map((c) => c.href)).toContain('/fleet');
    expect(filterBuiltinCommands('llms').map((c) => c.href)).toContain('/docs');
    expect(filterBuiltinCommands('mesh').map((c) => c.href)).toContain('/permacomputer');
  });

  it('persists recent selections deduplicated by href', () => {
    recordRecentItem({ id: 'p1', category: 'page', title: 'Fleet', href: '/fleet' });
    recordRecentItem({ id: 'p2', category: 'page', title: 'Docs', href: '/docs' });
    recordRecentItem({ id: 'p1', category: 'page', title: 'Fleet', href: '/fleet' });
    expect(readRecentItems().map((r) => r.href)).toEqual(['/fleet', '/docs']);
  });
});

describe('CommandPalette component', () => {
  it('opens on Ctrl+K and Cmd+K with proper dialog and combobox ARIA attributes, and closes on Escape or backdrop click', async () => {
    render(<CommandPalette />);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    const listbox = screen.getByRole('listbox');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Open via Cmd+K and close via backdrop
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(await screen.findByRole('dialog')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-command-palette-backdrop]')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens via custom window event and shows localStorage recent items first', async () => {
    localStorage.setItem(
      PALETTE_RECENT_KEY,
      JSON.stringify([{ id: 'r1', category: 'recent', title: 'Fleet', href: '/fleet' }]),
    );
    render(<CommandPalette />);

    act(() => {
      window.dispatchEvent(new Event(COMMAND_PALETTE_OPEN_EVENT));
    });

    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(3));
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('Fleet');
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('combobox').getAttribute('aria-activedescendant')).toBe(options[0].id);
  });

  it('supports ArrowDown, ArrowUp, Home, End, and Enter navigation', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });

    await waitFor(() => expect(screen.getByText('/home/fox/git/alpha')).toBeTruthy());
    const input = screen.getByRole('combobox');
    const options = screen.getAllByRole('option');
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'End' });
    const lastIdx = screen.getAllByRole('option').length - 1;
    expect(screen.getAllByRole('option')[lastIdx].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'Home' });
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.getAllByRole('option')[lastIdx].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'Home' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(pushMock).toHaveBeenCalledWith('/projects/-home-fox-git-alpha');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(readRecentItems()[0]?.href).toBe('/projects/-home-fox-git-alpha');
  });

  it('fetches debounced live /api/search results and offers a deep log search link', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');

    fireEvent.change(input, { target: { value: 'quantum' } });

    await waitFor(() => {
      expect(screen.getByText(/inspect the quantum scheduler/)).toBeTruthy();
    });
    expect(screen.getByText(/Search all logs for "quantum"/)).toBeTruthy();
  });
});
