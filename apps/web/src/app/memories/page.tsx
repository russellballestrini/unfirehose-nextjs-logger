'use client';

import { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { StatCard } from '@unturf/unfirehose-ui/StatCard';
import { TabStrip, type TabOption } from '@unturf/unfirehose-ui/TabStrip';
import { formatRelativeTime } from '@unturf/unfirehose/format';
import type { MemoryCollectionSummary, MemoryFile, MemoryScope } from '@/lib/memories';

interface CollectionsResponse {
  claudeProjects: MemoryCollectionSummary[];
  otherHarnesses?: MemoryCollectionSummary[];
  houses: MemoryCollectionSummary[];
  backupDir: string;
}

type ScopeFilter = 'all' | 'house' | 'claude' | 'other';
type EditorMode = 'preview' | 'edit';

const MD_PLUGINS = [remarkGfm];

const SCOPE_STYLES: Record<MemoryScope, { label: string; color: string }> = {
  house: { label: 'house', color: '#22c55e' },
  claude: { label: 'claude', color: '#f59e0b' },
  uncloseai: { label: 'uncloseai', color: '#ef4444' },
  codex: { label: 'codex', color: '#3b82f6' },
  gemini: { label: 'gemini', color: '#a855f7' },
};

function ScopeBadge({ scope }: { scope: MemoryScope }) {
  const { label, color } = SCOPE_STYLES[scope] ?? { label: scope, color: '#9ca3af' };
  return (
    <span
      className="px-2 py-0.5 rounded text-xs font-mono shrink-0"
      style={{
        backgroundColor: `${color}22`,
        color,
        border: `1px solid ${color}55`,
      }}
    >
      {label}
    </span>
  );
}

function sourcePathLabel(scope: MemoryScope, name: string): string {
  if (scope === 'house') return `~/.unfirehose/memories/${name}/`;
  if (scope === 'claude') return `~/.claude/projects/${name}/memory/`;
  if (scope === 'uncloseai') return `~/.uncloseai/memory/${name}/memory.jsonl`;
  if (scope === 'codex') return '~/.codex/memories_1.sqlite';
  return '~/.gemini/GEMINI.md';
}

export default function MemoriesPage() {
  const { data, isLoading, mutate } = useSWR<CollectionsResponse>('/api/memories', fetcher);
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [collectionQuery, setCollectionQuery] = useState('');
  const [fileQuery, setFileQuery] = useState('');
  const [selected, setSelected] = useState<{ scope: MemoryScope; name: string; label: string } | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>('preview');
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileName, setNewFileName] = useState('');

  const claudeProjects = useMemo(() => data?.claudeProjects ?? [], [data?.claudeProjects]);
  const otherHarnesses = useMemo(() => data?.otherHarnesses ?? [], [data?.otherHarnesses]);
  const houses = useMemo(() => data?.houses ?? [], [data?.houses]);

  const allSources = useMemo(
    () => [...claudeProjects, ...otherHarnesses],
    [claudeProjects, otherHarnesses],
  );
  const allCollections = useMemo(
    () => [...houses, ...claudeProjects, ...otherHarnesses],
    [houses, claudeProjects, otherHarnesses],
  );

  const unbackedCount = useMemo(
    () => allSources.filter((p) => !p.backedUp).length,
    [allSources],
  );
  const totalClaudeFiles = useMemo(
    () => claudeProjects.reduce((acc, p) => acc + p.fileCount, 0),
    [claudeProjects],
  );
  const totalHouseFiles = useMemo(
    () => houses.reduce((acc, h) => acc + h.fileCount, 0),
    [houses],
  );

  const visibleCollections = useMemo(() => {
    const base =
      scopeFilter === 'house'
        ? houses
        : scopeFilter === 'claude'
          ? claudeProjects
          : scopeFilter === 'other'
            ? otherHarnesses
            : allCollections;
    const q = collectionQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        (c.originalPath ?? '').toLowerCase().includes(q) ||
        c.scope.toLowerCase().includes(q),
    );
  }, [scopeFilter, houses, claudeProjects, otherHarnesses, allCollections, collectionQuery]);

  useEffect(() => {
    if (selected) return;
    const first = houses[0] ?? claudeProjects[0] ?? otherHarnesses[0];
    if (first) setSelected({ scope: first.scope, name: first.name, label: first.label });
  }, [selected, houses, claudeProjects, otherHarnesses]);

  const { data: detail, mutate: mutateDetail } = useSWR<{ files: MemoryFile[] }>(
    selected ? `/api/memories?scope=${selected.scope}&name=${encodeURIComponent(selected.name)}` : null,
    fetcher,
  );
  const files = useMemo(() => detail?.files ?? [], [detail?.files]);

  const visibleFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.file.toLowerCase().includes(q));
  }, [files, fileQuery]);

  useEffect(() => {
    setFileQuery('');
    setCreatingFile(false);
    setNewFileName('');
  }, [selected?.scope, selected?.name]);

  useEffect(() => {
    if (!files.length) {
      setActiveFile(null);
      setDraft('');
      setDirty(false);
      return;
    }
    const match = files.find((f) => f.file === activeFile) ?? files[0];
    setActiveFile(match.file);
    setDraft(match.content);
    setDirty(false);
    if (match.readOnly) setMode('preview');
  }, [selected?.scope, selected?.name, files]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeFileObj = files.find((f) => f.file === activeFile) ?? null;
  const canWrite = selected?.scope === 'house' || selected?.scope === 'claude';

  const pickFile = (f: MemoryFile) => {
    setActiveFile(f.file);
    setDraft(f.content);
    setDirty(false);
    setStatusMsg(null);
    if (f.readOnly) setMode('preview');
  };

  const handleSave = async () => {
    if (!selected || !activeFile) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save',
          scope: selected.scope,
          name: selected.name,
          file: activeFile,
          content: draft,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Save failed');
      setDirty(false);
      setStatusMsg({ text: `Saved ${activeFile}`, tone: 'info' });
      await Promise.all([mutateDetail(), mutate()]);
    } catch (err) {
      setStatusMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateFile = async () => {
    if (!selected || !canWrite) return;
    const trimmed = newFileName.trim();
    if (!trimmed) return;
    const filename = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save',
          scope: selected.scope,
          name: selected.name,
          file: filename,
          content: `# ${filename.replace(/\.md$/i, '')}\n\n`,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Create failed');
      setCreatingFile(false);
      setNewFileName('');
      setActiveFile(filename);
      setMode('edit');
      setStatusMsg({ text: `Created ${filename}`, tone: 'info' });
      await Promise.all([mutateDetail(), mutate()]);
    } catch (err) {
      setStatusMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleBackupProject = async (project: string, houseName?: string, scope: MemoryScope = 'claude') => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'backup', project, house: houseName, scope }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Backup failed');
      setStatusMsg({
        text: `Backed up ${out.filesCopied} file(s) to ${out.destination}`,
        tone: 'info',
      });
      await mutate();
    } catch (err) {
      setStatusMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleBackupAll = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'backup-all' }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Backup failed');
      setStatusMsg({
        text: `Backed up ${out.projectsBackedUp} project(s) (${out.filesCopied} files) to ${out.destination}`,
        tone: 'info',
      });
      await mutate();
    } catch (err) {
      setStatusMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!draft) return;
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setStatusMsg({ text: 'Clipboard copy unavailable in this browser context', tone: 'error' });
    }
  };

  const scopeTabs: readonly TabOption<ScopeFilter>[] = [
    { value: 'all', label: 'All', badge: allCollections.length },
    { value: 'house', label: 'Houses', badge: houses.length },
    { value: 'claude', label: 'Claude', badge: claudeProjects.length },
    { value: 'other', label: 'Other', badge: otherHarnesses.length },
  ];

  const modeTabs: readonly TabOption<EditorMode>[] = activeFileObj?.readOnly
    ? [{ value: 'preview', label: 'Preview' }]
    : [
        { value: 'preview', label: 'Preview' },
        { value: 'edit', label: dirty ? 'Edit •' : 'Edit' },
      ];

  const lineCount = draft ? draft.split('\n').length : 0;

  return (
    <div className="space-y-6">
      <PageContext
        pageType="memories"
        summary={`${houses.length} backed-up houses, ${claudeProjects.length} Claude Code projects, ${otherHarnesses.length} other harness collections (${unbackedCount} unbacked)`}
        metrics={{
          houses: houses.length,
          claudeProjects: claudeProjects.length,
          otherHarnesses: otherHarnesses.length,
          unbacked: unbackedCount,
        }}
      />

      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">Memories</h1>
          <p className="text-base text-[var(--color-muted)] mt-1">
            Your agent memories and context in plain Markdown — parked under{' '}
            <code className="text-sm font-mono bg-[var(--color-surface)] px-1.5 py-0.5 rounded border border-[var(--color-border)]">
              {data?.backupDir ?? '~/.unfirehose/memories'}
            </code>{' '}
            so you own and move them freely across any harness.
          </p>
        </div>
        {allSources.length > 0 && (
          <button
            type="button"
            onClick={handleBackupAll}
            disabled={busy}
            className="px-4 py-2 text-base font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {unbackedCount > 0 ? `Back up all (${unbackedCount} new)` : 'Refresh backup'}
          </button>
        )}
      </div>

      {/* Summary stat cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard
          label="Backed-up Houses"
          value={houses.length}
          sub={houses.length > 0 ? `${totalHouseFiles} Markdown files` : 'None backed up yet'}
          tone={houses.length > 0 ? 'accent' : 'default'}
        />
        <StatCard
          label="Claude Code"
          value={claudeProjects.length}
          sub={`${totalClaudeFiles} memory files`}
        />
        <StatCard
          label="Other Harnesses"
          value={otherHarnesses.length}
          sub="uncloseai, codex, gemini"
        />
        <StatCard
          label="Needs Backup"
          value={unbackedCount}
          sub={unbackedCount === 0 ? 'All sources synced' : 'Pending local house copy'}
          tone={unbackedCount > 0 ? 'warn' : 'default'}
        />
      </div>

      {statusMsg && (
        <div
          role="status"
          className={`text-base px-4 py-2.5 rounded border bg-[var(--color-surface)] ${
            statusMsg.tone === 'error'
              ? 'border-[var(--color-error)] text-[var(--color-error)]'
              : 'border-[var(--color-border)] text-[var(--color-foreground)]'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      {!isLoading && allCollections.length === 0 ? (
        <EmptyState
          what="No agent memories found yet."
          action="Memories from Claude Code, uncloseai-cli, Codex, Gemini, and ~/.unfirehose/memories/ appear here automatically."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left pane: unified filterable collection browser */}
          <aside className="lg:col-span-4 bg-[var(--color-surface)] border border-[var(--color-border)] rounded overflow-hidden">
            <TabStrip
              tabs={scopeTabs}
              value={scopeFilter}
              onChange={setScopeFilter}
              ariaLabel="Memory source filter"
            />
            <div className="p-3 border-b border-[var(--color-border)]">
              <div className="relative">
                <input
                  type="search"
                  value={collectionQuery}
                  onChange={(e) => setCollectionQuery(e.target.value)}
                  placeholder="Filter collections..."
                  aria-label="Filter memory collections"
                  className="w-full px-3 py-1.5 text-base rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] placeholder:text-[var(--color-muted)] outline-none focus:border-[var(--color-accent)]"
                />
              </div>
            </div>

            <div className="max-h-[36vh] lg:max-h-[60vh] overflow-y-auto divide-y divide-[var(--color-border)]">
              {visibleCollections.length === 0 ? (
                <div className="p-4 text-base text-[var(--color-muted)] text-center">
                  No matching collections.
                </div>
              ) : (
                visibleCollections.map((c) => {
                  const active = selected?.scope === c.scope && selected.name === c.name;
                  return (
                    <button
                      key={`${c.scope}:${c.name}`}
                      type="button"
                      onClick={() => setSelected({ scope: c.scope, name: c.name, label: c.label })}
                      className={`w-full text-left px-3.5 py-2.5 transition-colors cursor-pointer border-l-2 ${
                        active
                          ? 'border-l-[var(--color-accent)] bg-[var(--color-surface-hover)]'
                          : 'border-l-transparent hover:bg-[var(--color-surface-hover)]/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-base truncate">{c.label}</span>
                        <ScopeBadge scope={c.scope} />
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-1 text-sm text-[var(--color-muted)]">
                        <span className="truncate" title={c.originalPath}>
                          {c.scope === 'house' && c.updatedAt
                            ? formatRelativeTime(c.updatedAt)
                            : c.originalPath}
                        </span>
                        <span className="shrink-0 whitespace-nowrap">
                          {c.scope !== 'house' && c.backedUp ? (
                            <span className="text-[var(--color-success)]">✓ backed up</span>
                          ) : (
                            `${c.fileCount} ${c.fileCount === 1 ? 'file' : 'files'}`
                          )}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right pane: compact file selector + Markdown preview/editor */}
          <section className="lg:col-span-8 bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-4 space-y-4">
            {selected ? (
              <>
                {/* Collection header + actions */}
                <div className="flex items-start justify-between gap-3 flex-wrap border-b border-[var(--color-border)] pb-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-xl font-bold truncate">{selected.label}</h2>
                      <ScopeBadge scope={selected.scope} />
                    </div>
                    <div className="text-sm font-mono text-[var(--color-muted)] truncate mt-0.5">
                      {sourcePathLabel(selected.scope, selected.name)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {selected.scope !== 'house' && (
                      <button
                        type="button"
                        onClick={() => {
                          const src = allSources.find(
                            (p) => p.scope === selected.scope && p.name === selected.name,
                          );
                          void handleBackupProject(selected.name, src?.houseName, selected.scope);
                        }}
                        disabled={busy}
                        className="px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] hover:border-[var(--color-accent)] disabled:opacity-50 cursor-pointer"
                      >
                        Back up to house
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      disabled={!draft}
                      className="px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] hover:border-[var(--color-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      {copied ? 'Copied!' : 'Copy'}
                    </button>
                    <a
                      href={`/api/memories?scope=${selected.scope}&name=${encodeURIComponent(selected.name)}&download=1`}
                      className="px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-accent)] hover:border-[var(--color-accent)]"
                    >
                      Download .md
                    </a>
                  </div>
                </div>

                {/* Compact file selector (capped height so content is always above the fold) */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-base font-bold text-[var(--color-accent)] uppercase tracking-wide">
                      Files ({files.length})
                    </span>
                    <div className="flex items-center gap-2 flex-wrap">
                      {files.length > 6 && (
                        <input
                          type="search"
                          value={fileQuery}
                          onChange={(e) => setFileQuery(e.target.value)}
                          placeholder="Filter files..."
                          aria-label="Filter files in collection"
                          className="px-2.5 py-1 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] placeholder:text-[var(--color-muted)] outline-none focus:border-[var(--color-accent)] w-44"
                        />
                      )}
                      {canWrite && !creatingFile && (
                        <button
                          type="button"
                          onClick={() => setCreatingFile(true)}
                          className="px-2.5 py-1 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] hover:border-[var(--color-accent)] cursor-pointer"
                        >
                          + New .md
                        </button>
                      )}
                    </div>
                  </div>

                  {creatingFile && (
                    <div className="flex items-center gap-2 flex-wrap p-2 rounded border border-[var(--color-border)] bg-[var(--color-background)]">
                      <input
                        type="text"
                        value={newFileName}
                        onChange={(e) => setNewFileName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleCreateFile();
                          if (e.key === 'Escape') setCreatingFile(false);
                        }}
                        placeholder="notes.md"
                        aria-label="New Markdown filename"
                        className="px-2.5 py-1 text-sm font-mono rounded border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)] flex-1 min-w-40"
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={() => void handleCreateFile()}
                        disabled={busy || !newFileName.trim()}
                        className="px-3 py-1 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-40 cursor-pointer"
                      >
                        Create
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCreatingFile(false);
                          setNewFileName('');
                        }}
                        className="px-2.5 py-1 text-sm rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  {files.length > 0 && (
                    <div className="max-h-28 overflow-y-auto flex items-center gap-1.5 flex-wrap p-2 rounded border border-[var(--color-border)] bg-[var(--color-background)]">
                      {visibleFiles.length === 0 ? (
                        <span className="text-sm text-[var(--color-muted)] px-1">
                          No files match &ldquo;{fileQuery}&rdquo;
                        </span>
                      ) : (
                        visibleFiles.map((f) => (
                          <button
                            key={f.file}
                            type="button"
                            onClick={() => pickFile(f)}
                            className={`px-2.5 py-1 text-sm rounded border font-mono transition-colors cursor-pointer ${
                              activeFile === f.file
                                ? 'border-[var(--color-accent)] bg-[var(--color-surface)] text-[var(--color-foreground)] font-semibold'
                                : 'border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)] hover:border-[var(--color-accent)]/50'
                            }`}
                          >
                            {f.file}
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>

                {/* Preview / Edit pane */}
                {activeFile && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <TabStrip
                        tabs={modeTabs}
                        value={mode}
                        onChange={setMode}
                        ariaLabel="Memory view mode"
                      />
                      <span className="text-sm font-mono text-[var(--color-muted)]">
                        {activeFile} · {lineCount} {lineCount === 1 ? 'line' : 'lines'}
                      </span>
                    </div>

                    {mode === 'preview' ? (
                      <div className="md-content text-base leading-relaxed p-4 rounded border border-[var(--color-border)] bg-[var(--color-background)] max-h-[52vh] overflow-y-auto">
                        {draft.trim() ? (
                          <Markdown remarkPlugins={MD_PLUGINS}>{draft}</Markdown>
                        ) : (
                          <p className="text-[var(--color-muted)] italic">Empty file.</p>
                        )}
                      </div>
                    ) : (
                      <textarea
                        value={draft}
                        readOnly={Boolean(activeFileObj?.readOnly)}
                        onChange={(e) => {
                          setDraft(e.target.value);
                          setDirty(true);
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault();
                            if (!busy && dirty && !activeFileObj?.readOnly) void handleSave();
                          }
                        }}
                        rows={18}
                        aria-label={`Edit ${activeFile}`}
                        className="w-full font-mono text-sm leading-relaxed p-3 rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
                      />
                    )}

                    <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                      <span className="text-sm text-[var(--color-muted)]">
                        {activeFileObj?.readOnly
                          ? 'Read-only source — click "Back up to house" to edit as Markdown'
                          : dirty
                            ? 'Unsaved edits · Ctrl+S to save'
                            : 'Saved on disk'}
                      </span>
                      {!activeFileObj?.readOnly && (
                        <div className="flex items-center gap-2">
                          {mode === 'preview' && (
                            <button
                              type="button"
                              onClick={() => setMode('edit')}
                              className="px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] hover:border-[var(--color-accent)] cursor-pointer"
                            >
                              Edit Markdown
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={handleSave}
                            disabled={busy || !dirty}
                            className="px-3.5 py-1.5 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-40 cursor-pointer"
                          >
                            Save {activeFile}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="text-base text-[var(--color-muted)] py-12 text-center">
                Select a project or backed-up house to read or edit its memories.
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
