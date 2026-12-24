'use client';

import { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { formatRelativeTime } from '@unturf/unfirehose/format';
import type { MemoryCollectionSummary, MemoryFile, MemoryScope } from '@/lib/memories';

interface CollectionsResponse {
  claudeProjects: MemoryCollectionSummary[];
  otherHarnesses?: MemoryCollectionSummary[];
  houses: MemoryCollectionSummary[];
  backupDir: string;
}

export default function MemoriesPage() {
  const { data, isLoading, mutate } = useSWR<CollectionsResponse>('/api/memories', fetcher);
  const [selected, setSelected] = useState<{ scope: MemoryScope; name: string; label: string } | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const claudeProjects = useMemo(() => data?.claudeProjects ?? [], [data?.claudeProjects]);
  const otherHarnesses = useMemo(() => data?.otherHarnesses ?? [], [data?.otherHarnesses]);
  const houses = useMemo(() => data?.houses ?? [], [data?.houses]);

  useEffect(() => {
    if (selected) return;
    const first = houses[0] ?? claudeProjects[0] ?? otherHarnesses[0];
    if (first) setSelected({ scope: first.scope, name: first.name, label: first.label });
  }, [selected, houses, claudeProjects, otherHarnesses]);

  const { data: detail, mutate: mutateDetail } = useSWR<{ files: MemoryFile[] }>(
    selected ? `/api/memories?scope=${selected.scope}&name=${encodeURIComponent(selected.name)}` : null,
    fetcher,
  );
  const files = detail?.files ?? [];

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
  }, [selected?.scope, selected?.name, files.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickFile = (f: MemoryFile) => {
    setActiveFile(f.file);
    setDraft(f.content);
    setDirty(false);
    setStatusMsg(null);
  };

  const handleSave = async () => {
    if (!selected || !activeFile) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save', scope: selected.scope, name: selected.name, file: activeFile, content: draft }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Save failed');
      setDirty(false);
      setStatusMsg(`Saved ${activeFile}`);
      await Promise.all([mutateDetail(), mutate()]);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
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
      setStatusMsg(`Backed up ${out.filesCopied} file(s) to ${out.destination}`);
      await mutate();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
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
      setStatusMsg(`Backed up ${out.projectsBackedUp} project(s) (${out.filesCopied} files) to ${out.destination}`);
      await mutate();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const allSources = [...claudeProjects, ...otherHarnesses];
  const unbackedCount = allSources.filter((p) => !p.backedUp).length;
  const activeFileObj = files.find((f) => f.file === activeFile) ?? null;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold">Memories</h1>
          <p className="text-sm text-[var(--color-muted)]">
            Your agent memories and context in plain Markdown — parked under{' '}
            <code className="text-xs">{data?.backupDir ?? '~/.unfirehose/memories'}</code> so you own and move them freely across any harness.
          </p>
        </div>
        {allSources.length > 0 && (
          <button
            onClick={handleBackupAll}
            disabled={busy}
            className="px-3 py-1.5 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-50"
          >
            {unbackedCount > 0 ? `Back up all (${unbackedCount} new)` : 'Refresh backup'}
          </button>
        )}
      </div>

      {statusMsg && (
        <div className="text-sm px-3 py-2 rounded border border-[var(--color-border)] bg-[var(--color-surface)]">
          {statusMsg}
        </div>
      )}

      {!isLoading && allSources.length === 0 && houses.length === 0 ? (
        <EmptyState
          what="No agent memories found yet."
          action="Memories from Claude Code, uncloseai-cli, Codex, Gemini, and ~/.unfirehose/memories/ appear here automatically."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-4 space-y-4">
            {houses.length > 0 && (
              <section className="space-y-1.5">
                <h2 className="text-xs font-bold uppercase tracking-wide text-[var(--color-muted)]">
                  Backed up ({houses.length})
                </h2>
                <div className="space-y-1">
                  {houses.map((h) => {
                    const active = selected?.scope === 'house' && selected.name === h.name;
                    return (
                      <button
                        key={`house:${h.name}`}
                        onClick={() => setSelected({ scope: 'house', name: h.name, label: h.label })}
                        className={`w-full text-left px-3 py-2 rounded border text-sm transition-colors ${
                          active
                            ? 'border-[var(--color-accent)] bg-[var(--color-surface)]'
                            : 'border-[var(--color-border)] hover:border-[var(--color-accent)]/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium truncate">{h.label}</span>
                          <span className="text-xs text-[var(--color-muted)] shrink-0">{h.fileCount} files</span>
                        </div>
                        {h.updatedAt && (
                          <div className="text-xs text-[var(--color-muted)] mt-0.5">
                            {formatRelativeTime(h.updatedAt)}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {otherHarnesses.length > 0 && (
              <section className="space-y-1.5">
                <h2 className="text-xs font-bold uppercase tracking-wide text-[var(--color-muted)]">
                  Other harnesses ({otherHarnesses.length})
                </h2>
                <div className="space-y-1 max-h-[35vh] overflow-auto pr-1">
                  {otherHarnesses.map((p) => {
                    const active = selected?.scope === p.scope && selected.name === p.name;
                    return (
                      <button
                        key={`${p.scope}:${p.name}`}
                        onClick={() => setSelected({ scope: p.scope, name: p.name, label: p.label })}
                        className={`w-full text-left px-3 py-2 rounded border text-sm transition-colors ${
                          active
                            ? 'border-[var(--color-accent)] bg-[var(--color-surface)]'
                            : 'border-[var(--color-border)] hover:border-[var(--color-accent)]/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium truncate">{p.label}</span>
                          <span className="text-[11px] font-mono text-[var(--color-muted)] shrink-0">
                            {p.scope}{p.backedUp ? ' · ✓' : ''}
                          </span>
                        </div>
                        <div className="text-xs text-[var(--color-muted)] truncate mt-0.5" title={p.originalPath}>
                          {p.fileCount} {p.fileCount === 1 ? 'entry' : 'entries'}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {claudeProjects.length > 0 && (
              <section className="space-y-1.5">
                <h2 className="text-xs font-bold uppercase tracking-wide text-[var(--color-muted)]">
                  Claude Code ({claudeProjects.length})
                </h2>
                <div className="space-y-1 max-h-[60vh] overflow-auto pr-1">
                  {claudeProjects.map((p) => {
                    const active = selected?.scope === 'claude' && selected.name === p.name;
                    return (
                      <button
                        key={`claude:${p.name}`}
                        onClick={() => setSelected({ scope: 'claude', name: p.name, label: p.label })}
                        className={`w-full text-left px-3 py-2 rounded border text-sm transition-colors ${
                          active
                            ? 'border-[var(--color-accent)] bg-[var(--color-surface)]'
                            : 'border-[var(--color-border)] hover:border-[var(--color-accent)]/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium truncate">{p.label}</span>
                          <span className={`text-[11px] shrink-0 ${p.backedUp ? 'text-green-400' : 'text-[var(--color-muted)]'}`}>
                            {p.backedUp ? '✓ backed up' : `${p.fileCount} files`}
                          </span>
                        </div>
                        <div className="text-xs text-[var(--color-muted)] truncate mt-0.5" title={p.originalPath}>
                          {p.originalPath}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>

          <div className="lg:col-span-8 bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-4 space-y-3">
            {selected ? (
              <>
                <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[var(--color-border)] pb-2">
                  <div>
                    <h2 className="font-bold text-base">{selected.label}</h2>
                    <div className="text-xs text-[var(--color-muted)]">
                      {selected.scope === 'house'
                        ? `~/.unfirehose/memories/${selected.name}/`
                        : selected.scope === 'claude'
                          ? `~/.claude/projects/${selected.name}/memory/`
                          : selected.scope === 'uncloseai'
                            ? `~/.uncloseai/memory/${selected.name}/memory.jsonl`
                            : selected.scope === 'codex'
                              ? '~/.codex/memories_1.sqlite'
                              : '~/.gemini/GEMINI.md'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {selected.scope !== 'house' && (
                      <button
                        onClick={() => {
                          const src = allSources.find((p) => p.scope === selected.scope && p.name === selected.name);
                          void handleBackupProject(selected.name, src?.houseName, selected.scope);
                        }}
                        disabled={busy}
                        className="px-2.5 py-1 text-xs font-medium rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] disabled:opacity-50"
                      >
                        Back up to house
                      </button>
                    )}
                    <a
                      href={`/api/memories?scope=${selected.scope}&name=${encodeURIComponent(selected.name)}&download=1`}
                      className="px-2.5 py-1 text-xs font-medium rounded border border-[var(--color-border)] text-[var(--color-accent)] hover:border-[var(--color-accent)]"
                    >
                      Download .md
                    </a>
                  </div>
                </div>

                {files.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {files.map((f) => (
                      <button
                        key={f.file}
                        onClick={() => pickFile(f)}
                        className={`px-2.5 py-1 text-xs rounded border font-mono ${
                          activeFile === f.file
                            ? 'border-[var(--color-accent)] bg-[var(--color-background)] text-[var(--color-foreground)]'
                            : 'border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
                        }`}
                      >
                        {f.file}
                      </button>
                    ))}
                  </div>
                )}

                {activeFile && (
                  <div className="space-y-2">
                    <textarea
                      value={draft}
                      readOnly={Boolean(activeFileObj?.readOnly)}
                      onChange={(e) => { setDraft(e.target.value); setDirty(true); }}
                      rows={18}
                      className="w-full font-mono text-sm p-3 rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
                    />
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-[var(--color-muted)]">
                        {activeFileObj?.readOnly
                          ? 'Read-only source — click "Back up to house" to edit as Markdown'
                          : dirty ? 'Unsaved edits' : 'Saved on disk'}
                      </span>
                      {!activeFileObj?.readOnly && (
                        <button
                          onClick={handleSave}
                          disabled={busy || !dirty}
                          className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-40"
                        >
                          Save {activeFile}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="text-sm text-[var(--color-muted)] py-8 text-center">
                Select a project or backed-up house to read or edit its memories.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
