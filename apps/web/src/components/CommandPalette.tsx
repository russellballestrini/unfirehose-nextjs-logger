'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { SearchCategory, SearchItem, SearchResponse } from '@/app/api/search/route';

export const PALETTE_RECENT_KEY = 'unfirehose_palette_recent';
export const COMMAND_PALETTE_OPEN_EVENT = 'unfirehose:open-command-palette';
const MAX_RECENT = 8;
const DEBOUNCE_MS = 150;

export type PaletteCategory = 'recent' | 'page' | SearchCategory;

export interface PaletteItem {
  id: string;
  category: PaletteCategory;
  title: string;
  subtitle?: string;
  href: string;
  meta?: string;
  keywords?: string[];
}

export interface PaletteGroup {
  id: string;
  label: string;
  items: PaletteItem[];
}

export const BUILTIN_COMMANDS: readonly PaletteItem[] = [
  { id: 'page:/', category: 'page', title: 'Dashboard', subtitle: 'Overview, cost, and activity', href: '/', keywords: ['home', 'overview', 'spend'] },
  { id: 'page:/live', category: 'page', title: 'Live', subtitle: 'Real-time message stream', href: '/live', keywords: ['stream', 'watch'] },
  { id: 'page:/active', category: 'page', title: 'Active', subtitle: 'Currently running sessions', href: '/active', keywords: ['running', 'sessions'] },
  { id: 'page:/tmux', category: 'page', title: 'Terminals', subtitle: 'Interactive tmux sessions', href: '/tmux', keywords: ['shell', 'console'] },
  { id: 'page:/projects', category: 'page', title: 'Projects', subtitle: 'Repositories and workspaces', href: '/projects', keywords: ['repos', 'git'] },
  { id: 'page:/memories', category: 'page', title: 'Memories', subtitle: 'Portable agent memories and backups', href: '/memories', keywords: ['memory', 'context', 'backup', 'house', 'claude'] },
  { id: 'page:/fleet', category: 'page', title: 'Fleet', subtitle: 'Multi-host seats, spend, and activity', href: '/fleet', keywords: ['hosts', 'seats', 'mesh'] },
  { id: 'page:/docs', category: 'page', title: 'Docs', subtitle: 'Architecture docs, schema spec, and llms.txt', href: '/docs', keywords: ['architecture', 'spec', 'llms', 'help'] },
  { id: 'page:/permacomputer', category: 'page', title: 'Permacomputer', subtitle: 'Compute mesh nodes and power', href: '/permacomputer', keywords: ['mesh', 'nodes', 'ssh', 'gpu', 'hardware'] },
  { id: 'page:/todos', category: 'page', title: 'Todos', subtitle: 'Cross-session task board', href: '/todos', keywords: ['tasks', 'kanban'] },
  { id: 'page:/actions', category: 'page', title: 'Actions', subtitle: 'Agent filesystem, git, and network ledger', href: '/actions', keywords: ['ledger', 'audit', 'tools'] },
  { id: 'page:/tokens', category: 'page', title: 'Tokens', subtitle: 'Token and model spend breakdown', href: '/tokens', keywords: ['cost', 'models', 'cache'] },
  { id: 'page:/usage', category: 'page', title: 'Usage', subtitle: 'Alerts and usage monitor', href: '/usage', keywords: ['alerts', 'thresholds'] },
  { id: 'page:/rate-limits', category: 'page', title: 'Refusals', subtitle: 'Rate limit and refusal events', href: '/rate-limits', keywords: ['429', 'limits'] },
  { id: 'page:/reports', category: 'page', title: 'Reports', subtitle: 'Monthly cost reports (JSON, CSV, PDF)', href: '/reports', keywords: ['monthly', 'invoice', 'export'] },
  { id: 'page:/logs', category: 'page', title: 'All Logs', subtitle: 'Search messages and reasoning blocks', href: '/logs', keywords: ['thinking', 'reasoning', 'search'] },
  { id: 'page:/scrobble', category: 'page', title: 'Scrobble', subtitle: 'Coding activity profile and badges', href: '/scrobble', keywords: ['badges', 'profile'] },
  { id: 'page:/schema', category: 'page', title: 'Schema', subtitle: 'unfirehose/1.0 event specification', href: '/schema', keywords: ['adapters', 'jsonl'] },
  { id: 'page:/settings', category: 'page', title: 'Settings', subtitle: 'Theme, currency, integrations, and database', href: '/settings', keywords: ['config', 'theme', 'preferences'] },
];

const CATEGORY_BADGE: Record<PaletteCategory, string> = {
  recent: 'recent',
  page: 'page',
  project: 'project',
  session: 'session',
  node: 'node',
  todo: 'todo',
  action: 'action',
  message: 'log',
};

const API_GROUP_META: ReadonlyArray<{ key: keyof SearchResponse['groups']; label: string }> = [
  { key: 'projects', label: 'Projects' },
  { key: 'sessions', label: 'Sessions' },
  { key: 'nodes', label: 'Mesh Nodes' },
  { key: 'todos', label: 'Open Todos' },
  { key: 'actions', label: 'Actions' },
  { key: 'messages', label: 'Messages & Thinking' },
];

export function readRecentItems(): PaletteItem[] {
  try {
    const raw = globalThis.localStorage?.getItem(PALETTE_RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is PaletteItem => Boolean(x && typeof x.href === 'string' && typeof x.title === 'string'))
      .slice(0, MAX_RECENT)
      .map((x) => ({ ...x, id: `recent:${x.href}`, category: 'recent' as const }));
  } catch {
    return [];
  }
}

export function recordRecentItem(item: PaletteItem): PaletteItem[] {
  const prev = readRecentItems().filter((r) => r.href !== item.href);
  const entry: PaletteItem = {
    id: `recent:${item.href}`,
    category: 'recent',
    title: item.title,
    subtitle: item.subtitle,
    href: item.href,
    meta: item.meta,
  };
  const next = [entry, ...prev].slice(0, MAX_RECENT);
  try {
    globalThis.localStorage?.setItem(PALETTE_RECENT_KEY, JSON.stringify(next));
  } catch {
    // Private browsing or quota exceeded
  }
  return next;
}

export function filterBuiltinCommands(query: string): PaletteItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...BUILTIN_COMMANDS];
  return BUILTIN_COMMANDS.filter((cmd) => {
    const hay = [cmd.title, cmd.subtitle ?? '', cmd.href, ...(cmd.keywords ?? [])].join(' ').toLowerCase();
    return hay.includes(needle);
  });
}

function buildGroups(
  query: string,
  recent: PaletteItem[],
  apiGroups: SearchResponse['groups'] | null,
): PaletteGroup[] {
  const trimmed = query.trim();
  const groups: PaletteGroup[] = [];
  const seenHrefs = new Set<string>();

  if (!trimmed && recent.length > 0) {
    groups.push({ id: 'recent', label: 'Recent', items: recent });
    for (const r of recent) seenHrefs.add(r.href);
  }

  const pages = filterBuiltinCommands(trimmed);
  if (trimmed && pages.length > 0) {
    groups.push({ id: 'pages', label: 'Pages', items: pages });
  }

  if (apiGroups) {
    for (const { key, label } of API_GROUP_META) {
      const rows = (apiGroups[key] ?? [])
        .filter((r: SearchItem) => trimmed || !seenHrefs.has(r.href))
        .map<PaletteItem>((r) => ({
          id: r.id,
          category: r.category,
          title: r.title,
          subtitle: r.subtitle,
          href: r.href,
          meta: r.meta,
        }));
      if (rows.length > 0) groups.push({ id: key, label, items: rows });
    }
  }

  if (!trimmed && pages.length > 0) {
    const rest = pages.filter((p) => !seenHrefs.has(p.href));
    if (rest.length > 0) groups.push({ id: 'pages', label: 'Navigation', items: rest });
  }

  if (trimmed) {
    groups.push({
      id: 'quick-search',
      label: 'Deep Search',
      items: [
        {
          id: `logs-search:${trimmed}`,
          category: 'message',
          title: `Search all logs for "${trimmed}"`,
          subtitle: 'Open full log & thinking search',
          href: `/logs?search=${encodeURIComponent(trimmed)}`,
          meta: 'logs',
        },
      ],
    });
  }

  return groups;
}

export function CommandPalette() {
  const router = useRouter();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [recent, setRecent] = useState<PaletteItem[]>([]);
  const [apiGroups, setApiGroups] = useState<SearchResponse['groups'] | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const optionRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const openPalette = useCallback(() => {
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRecent(readRecentItems());
    setQuery('');
    setActiveIndex(0);
    setOpen(true);
  }, []);

  const closePalette = useCallback(() => {
    setOpen(false);
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (prev && prev.isConnected) prev.focus();
  }, []);

  // Global Ctrl+K / Cmd+K shortcut + custom event for sidebar trigger button.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (open) closePalette();
        else openPalette();
      }
    };
    const onCustomOpen = () => openPalette();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(COMMAND_PALETTE_OPEN_EVENT, onCustomOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(COMMAND_PALETTE_OPEN_EVENT, onCustomOpen);
    };
  }, [open, openPalette, closePalette]);

  // Focus input when opened.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Fetch /api/search immediately on open (empty query -> recent items) and debounced on typing.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const delay = query.trim() ? DEBOUNCE_MS : 0;
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({ limit: '5' });
        if (query.trim()) qs.set('q', query.trim());
        const res = await fetch(`/api/search?${qs}`, { signal: controller.signal });
        if (res.ok) {
          const data = (await res.json()) as SearchResponse;
          if (!controller.signal.aborted && data?.groups) setApiGroups(data.groups);
        }
      } catch {
        // Aborted or offline; built-in navigation commands still work.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, delay);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const groups = useMemo(() => buildGroups(query, recent, apiGroups), [query, recent, apiGroups]);
  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  const safeIndex = flatItems.length > 0 ? Math.min(activeIndex, flatItems.length - 1) : -1;
  const activeOptionId = safeIndex >= 0 ? `${baseId}-opt-${safeIndex}` : undefined;

  useEffect(() => {
    if (safeIndex >= 0) {
      optionRefs.current.get(safeIndex)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [safeIndex]);

  const selectItem = useCallback(
    (item: PaletteItem) => {
      setRecent(recordRecentItem(item));
      setOpen(false);
      prevFocusRef.current = null;
      router.push(item.href);
    },
    [router],
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
      return;
    }
    if (flatItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % flatItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(flatItems.length - 1);
    } else if (e.key === 'Enter' && safeIndex >= 0) {
      e.preventDefault();
      selectItem(flatItems[safeIndex]);
    }
  };

  if (!open) return null;

  let runningIndex = 0;

  return (
    <div
      data-command-palette-backdrop
      onClick={closePalette}
      className="fixed inset-0 z-50 bg-black/60 flex items-start justify-center pt-[10vh] px-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-2xl overflow-hidden flex flex-col max-h-[75vh]"
      >
        <div className="flex items-center gap-2 px-4 py-3 border-b border-[var(--color-border)]">
          <span aria-hidden="true" className="text-[var(--color-muted)] font-bold">⌘</span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            aria-label="Search commands, projects, sessions, nodes, todos, actions, and logs"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Jump to project, session, node, todo, action, or search logs…"
            className="flex-1 bg-transparent text-[var(--color-foreground)] placeholder:text-[var(--color-muted)] text-base focus:outline-none"
          />
          {loading && (
            <span className="text-xs text-[var(--color-muted)] shrink-0">searching…</span>
          )}
          <button
            type="button"
            onClick={closePalette}
            aria-label="Close command palette"
            className="px-2 py-0.5 text-xs rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
          >
            Esc
          </button>
        </div>

        <div role="status" aria-live="polite" className="sr-only">
          {loading
            ? 'Searching'
            : `${flatItems.length} ${flatItems.length === 1 ? 'result' : 'results'} available`}
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label="Command palette results"
          className="overflow-y-auto p-2 space-y-2"
        >
          {groups.length === 0 ? (
            <div className="px-3 py-6 text-center text-[var(--color-muted)]">
              No matching commands or records.
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} role="group" aria-label={group.label}>
                <div
                  role="presentation"
                  className="px-2 py-1 text-xs uppercase tracking-wider text-[var(--color-muted)] font-bold select-none"
                >
                  {group.label}
                </div>
                {group.items.map((item) => {
                  const idx = runningIndex++;
                  const isActive = idx === safeIndex;
                  const optId = `${baseId}-opt-${idx}`;
                  return (
                    <div
                      key={`${group.id}:${item.id}`}
                      ref={(el) => {
                        if (el) optionRefs.current.set(idx, el);
                        else optionRefs.current.delete(idx);
                      }}
                      id={optId}
                      role="option"
                      aria-selected={isActive}
                      onMouseMove={() => setActiveIndex(idx)}
                      onClick={() => selectItem(item)}
                      className={`flex items-center gap-3 px-3 py-2 rounded cursor-pointer transition-colors ${
                        isActive
                          ? 'bg-[var(--color-accent)]/15 text-[var(--color-foreground)]'
                          : 'text-[var(--color-foreground)] hover:bg-[var(--color-surface-hover)]'
                      }`}
                    >
                      <span
                        className={`shrink-0 text-xs px-1.5 py-0.5 rounded border ${
                          isActive
                            ? 'border-[var(--color-accent)] text-[var(--color-accent)]'
                            : 'border-[var(--color-border)] text-[var(--color-muted)]'
                        }`}
                      >
                        {item.meta ?? CATEGORY_BADGE[item.category]}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{item.title}</div>
                        {item.subtitle && (
                          <div className="truncate text-xs text-[var(--color-muted)]">{item.subtitle}</div>
                        )}
                      </div>
                      {isActive && (
                        <span aria-hidden="true" className="text-xs text-[var(--color-accent)] shrink-0">↵</span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-2 border-t border-[var(--color-border)] text-xs text-[var(--color-muted)]">
          <span>↑↓ navigate · ↵ open · Home/End jump · Esc close</span>
          <span>Ctrl+K / ⌘K</span>
        </div>
      </div>
    </div>
  );
}
