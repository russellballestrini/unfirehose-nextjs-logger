'use client';

import { fetcher } from '@unturf/unfirehose-ui/fetcher';

import { useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { formatRelativeTime, formatTimestamp } from '@unturf/unfirehose/format';
import { humanDelta } from '@unturf/unfirehose/ago';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { HarnessPicker } from '@unturf/unfirehose-ui/HarnessPicker';
import { handleTabKeyDown } from '@unturf/unfirehose-ui/TabStrip';
import { harnessCommand } from '@unturf/unfirehose/harness-models';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Attachment {
  id: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  hash: string;
  createdAt: string;
}

interface Todo {
  id: number;
  uuid: string | null;
  content: string;
  status: string;
  activeForm: string | null;
  source: string;
  externalId: string | null;
  blockedBy: string[];
  sessionUuid: string | null;
  sessionDisplay: string | null;
  projectName: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  estimatedMinutes: number | null;
  tmuxSession: string | null;
  deployment: { tmuxSession: string; tmuxWindow: string | null; status: string; startedAt: string | null; stoppedAt: string | null } | null;
  attachments: Attachment[];
}

interface ProjectGroup {
  project: string;
  display: string;
  projectPath: string | null;
  todos: Todo[];
}

interface Counts {
  pending: number;
  inProgress: number;
  completed: number;
  total: number;
}

const TICKET_THRESHOLD = 15;
const COMPLETED_WINDOW_DAYS = 6;

const STATUS_COLUMNS = [
  { key: 'pending', label: 'Pending', color: '#fbbf24', icon: '○' },
  { key: 'in_progress', label: 'In Progress', color: '#60a5fa', icon: '◉' },
  { key: 'completed', label: 'Completed', color: '#22c55e', icon: '●' },
] as const;

const SOURCE_BADGE: Record<string, { label: string; color: string }> = {
  claude: { label: 'claude', color: '#a78bfa' },
  fetch: { label: 'fetch', color: '#60a5fa' },
  manual: { label: 'manual', color: '#34d399' },
};

const TIME_PRESETS = [5, 10, 15, 30, 60, 120];

/** A todo estimate as a span: "45m", "1h, 30m". */
function estimateLabel(minutes: number): string {
  return humanDelta(minutes * 60_000, { abbreviate: true, smallest: 'minute' });
}

/**
 * One ring of celebration particles, scattered once at module level.
 *
 * Module level rather than render, because Math.random() during render is
 * impure: the server and the client roll different numbers and React
 * discards the whole tree as a hydration mismatch. Rolling once at import
 * means both sides see the same ring.
 */
function powerupRing(
  count: number,
  { jitter, dist, spread, size, sizeVary, delay, delayVary }: {
    jitter: number; dist: number; spread: number;
    size: number; sizeVary: number; delay: number; delayVary: number;
  },
) {
  return Array.from({ length: count }, (_, i) => ({
    angle: (i / count) * Math.PI * 2 + Math.random() * jitter,
    dist: dist + Math.random() * spread,
    size: size + Math.random() * sizeVary,
    delay: delay + Math.random() * delayVary,
  }));
}

const POWERUP_INNER = powerupRing(16, { jitter: 0.3, dist: 30, spread: 25, size: 5, sizeVary: 5, delay: 0, delayVary: 0.05 });
const POWERUP_OUTER = powerupRing(24, { jitter: 0.2, dist: 70, spread: 60, size: 3, sizeVary: 4, delay: 0.05, delayVary: 0.1 });
const POWERUP_SPARKS = Array.from({ length: 10 }, () => {
  const angle = Math.random() * Math.PI * 2;
  return { angle, dist: 100 + Math.random() * 80, delay: Math.random() * 0.08 };
});
const PENDING_PARTICLES = Array.from({ length: 8 }, (_, i) => {
  const angle = (i / 8) * Math.PI * 2;
  return { angle, dist: 30 + Math.random() * 20, size: 3 + Math.random() * 3, delay: Math.random() * 0.1 };
});

// Power-up explosion: massive multi-ring particle burst with sparks and shockwave
function PowerUpBurst({ x, y, color }: { x: number; y: number; color: string }) {
  const inner = POWERUP_INNER;
  const outer = POWERUP_OUTER;
  const sparks = POWERUP_SPARKS;

  return (
    <div className="pointer-events-none fixed z-50" style={{ left: x, top: y }}>
      {/* Shockwave ring */}
      <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full powerup-shockwave" style={{ borderColor: color }} />
      {/* Central flash */}
      <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full powerup-flash" style={{ backgroundColor: color }} />
      {/* Inner particles */}
      {inner.map((p, i) => (
        <div key={`i${i}`} className="absolute rounded-full powerup-particle" style={{
          width: p.size, height: p.size, backgroundColor: color,
          left: -p.size / 2, top: -p.size / 2,
          '--px': `${Math.cos(p.angle) * p.dist}px`, '--py': `${Math.sin(p.angle) * p.dist}px`,
          animationDelay: `${p.delay}s`,
        } as React.CSSProperties} />
      ))}
      {/* Outer particles */}
      {outer.map((p, i) => (
        <div key={`o${i}`} className="absolute rounded-full powerup-particle-slow" style={{
          width: p.size, height: p.size, backgroundColor: color,
          left: -p.size / 2, top: -p.size / 2,
          '--px': `${Math.cos(p.angle) * p.dist}px`, '--py': `${Math.sin(p.angle) * p.dist}px`,
          animationDelay: `${p.delay}s`,
        } as React.CSSProperties} />
      ))}
      {/* Sparks — elongated streaks */}
      {sparks.map((s, i) => (
        <div key={`s${i}`} className="absolute powerup-spark" style={{
          backgroundColor: color,
          '--sx': `${Math.cos(s.angle) * s.dist}px`, '--sy': `${Math.sin(s.angle) * s.dist}px`,
          '--rot': `${s.angle}rad`,
          animationDelay: `${s.delay}s`,
        } as React.CSSProperties} />
      ))}
    </div>
  );
}

// Power-down flash: capacitor discharge — intense white flash then gone
function CapacitorFlash({ x, y }: { x: number; y: number }) {
  return (
    <div className="pointer-events-none fixed z-50" style={{ left: x, top: y }}>
      {/* Bright core flash */}
      <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full capacitor-core" />
      {/* Expanding ring */}
      <div className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full capacitor-ring" />
      {/* Screen flash overlay */}
      <div className="fixed inset-0 capacitor-screen" />
    </div>
  );
}

// Route to the right effect based on target column
function ParticleBurst({ x, y, color, targetStatus }: { x: number; y: number; color: string; targetStatus: string }) {
  if (targetStatus === 'in_progress') return <PowerUpBurst x={x} y={y} color={color} />;
  if (targetStatus === 'completed') return <CapacitorFlash x={x} y={y} />;
  // Fallback: small burst for pending
  const particles = PENDING_PARTICLES;
  return (
    <div className="pointer-events-none fixed z-50" style={{ left: x, top: y }}>
      {particles.map((p, i) => (
        <div key={i} className="absolute rounded-full powerup-particle" style={{
          width: p.size, height: p.size, backgroundColor: color,
          left: -p.size / 2, top: -p.size / 2,
          '--px': `${Math.cos(p.angle) * p.dist}px`, '--py': `${Math.sin(p.angle) * p.dist}px`,
          animationDelay: `${p.delay}s`,
        } as React.CSSProperties} />
      ))}
    </div>
  );
}

type BootAgentFn = (
  projectPath: string,
  key: string,
  prompt?: string,
  host?: string,
  todoIds?: number[],
  projectName?: string,
) => void;

type MeshNode = { hostname: string; reachable: boolean };
type BootResult = { key: string; msg: string } | null;

function canDropOnColumn(from: string, to: string): boolean {
  if (from === to) return false;
  if (from === 'pending' && to === 'in_progress') return true;
  if (from === 'in_progress' && (to === 'completed' || to === 'pending')) return true;
  return false;
}

function columnDropMeta(colKey: string): { gapColor: string; gapLabel: string } {
  if (colKey === 'in_progress') return { gapColor: 'var(--color-accent)', gapLabel: 'Drop to power up agent' };
  if (colKey === 'completed') return { gapColor: '#22c55e', gapLabel: 'Drop to mark done' };
  return { gapColor: 'var(--color-muted)', gapLabel: 'Drop to queue' };
}

function groupTodosForBoard(byProject: ProjectGroup[]) {
  const columns: Record<string, Todo[]> = { pending: [], in_progress: [], completed: [] };
  for (const group of byProject) {
    for (const todo of group.todos) {
      if (columns[todo.status]) columns[todo.status].push(todo);
    }
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - COMPLETED_WINDOW_DAYS);
  const cutoffStr = cutoff.toISOString();
  const recentCompleted = columns.completed.filter(t => (t.completedAt ?? t.updatedAt) >= cutoffStr);

  const completedByDay: Record<string, Todo[]> = {};
  for (const t of recentCompleted) {
    const day = (t.completedAt ?? t.updatedAt).slice(0, 10);
    if (!completedByDay[day]) completedByDay[day] = [];
    completedByDay[day].push(t);
  }
  const completedDays = Object.keys(completedByDay).sort().reverse();

  const openTodos = [...columns.pending, ...columns.in_progress];
  const unestimatedCount = openTodos.filter(t => t.estimatedMinutes === null).length;
  const totalEstMinutes = openTodos.reduce((s, t) => s + (t.estimatedMinutes ?? 0), 0);

  return { columns, recentCompleted, completedByDay, completedDays, unestimatedCount, totalEstMinutes };
}

function runDropSideEffects(
  todo: Todo,
  targetStatus: string,
  byProject: ProjectGroup[],
  bootAgent: BootAgentFn,
): void {
  if (targetStatus === 'in_progress' && todo.status === 'pending') {
    const group = byProject.find(g => g.todos.some(t => t.id === todo.id) && g.projectPath);
    if (group?.projectPath) {
      bootAgent(group.projectPath, `todo-${todo.id}`, todo.content, undefined, [todo.id], group.project);
    }
  }

  if (targetStatus === 'completed' && (todo.status === 'in_progress' || todo.deployment)) {
    const payload = todo.deployment?.tmuxSession
      ? { tmuxSession: todo.deployment.tmuxSession, tmuxWindow: todo.deployment.tmuxWindow }
      : { todoId: todo.id };
    fetch('/api/boot/finished', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }
}

function clearProjectQueryParam(): void {
  if (typeof window === 'undefined') return;
  const u = new URL(window.location.href);
  u.searchParams.delete('project');
  window.history.replaceState(null, '', u.toString());
}

function useMegaControls(fetchTodos: (showLoading?: boolean) => void) {
  const [megaStatus, setMegaStatus] = useState<any>(null);
  const [megaLoading, setMegaLoading] = useState(false);
  const [megaPanelOpen, setMegaPanelOpen] = useState(false);
  const [autoCull, setAutoCull] = useState(false);

  const megaDeploy = useCallback(async () => {
    setMegaLoading(true); setMegaPanelOpen(true);
    try {
      const res = await fetch('/api/boot/mega', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxAgents: 10 }) });
      setMegaStatus(await res.json());
    } catch (err) { setMegaStatus({ error: String(err) }); }
    setMegaLoading(false);
  }, []);

  const megaRefresh = useCallback(async () => {
    try { const res = await fetch('/api/boot/mega'); setMegaStatus(await res.json()); setMegaPanelOpen(true); }
    catch (err) { setMegaStatus({ error: String(err) }); }
  }, []);

  const megaCull = useCallback(async () => {
    setMegaLoading(true);
    try {
      const res = await fetch('/api/boot/mega', { method: 'DELETE' });
      const data = await res.json();
      setMegaStatus((prev: any) => ({ ...prev, cullResult: data }));
      setTimeout(() => { megaRefresh(); fetchTodos(); }, 500);
    } catch (err) { setMegaStatus({ error: String(err) }); }
    setMegaLoading(false);
  }, [megaRefresh, fetchTodos]);

  useEffect(() => {
    if (!autoCull) return;
    const interval = setInterval(async () => {
      try {
        await fetch('/api/boot/mega', { method: 'DELETE' });
        const res = await fetch('/api/boot/mega');
        const data = await res.json();
        setMegaStatus(data); setMegaPanelOpen(true); fetchTodos();
        if (data.active === 0) setAutoCull(false);
      } catch { /* silent */ }
    }, 60000);
    return () => clearInterval(interval);
  }, [autoCull, fetchTodos]);

  return { megaStatus, megaLoading, megaPanelOpen, setMegaPanelOpen, autoCull, setAutoCull, megaDeploy, megaRefresh, megaCull };
}

function TodoBoardHeader({
  harness, setHarness, customCmd, setCustomCmd, model, setModel,
  scoped, counts, projectFilter, onClearProjectFilter,
  view, setView, filter, setFilter, showCreateForm, setShowCreateForm,
  megaLoading, megaDeploy, megaRefresh, megaCull, autoCull, setAutoCull,
}: {
  harness: string; setHarness: (v: string) => void;
  customCmd: string; setCustomCmd: (v: string) => void;
  model: string; setModel: (v: string) => void;
  scoped: boolean; counts: Counts;
  projectFilter: string | null; onClearProjectFilter: () => void;
  view: 'kanban' | 'project'; setView: (v: 'kanban' | 'project') => void;
  filter: string; setFilter: (v: string) => void;
  showCreateForm: boolean; setShowCreateForm: (v: boolean) => void;
  megaLoading: boolean; megaDeploy: () => void; megaRefresh: () => void; megaCull: () => void;
  autoCull: boolean; setAutoCull: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-4 mb-4 flex-wrap">
      {/* Which harness and model every card on this board dispatches with. */}
      <HarnessPicker
        harness={harness} setHarness={setHarness}
        customCmd={customCmd} setCustomCmd={setCustomCmd}
        model={model} setModel={setModel}
      />
      {!scoped && <h1 className="text-xl font-bold">Todos</h1>}
      <div className="flex gap-2 text-sm">
        <span className="px-2 py-0.5 rounded bg-[var(--color-surface-hover)]">{counts.pending} pending</span>
        <span className="px-2 py-0.5 rounded bg-[var(--color-surface-hover)] text-yellow-400">{counts.inProgress} in progress</span>
        <span className="px-2 py-0.5 rounded bg-[var(--color-surface-hover)] text-green-400">{counts.completed} completed</span>
      </div>
      {projectFilter && !scoped && (
        <button
          type="button"
          aria-label={`Remove project filter ${projectFilter}`}
          onClick={onClearProjectFilter}
          className="px-2 py-0.5 rounded border border-[var(--color-accent)] text-sm text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 flex items-center gap-1"
          title="Remove project filter"
        >
          project: {projectFilter} <span aria-hidden="true" className="opacity-60">×</span>
        </button>
      )}
      <div className="ml-auto flex gap-2">
        {!scoped && (
          <div role="tablist" aria-label="Todo board view" className="flex gap-2">
            {([
              { v: 'kanban' as const, l: 'Kanban' },
              { v: 'project' as const, l: 'By Project' },
            ]).map((b) => (
              <button
                key={b.v}
                type="button"
                role="tab"
                aria-selected={view === b.v}
                tabIndex={view === b.v ? 0 : -1}
                onClick={() => setView(b.v)}
                onKeyDown={(e) => handleTabKeyDown(e, ['kanban', 'project'] as const, view, setView)}
                className={`px-3 py-1 text-sm rounded border cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${view === b.v ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}
              >
                {b.l}
              </button>
            ))}
          </div>
        )}
        <span aria-hidden="true" className="w-px bg-[var(--color-border)]" />
        {[
          { v: 'all', l: 'All' },
          { v: 'active', l: 'Active' },
        ].map(b => (
          <button key={b.v} type="button" aria-pressed={filter === b.v} onClick={() => setFilter(b.v)} className={`px-3 py-1 text-sm rounded border ${filter === b.v ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}>{b.l}</button>
        ))}
        <button type="button" aria-expanded={showCreateForm} onClick={() => setShowCreateForm(!showCreateForm)} className={`px-3 py-1 text-sm rounded border ${showCreateForm ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]'}`}>
          + Add Todo
        </button>
        <span className="w-px bg-[var(--color-border)]" />
        <button onClick={megaDeploy} disabled={megaLoading} className="px-3 py-1 text-sm rounded border border-[var(--color-error)] text-[var(--color-error)] hover:bg-[var(--color-error)]/10 disabled:opacity-50 font-bold">
          {megaLoading ? 'Deploying...' : 'Mega Deploy'}
        </button>
        <button onClick={megaRefresh} className="px-3 py-1 text-sm rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-accent)]">Status</button>
        <button onClick={megaCull} disabled={megaLoading} className="px-3 py-1 text-sm rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:border-green-400 hover:text-green-400 disabled:opacity-50">Cull</button>
        <label className="flex items-center gap-1 text-sm text-[var(--color-muted)] cursor-pointer">
          <input type="checkbox" checked={autoCull} onChange={(e) => setAutoCull(e.target.checked)} className="accent-green-400" />
          Auto
        </label>
      </div>
    </div>
  );
}

function CreateTodoForm({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [newContent, setNewContent] = useState('');
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const [creating, setCreating] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const createTodo = useCallback(async () => {
    if (!newContent.trim()) return;
    setCreating(true);
    try {
      const res = await fetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newContent.trim() }),
      });
      const data = await res.json();
      if (data.ok && newFiles.length > 0) {
        const form = new FormData();
        form.append('todoId', String(data.id));
        for (const f of newFiles) form.append('files', f);
        await fetch('/api/todos/attachments', { method: 'POST', body: form });
      }
      setNewContent('');
      setNewFiles([]);
      onClose();
      onCreated();
    } catch { /* silent */ }
    setCreating(false);
  }, [newContent, newFiles, onClose, onCreated]);

  return (
    <div className="mb-4 border border-[var(--color-border)] rounded-lg p-4 bg-[var(--color-surface)]">
      <h2 className="font-bold text-sm mb-3">New Todo</h2>
      <input
        type="text"
        aria-label="New todo description"
        value={newContent}
        onChange={(e) => setNewContent(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); createTodo(); } }}
        placeholder="What needs to be done?"
        className="w-full px-3 py-2 mb-3 rounded border border-[var(--color-border)] bg-[var(--color-background)] text-sm focus:outline-none focus:border-[var(--color-accent)]"
      />
      <div
        onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
        onDrop={(e) => { e.preventDefault(); e.stopPropagation(); const files = Array.from(e.dataTransfer.files); setNewFiles(prev => [...prev, ...files]); }}
        onClick={() => fileInputRef.current?.click()}
        className="border-2 border-dashed border-[var(--color-border)] rounded-lg p-4 text-center cursor-pointer hover:border-[var(--color-accent)] transition-colors mb-3"
      >
        <p className="text-sm text-[var(--color-muted)]">Drop files here or click to browse</p>
        <input ref={fileInputRef} aria-label="Attach files to todo" type="file" multiple className="hidden" onChange={(e) => { if (e.target.files) setNewFiles(prev => [...prev, ...Array.from(e.target.files!)]); }} />
      </div>
      {newFiles.length > 0 && (
        <div className="flex gap-2 mb-3 flex-wrap">
          {newFiles.map((f, i) => (
            <div key={i} className="flex items-center gap-1.5 px-2 py-1 rounded bg-[var(--color-surface-hover)] text-xs">
              {f.type.startsWith('image/') ? (
                // eslint-disable-next-line @next/next/no-img-element -- blob URL
                <img src={URL.createObjectURL(f)} alt={f.name} className="w-8 h-8 rounded object-cover" />
              ) : (
                <span className="text-[var(--color-muted)]">{f.name}</span>
              )}
              <button type="button" aria-label={`Remove attachment ${f.name}`} onClick={(e) => { e.stopPropagation(); setNewFiles(prev => prev.filter((_, j) => j !== i)); }} className="text-[var(--color-muted)] hover:text-[var(--color-error)]">&times;</button>
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <button onClick={createTodo} disabled={creating || !newContent.trim()} className="px-4 py-1.5 text-sm rounded bg-[var(--color-accent)] text-white font-bold hover:opacity-90 disabled:opacity-50">
          {creating ? 'Creating...' : 'Create'}
        </button>
        <button onClick={onClose} className="px-4 py-1.5 text-sm rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-muted)]">
          Cancel
        </button>
      </div>
    </div>
  );
}

function CompletedColumnList({
  completedDays,
  completedByDay,
  landedCardId,
}: {
  completedDays: string[];
  completedByDay: Record<string, Todo[]>;
  landedCardId: number | null;
}) {
  if (completedDays.length === 0) {
    return (
      <EmptyState
        compact
        kind="quiet"
        what={`Todos finished in the last ${COMPLETED_WINDOW_DAYS} days land here.`}
        action="None this week. Drop a card here to mark it done; older completions stay in our list view."
      />
    );
  }
  return (
    <>
      {completedDays.map(day => (
        <div key={day}>
          <div className="text-xs text-[var(--color-muted)] font-bold mb-1.5 mt-2">{day}</div>
          {completedByDay[day].map(todo => (
            <CompletedCard key={todo.id} todo={todo} landed={landedCardId === todo.id} />
          ))}
        </div>
      ))}
    </>
  );
}

function KanbanColumn({
  col,
  columnTodos,
  completedDays,
  completedByDay,
  byProject,
  draggedTodo,
  isOver,
  isPulsed,
  landedCardId,
  booting,
  bootResult,
  meshNodes,
  onDragOver,
  onDragLeave,
  onDrop,
  onUpdate,
  onDelete,
  onBoot,
  onDragStart,
  onDragEnd,
}: {
  col: (typeof STATUS_COLUMNS)[number];
  columnTodos: Todo[];
  completedDays: string[];
  completedByDay: Record<string, Todo[]>;
  byProject: ProjectGroup[];
  draggedTodo: Todo | null;
  isOver: boolean;
  isPulsed: boolean;
  landedCardId: number | null;
  booting: string | null;
  bootResult: BootResult;
  meshNodes: MeshNode[];
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onUpdate: (id: number, u: any) => void;
  onDelete: (id: number) => void;
  onBoot: BootAgentFn;
  onDragStart: (t: Todo) => void;
  onDragEnd: () => void;
}) {
  const validDrop = draggedTodo != null && canDropOnColumn(draggedTodo.status, col.key);
  const isCompleted = col.key === 'completed';
  const { gapColor, gapLabel } = columnDropMeta(col.key);
  const highlight = isOver && validDrop;

  return (
    <div
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      data-kanban-col={col.key}
      className={`rounded-xl p-3 transition-all duration-300 min-h-[200px] ${
        highlight ? 'scale-[1.01]' : isPulsed ? 'column-drop-pulse' : ''
      }`}
      style={highlight ? { outline: `2px solid ${gapColor}`, outlineOffset: '-2px', borderRadius: '12px' } : undefined}
    >
      {/* Column header */}
      <div className="flex items-center gap-2 mb-4 pb-2 border-b-2" style={{ borderBottomColor: col.color }}>
        <span className="text-lg" style={{ color: col.color }}>{col.icon}</span>
        <h2 className="font-bold text-sm">{col.label}</h2>
        {isCompleted && <span className="text-xs text-[var(--color-muted)]">last {COMPLETED_WINDOW_DAYS}d</span>}
        <span className="text-xs text-[var(--color-muted)] ml-auto tabular-nums">{columnTodos.length}</span>
      </div>

      {/* Drop zone at top of column */}
      {highlight && (
        <div className="mb-2">
          <InsertionGap color={gapColor} label={gapLabel} />
        </div>
      )}

      {/* Cards — scrollable to prevent layout shift */}
      <div className="space-y-2 overflow-y-auto max-h-[calc(100vh-220px)] pr-1">
        {isCompleted ? (
          <CompletedColumnList completedDays={completedDays} completedByDay={completedByDay} landedCardId={landedCardId} />
        ) : (
          <>
            {columnTodos.map((todo) => {
              const group = byProject.find(g => g.project === todo.projectName);
              return (
                <KanbanCard
                  key={todo.id}
                  todo={todo}
                  onUpdate={onUpdate} onDelete={onDelete}
                  projectPath={group?.projectPath ?? null}
                  onBoot={onBoot} booting={booting} bootResult={bootResult}
                  onDragStart={onDragStart} onDragEnd={onDragEnd}
                  isDragging={draggedTodo?.id === todo.id}
                  landed={landedCardId === todo.id}
                  meshNodes={meshNodes}
                />
              );
            })}
            {columnTodos.length === 0 && !validDrop && (
              <EmptyState
                compact
                kind="quiet"
                what={col.key === 'in_progress' ? 'Todos an agent is working on appear here.' : 'Todos waiting for work appear here.'}
                action={col.key === 'in_progress' ? 'Drag a pending card here to boot an agent on it.' : 'Nothing queued. Add a todo, or drag one back to queue it.'}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ProjectGroupView({
  byProject,
  meshNodes,
  booting,
  onBoot,
}: {
  byProject: ProjectGroup[];
  meshNodes: MeshNode[];
  booting: string | null;
  onBoot: BootAgentFn;
}) {
  const [hideCompleted, setHideCompleted] = useState(true);
  const allCompleted = hideCompleted && byProject.every(g => g.todos.every(t => t.status === 'completed'));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-sm text-[var(--color-muted)] cursor-pointer">
          <input type="checkbox" checked={hideCompleted} onChange={(e) => setHideCompleted(e.target.checked)} className="accent-[var(--color-accent)]" />
          Hide completed
        </label>
      </div>
      {allCompleted && (
        <EmptyState
          kind="quiet"
          what="Open todos appear here, grouped by project."
          action="Every todo here is completed."
          onWiden={() => setHideCompleted(false)}
          widenLabel="Show completed"
        />
      )}
      {byProject.map(group => {
        const visibleTodos = hideCompleted ? group.todos.filter(t => t.status !== 'completed') : group.todos;
        if (visibleTodos.length === 0) return null;
        const groupEst = visibleTodos.filter(t => t.status !== 'completed').reduce((s, t) => s + (t.estimatedMinutes ?? 0), 0);
        return (
          <div key={group.project} className="border border-[var(--color-border)] rounded-lg p-4">
            <div className="flex items-center gap-2">
              <Link href={`/projects/${encodeURIComponent(group.project)}`} className="font-medium hover:text-[var(--color-accent)] transition-colors">{group.display}</Link>
              <span className="text-sm text-[var(--color-muted)]">{visibleTodos.length} todos</span>
              {groupEst > 0 && <span className="text-sm text-[var(--color-muted)]">~{estimateLabel(groupEst)}</span>}
              <Link href={`/todos?project=${encodeURIComponent(group.project)}`} className="text-xs text-[var(--color-accent)] hover:underline">focus</Link>
              {group.projectPath && (
                <ProjectDeployButton
                  group={group}
                  meshNodes={meshNodes}
                  booting={booting}
                  onBoot={onBoot}
                />
              )}
            </div>
            <div className="mt-3 space-y-1">
              {visibleTodos.slice(0, 15).map(todo => (
                <div key={todo.id} className="flex items-center gap-2 text-sm">
                  <StatusDot status={todo.status} />
                  <Link href={`/todos/${todo.id}`} className="font-mono text-xs text-[var(--color-muted)] hover:text-[var(--color-accent)] shrink-0">#{todo.id}</Link>
                  {todo.uuid && <Link href={`/todos/${todo.id}`} className="font-mono text-xs opacity-50 hover:opacity-100 hover:text-[var(--color-accent)] shrink-0">{todo.uuid.slice(-8)}</Link>}
                  <Link href={`/todos/${todo.id}`} className="flex-1 truncate hover:text-[var(--color-accent)]">{todo.content}</Link>
                  {todo.estimatedMinutes !== null && <span className={`text-xs shrink-0 ${todo.estimatedMinutes > TICKET_THRESHOLD ? 'text-yellow-400' : 'text-[var(--color-muted)]'}`}>{todo.estimatedMinutes}m</span>}
                  <SourceBadge source={todo.source} />
                  <span className="text-xs text-[var(--color-muted)] shrink-0">{formatRelativeTime(todo.updatedAt)}</span>
                </div>
              ))}
              {visibleTodos.length > 15 && <p className="text-sm text-[var(--color-muted)]">+{visibleTodos.length - 15} more</p>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function TodoTriageSummary({
  loading,
  total,
  totalEstMinutes,
  unestimatedCount,
  draggedTodo,
}: {
  loading: boolean;
  total: number;
  totalEstMinutes: number;
  unestimatedCount: number;
  draggedTodo: Todo | null;
}) {
  if (loading || total === 0) return null;
  return (
    <div className="flex gap-4 mb-6 text-sm text-[var(--color-muted)]">
      {totalEstMinutes > 0 && <span>~{estimateLabel(totalEstMinutes)} remaining</span>}
      {unestimatedCount > 0 && <span>{unestimatedCount} unestimated</span>}
      {draggedTodo && (
        <span className="text-[var(--color-accent)] font-bold animate-pulse">
          Drag to In Progress to boot agent — drop on Completed to finish
        </span>
      )}
    </div>
  );
}

function TodoBoardContent({
  loading,
  counts,
  projectFilter,
  view,
  onOpenCreate,
  columns,
  recentCompleted,
  completedDays,
  completedByDay,
  byProject,
  draggedTodo,
  dragOverColumn,
  setDragOverColumn,
  pulsedColumn,
  landedCardId,
  booting,
  bootResult,
  meshNodes,
  handleDrop,
  updateTodo,
  deleteTodo,
  bootAgent,
  handleDragStart,
  handleDragEnd,
}: {
  loading: boolean;
  counts: Counts;
  projectFilter: string | null;
  view: 'kanban' | 'project';
  onOpenCreate: () => void;
  columns: Record<string, Todo[]>;
  recentCompleted: Todo[];
  completedDays: string[];
  completedByDay: Record<string, Todo[]>;
  byProject: ProjectGroup[];
  draggedTodo: Todo | null;
  dragOverColumn: string | null;
  setDragOverColumn: (v: string | null) => void;
  pulsedColumn: string | null;
  landedCardId: number | null;
  booting: string | null;
  bootResult: BootResult;
  meshNodes: MeshNode[];
  handleDrop: (targetStatus: string, e: React.DragEvent) => void;
  updateTodo: (id: number, u: any) => void;
  deleteTodo: (id: number) => void;
  bootAgent: BootAgentFn;
  handleDragStart: (t: Todo) => void;
  handleDragEnd: () => void;
}) {
  if (loading) return <p className="text-[var(--color-muted)]">Loading...</p>;
  if (counts.total === 0) {
    return (
      <EmptyState
        what={`Todos ${projectFilter ? 'for this project ' : ''}will appear here, in pending, in progress and completed columns.`}
        action={<>
          Our agents write them as they plan, and ingestion picks them up from every session — or press
          <button
            onClick={onOpenCreate}
            className="mx-1 px-2 py-0.5 rounded border border-[var(--color-accent)] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10"
          >+ Add Todo</button>
          to write one.
        </>}
        link={{ href: '/projects', label: 'Projects' }}
      />
    );
  }
  if (view !== 'kanban') {
    return <ProjectGroupView byProject={byProject} meshNodes={meshNodes} booting={booting} onBoot={bootAgent} />;
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6 items-start">
      {STATUS_COLUMNS.map(col => (
        <KanbanColumn
          key={col.key}
          col={col}
          columnTodos={col.key === 'completed' ? recentCompleted : (columns[col.key] ?? [])}
          completedDays={completedDays}
          completedByDay={completedByDay}
          byProject={byProject}
          draggedTodo={draggedTodo}
          isOver={dragOverColumn === col.key}
          isPulsed={pulsedColumn === col.key}
          landedCardId={landedCardId}
          booting={booting}
          bootResult={bootResult}
          meshNodes={meshNodes}
          onDragOver={(e) => {
            if (!draggedTodo || !canDropOnColumn(draggedTodo.status, col.key)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setDragOverColumn(col.key);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setDragOverColumn(null);
            }
          }}
          onDrop={(e) => { e.preventDefault(); handleDrop(col.key, e); }}
          onUpdate={updateTodo}
          onDelete={deleteTodo}
          onBoot={bootAgent}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
        />
      ))}
    </div>
  );
}

/**
 * The todo board, for every project or for one.
 *
 * There used to be two: this, and a read-only list on the project page that
 * could show todos but never create one — so a project with no todos was a
 * dead end with a link out. One board, two mounts.
 */
export function TodoBoard({ project }: { project?: string } = {}) {
  const [byProject, setByProject] = useState<ProjectGroup[]>([]);
  const [counts, setCounts] = useState<Counts>({ pending: 0, inProgress: 0, completed: 0, total: 0 });
  const [filter, setFilter] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<'kanban' | 'project'>('kanban');
  // ?project=<name> pre-filters to a single project. Read on mount; updated by chip dismiss.
  const [projectFilter, setProjectFilter] = useState<string | null>(() => {
    if (project) return project;
    if (typeof window === 'undefined') return null;
    const v = new URLSearchParams(window.location.search).get('project');
    return v ? decodeURIComponent(v) : null;
  });
  const scoped = !!project;
  const [bootResult, setBootResult] = useState<BootResult>(null);
  const [booting, setBooting] = useState<string | null>(null);
  const [harness, setHarness] = useState('claude');
  const [customCmd, setCustomCmd] = useState('');
  const [model, setModel] = useState('');
  const [truncated, setTruncated] = useState<{ shown: number; limit: number } | null>(null);
  const [draggedTodo, setDraggedTodo] = useState<Todo | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<string | null>(null);
  const [landedCardId, setLandedCardId] = useState<number | null>(null);
  const [pulsedColumn, setPulsedColumn] = useState<string | null>(null);
  const [burst, setBurst] = useState<{ x: number; y: number; color: string; targetStatus: string } | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  const { data: meshData } = useSWR('/api/mesh', fetcher, { refreshInterval: 30000 });
  const meshNodes: MeshNode[] = meshData?.nodes ?? [];

  const fetchTodos = useCallback((showLoading = true) => {
    if (showLoading) setLoading(true);
    const qs = new URLSearchParams();
    if (filter === 'active') qs.set('status', 'pending,in_progress');
    if (projectFilter) qs.set('project', projectFilter);
    const suffix = qs.toString() ? `?${qs}` : '';
    fetch(`/api/todos${suffix}`)
      .then(r => r.json())
      .then(data => {
        if (data.error) throw new Error(data.error);
        setByProject(data.byProject ?? []);
        setCounts(data.counts ?? { pending: 0, inProgress: 0, completed: 0, total: 0 });
        setTruncated(data.truncated ? { shown: (data.todos ?? []).length, limit: data.limit } : null);
      })
      .catch(() => {
        setByProject([]);
        setCounts({ pending: 0, inProgress: 0, completed: 0, total: 0 });
      })
      .finally(() => setLoading(false));
  }, [filter, projectFilter]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- data fetching on mount
  useEffect(() => { fetchTodos(true); }, [fetchTodos]);

  const mega = useMegaControls(fetchTodos);

  const updateTodo = useCallback(async (id: number, updates: { estimatedMinutes?: number; status?: string; content?: string }) => {
    setByProject(prev => prev.map(group => ({
      ...group,
      todos: group.todos.map(t => t.id === id ? { ...t, ...updates } : t),
    })));
    await fetch('/api/todos', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...updates }),
    });
    fetchTodos(false);
  }, [fetchTodos]);

  const deleteTodo = useCallback(async (id: number) => {
    setByProject(prev => prev.map(group => ({
      ...group,
      todos: group.todos.filter(t => t.id !== id),
    })));
    await fetch('/api/todos', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    fetchTodos(false);
  }, [fetchTodos]);

  const bootAgent: BootAgentFn = useCallback(async (projectPath, key, prompt, host, todoIds, projectName) => {
    setBooting(key);
    setBootResult(null);
    try {
      const body: any = {
        projectPath, yolo: true, prompt,
        harness: harnessCommand(harness, customCmd),
        harnessKey: harness,
        model: model || undefined,
      };
      if (host && host !== 'localhost') body.host = host;
      if (todoIds?.length) body.todoIds = todoIds;
      if (projectName) body.projectName = projectName;
      const res = await fetch('/api/boot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await res.json();
      const hostTag = host && host !== 'localhost' ? ` @${host}` : '';
      const errDetail = result.detail ? ` — ${result.detail}` : '';
      setBootResult({
        key,
        msg: result.success ? `tmux: ${result.tmuxSession}${hostTag}` : `Error: ${result.error}${errDetail}`,
      });
      if (result.success) setTimeout(() => fetchTodos(false), 1000);
    } catch (err) {
      setBootResult({ key, msg: `Error: ${String(err)}` });
    }
    setBooting(null);
  }, [fetchTodos, harness, customCmd, model]);

  const { columns, recentCompleted, completedByDay, completedDays, unestimatedCount, totalEstMinutes } = groupTodosForBoard(byProject);

  const handleDragStart = useCallback((todo: Todo) => { setDraggedTodo(todo); }, []);
  const handleDragEnd = useCallback(() => { setDraggedTodo(null); setDragOverColumn(null); }, []);

  const handleDrop = useCallback(async (targetStatus: string, e: React.DragEvent) => {
    if (!draggedTodo || !canDropOnColumn(draggedTodo.status, targetStatus)) {
      setDraggedTodo(null); setDragOverColumn(null);
      return;
    }

    const todo = draggedTodo;
    setDraggedTodo(null);
    setDragOverColumn(null);

    const accent = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim();
    const burstColor = targetStatus === 'in_progress' ? accent : targetStatus === 'completed' ? '#ffffff' : '#a1a1aa';
    setBurst({ x: e.clientX, y: e.clientY, color: burstColor, targetStatus });
    setTimeout(() => setBurst(null), targetStatus === 'in_progress' ? 1000 : 600);

    setLandedCardId(todo.id);
    setPulsedColumn(targetStatus);
    setTimeout(() => { setLandedCardId(null); setPulsedColumn(null); }, 700);

    await updateTodo(todo.id, { status: targetStatus });
    runDropSideEffects(todo, targetStatus, byProject, bootAgent);
  }, [draggedTodo, updateTodo, byProject, bootAgent]);

  return (
    <div className="p-6">
      <PageContext
        pageType="todos"
        summary={`Todos. ${counts.total} total, ${counts.pending} pending, ${counts.inProgress} in progress.`}
        metrics={{ pending: counts.pending, in_progress: counts.inProgress, completed: counts.completed, total: counts.total }}
      />

      {burst && <ParticleBurst x={burst.x} y={burst.y} color={burst.color} targetStatus={burst.targetStatus} />}

      <TodoBoardHeader
        harness={harness} setHarness={setHarness}
        customCmd={customCmd} setCustomCmd={setCustomCmd}
        model={model} setModel={setModel}
        scoped={scoped} counts={counts}
        projectFilter={projectFilter}
        onClearProjectFilter={() => { setProjectFilter(null); clearProjectQueryParam(); }}
        view={view} setView={setView}
        filter={filter} setFilter={setFilter}
        showCreateForm={showCreateForm} setShowCreateForm={setShowCreateForm}
        megaLoading={mega.megaLoading} megaDeploy={mega.megaDeploy}
        megaRefresh={mega.megaRefresh} megaCull={mega.megaCull}
        autoCull={mega.autoCull} setAutoCull={mega.setAutoCull}
      />

      {mega.megaPanelOpen && mega.megaStatus && (
        <MegaPanel megaStatus={mega.megaStatus} onClose={() => mega.setMegaPanelOpen(false)} />
      )}

      {showCreateForm && (
        <CreateTodoForm onClose={() => setShowCreateForm(false)} onCreated={() => fetchTodos()} />
      )}

      <TodoTriageSummary
        loading={loading}
        total={counts.total}
        totalEstMinutes={totalEstMinutes}
        unestimatedCount={unestimatedCount}
        draggedTodo={draggedTodo}
      />

      {truncated && (
        <div className="text-xs text-[var(--color-muted)] mb-2">
          Showing the {truncated.shown} most recently touched of {counts.total.toLocaleString()}.
          Open a project to see all of its todos.
        </div>
      )}

      <TodoBoardContent
        loading={loading}
        counts={counts}
        projectFilter={projectFilter}
        view={view}
        onOpenCreate={() => setShowCreateForm(true)}
        columns={columns}
        recentCompleted={recentCompleted}
        completedDays={completedDays}
        completedByDay={completedByDay}
        byProject={byProject}
        draggedTodo={draggedTodo}
        dragOverColumn={dragOverColumn}
        setDragOverColumn={setDragOverColumn}
        pulsedColumn={pulsedColumn}
        landedCardId={landedCardId}
        booting={booting}
        bootResult={bootResult}
        meshNodes={meshNodes}
        handleDrop={handleDrop}
        updateTodo={updateTodo}
        deleteTodo={deleteTodo}
        bootAgent={bootAgent}
        handleDragStart={handleDragStart}
        handleDragEnd={handleDragEnd}
      />
    </div>
  );
}

function buildDragClone(el: HTMLElement): HTMLElement {
  const clone = el.cloneNode(true) as HTMLElement;
  clone.style.width = `${el.offsetWidth}px`;
  clone.style.transform = 'rotate(3deg) scale(1.05)';
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim();
  clone.style.boxShadow = `0 25px 50px rgba(0,0,0,0.5), 0 0 30px ${accent}66`;
  clone.style.borderRadius = '12px';
  clone.style.position = 'absolute';
  clone.style.left = '-9999px';
  clone.style.top = '-9999px';
  clone.style.zIndex = '9999';
  document.body.appendChild(clone);
  return clone;
}

function cardSurfaceClass(isDragging: boolean, landed: boolean): string {
  if (isDragging) return 'border-2 border-dashed border-[var(--color-muted)]/40 bg-[var(--color-surface)]/30 shadow-none [&>*]:opacity-20';
  if (landed) return 'card-landed bg-[var(--color-surface)]';
  return 'bg-[var(--color-surface)] cursor-grab active:cursor-grabbing hover:shadow-xl hover:-translate-y-0.5 active:scale-[1.03] active:rotate-1';
}

function cardToneClass(isDragging: boolean, needsTicket: boolean, isActive: boolean): string {
  if (isDragging) return '';
  if (needsTicket) return 'border-yellow-400/40 bg-yellow-400/[0.03]';
  if (isActive) return 'border-blue-400/50 shadow-[0_0_12px_#60a5fa] shadow-lg';
  return 'border-[var(--color-border)] shadow-md hover:border-[var(--color-muted)]';
}

const DEPLOY_DOT: Record<string, string> = { running: 'bg-blue-400 animate-pulse', completed: 'bg-green-400' };
const DEPLOY_TEXT: Record<string, string> = { running: 'text-blue-400', completed: 'text-green-400' };

function CardDeploymentStatus({ todo, isActive }: { todo: Todo; isActive: boolean }) {
  if (todo.deployment) {
    const dep = todo.deployment;
    const dotClass = DEPLOY_DOT[dep.status] ?? 'bg-red-400';
    const textClass = DEPLOY_TEXT[dep.status] ?? 'text-red-400';
    const winQuery = dep.tmuxWindow ? `?window=${encodeURIComponent(dep.tmuxWindow)}` : '';
    return (
      <div className="flex items-center gap-1.5 mb-2 text-xs">
        <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} />
        <span className={`font-bold ${textClass}`}>{dep.status.toUpperCase()}</span>
        {dep.startedAt && <span className="text-[var(--color-muted)]">{formatRelativeTime(dep.startedAt)}</span>}
        {dep.tmuxSession && (
          <Link
            href={`/tmux/${encodeURIComponent(dep.tmuxSession)}${winQuery}`}
            onClick={(e) => e.stopPropagation()}
            className="font-mono text-[var(--color-accent)] hover:underline"
          >
            {dep.tmuxSession}{dep.tmuxWindow ? `:${dep.tmuxWindow}` : ''}
          </Link>
        )}
      </div>
    );
  }
  if (!isActive) return null;
  return (
    <div className="flex items-center gap-1.5 mb-2">
      <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
      <span className="text-xs font-bold text-blue-400">RUNNING</span>
    </div>
  );
}

function CardContentEditor({
  todo,
  editing,
  setEditing,
  onUpdate,
}: {
  todo: Todo;
  editing: boolean;
  setEditing: (v: boolean) => void;
  onUpdate: (id: number, u: any) => void;
}) {
  const [editText, setEditText] = useState(todo.content);

  const commit = () => {
    if (editText.trim() && editText !== todo.content) {
      onUpdate(todo.id, { content: editText.trim() });
    }
    setEditing(false);
  };

  if (!editing) {
    return (
      <p className="font-medium mb-2 leading-snug cursor-text" onClick={(e) => { e.stopPropagation(); setEditing(true); }}>
        {todo.content}
      </p>
    );
  }

  return (
    <textarea
      value={editText}
      onChange={(e) => setEditText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { setEditText(todo.content); setEditing(false); }
      }}
      onBlur={commit}
      autoFocus
      rows={3}
      className="w-full font-medium mb-2 leading-snug text-sm bg-[var(--color-background)] border border-[var(--color-accent)] rounded px-2 py-1 focus:outline-none resize-y"
      onClick={(e) => e.stopPropagation()}
    />
  );
}

function CardAttachments({ attachments }: { attachments: Attachment[] | undefined }) {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className="flex gap-1.5 mb-2 flex-wrap">
      {attachments.map(a => (
        a.mimeType.startsWith('image/') ? (
          <a key={a.id} href={`/api/todos/attachments/${a.hash}`} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>
            {/* eslint-disable-next-line @next/next/no-img-element -- content-addressed attachment */}
            <img src={`/api/todos/attachments/${a.hash}`} alt={a.filename} className="w-8 h-8 rounded object-cover border border-[var(--color-border)]" />
          </a>
        ) : (
          <a key={a.id} href={`/api/todos/attachments/${a.hash}`} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}
            className="text-xs px-1.5 py-0.5 rounded bg-[var(--color-surface-hover)] text-[var(--color-muted)] hover:text-[var(--color-accent)]">
            {a.filename}
          </a>
        )
      ))}
    </div>
  );
}

function CardEstimate({
  todo,
  needsTicket,
  onUpdate,
}: {
  todo: Todo;
  needsTicket: boolean;
  onUpdate: (id: number, u: any) => void;
}) {
  const [showEstimate, setShowEstimate] = useState(false);

  return (
    <>
      <div className="flex items-center gap-1.5 mb-2">
        <span
          className={`text-xs px-1.5 py-0.5 rounded cursor-pointer transition-colors ${needsTicket ? 'bg-yellow-400/20 text-yellow-400 hover:bg-yellow-400/30' : 'bg-[var(--color-surface-hover)] text-[var(--color-muted)] hover:text-[var(--color-foreground)]'}`}
          onClick={(e) => { e.stopPropagation(); setShowEstimate(!showEstimate); }}
        >
          {todo.estimatedMinutes !== null ? `~${todo.estimatedMinutes}m` : '?m'}
        </span>
        {needsTicket && <span className="text-xs px-1.5 py-0.5 rounded bg-yellow-400/20 text-yellow-400 font-bold">ticket</span>}
      </div>

      {showEstimate && (
        <div className="flex gap-1 mb-2 flex-wrap">
          {TIME_PRESETS.map(m => (
            <button key={m} onClick={(e) => { e.stopPropagation(); onUpdate(todo.id, { estimatedMinutes: m }); setShowEstimate(false); }}
              className={`text-xs px-1.5 py-0.5 rounded border transition-colors cursor-pointer ${m > TICKET_THRESHOLD ? 'border-yellow-400/40 text-yellow-400 hover:bg-yellow-400/10' : 'border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-accent)]'}`}
            >{m}m</button>
          ))}
        </div>
      )}
    </>
  );
}

function NodePickerDropdown({
  meshNodes,
  align,
  disableUnreachable,
  onSelect,
}: {
  meshNodes: MeshNode[];
  align: 'left' | 'right';
  disableUnreachable?: boolean;
  onSelect: (host: string) => void;
}) {
  return (
    <div
      className={`absolute z-50 top-full mt-1 ${align === 'left' ? 'left-0' : 'right-0'} bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg shadow-xl py-1 min-w-[140px]`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        onClick={() => onSelect('localhost')}
        className="w-full text-left px-3 py-1.5 text-xs hover:bg-[var(--color-surface-hover)] flex items-center gap-2 cursor-pointer"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-green-400" />
        localhost
      </button>
      {/* Unreachable nodes stay listed but cannot be chosen when disableUnreachable is set. */}
      {meshNodes.filter(n => n.hostname !== 'localhost').map(n => (
        <button
          key={n.hostname}
          disabled={disableUnreachable ? n.reachable === false : undefined}
          title={disableUnreachable && n.reachable === false ? `${n.hostname} did not answer its last probe` : undefined}
          onClick={() => onSelect(n.hostname)}
          className="w-full text-left px-3 py-1.5 text-xs hover:bg-[var(--color-surface-hover)] flex items-center gap-2 cursor-pointer"
        >
          <span className={`w-1.5 h-1.5 rounded-full ${n.reachable ? 'bg-green-400' : 'bg-red-400'}`} />
          {n.hostname}
        </button>
      ))}
    </div>
  );
}

function CardDeployMenu({
  todo,
  projectPath,
  bootKey,
  booting,
  meshNodes,
  onUpdate,
  onBoot,
}: {
  todo: Todo;
  projectPath: string;
  bootKey: string;
  booting: string | null;
  meshNodes: MeshNode[];
  onUpdate: (id: number, u: any) => void;
  onBoot: BootAgentFn;
}) {
  const [showNodePicker, setShowNodePicker] = useState(false);

  return (
    <div className="relative">
      <button
        onClick={(e) => { e.stopPropagation(); setShowNodePicker(!showNodePicker); }}
        disabled={booting === bootKey}
        className="px-1.5 py-0.5 text-xs font-bold bg-[var(--color-accent)] text-white rounded hover:opacity-90 disabled:opacity-50 cursor-pointer"
      >
        {booting === bootKey ? '...' : 'Deploy'}
      </button>
      {showNodePicker && (
        <NodePickerDropdown
          meshNodes={meshNodes}
          align="left"
          disableUnreachable
          onSelect={(host) => {
            onUpdate(todo.id, { status: 'in_progress' });
            onBoot(projectPath, bootKey, todo.content, host, [todo.id], todo.projectName);
            setShowNodePicker(false);
          }}
        />
      )}
    </div>
  );
}

function CardDeleteControl({ onConfirm }: { onConfirm: () => void }) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!confirmDelete) {
    return (
      <button
        onClick={(e) => { e.stopPropagation(); setConfirmDelete(true); }}
        className="px-1.5 py-0.5 text-xs text-[var(--color-muted)] rounded border border-[var(--color-border)] hover:border-[var(--color-error)] hover:text-[var(--color-error)] shrink-0 cursor-pointer"
      >
        Del
      </button>
    );
  }

  return (
    <span className="flex items-center gap-1 shrink-0">
      <button
        onClick={(e) => { e.stopPropagation(); onConfirm(); setConfirmDelete(false); }}
        className="px-1.5 py-0.5 text-xs font-bold bg-[var(--color-error)] text-white rounded hover:opacity-90 cursor-pointer"
      >
        Confirm
      </button>
      <button
        onClick={(e) => { e.stopPropagation(); setConfirmDelete(false); }}
        className="px-1.5 py-0.5 text-xs text-[var(--color-muted)] rounded border border-[var(--color-border)] hover:border-[var(--color-muted)] cursor-pointer"
      >
        Cancel
      </button>
    </span>
  );
}

function CardBootResult({ bootResult, bootKey }: { bootResult: BootResult; bootKey: string }) {
  if (bootResult?.key !== bootKey) return null;
  const isError = bootResult.msg.startsWith('Error');
  const isTmux = bootResult.msg.startsWith('tmux: ');
  return (
    <div className={`mt-2 text-xs font-mono px-2 py-1 rounded ${isError ? 'text-[var(--color-error)] bg-[var(--color-error)]/10' : 'text-[var(--color-accent)] bg-[var(--color-accent)]/10'}`}>
      {isTmux ? (
        <Link href={`/tmux/${encodeURIComponent(bootResult.msg.slice(6))}`} className="hover:underline" onClick={(e) => e.stopPropagation()}>
          {bootResult.msg} →
        </Link>
      ) : bootResult.msg}
    </div>
  );
}

function CardFooter({
  todo,
  isActive,
  projectPath,
  bootKey,
  booting,
  meshNodes,
  onUpdate,
  onDelete,
  onBoot,
}: {
  todo: Todo;
  isActive: boolean;
  projectPath: string | null;
  bootKey: string;
  booting: string | null;
  meshNodes: MeshNode[];
  onUpdate: (id: number, u: any) => void;
  onDelete: (id: number) => void;
  onBoot: BootAgentFn;
}) {
  const [copied, setCopied] = useState<'id' | 'uuid' | false>(false);

  const copyValue = (kind: 'id' | 'uuid', text: string, e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text);
    setCopied(kind);
    setTimeout(() => setCopied(false), 420);
  };

  return (
    <div className="flex items-center gap-1.5 text-xs text-[var(--color-muted)] flex-wrap">
      <button
        onClick={(e) => copyValue('id', `#${todo.id}`, e)}
        className="font-mono text-[var(--color-muted)] hover:text-[var(--color-accent)] cursor-pointer"
        title={`#${todo.id}`}
      >
        {copied === 'id' ? 'copied' : `#${todo.id}`}
      </button>
      {todo.uuid && (
        <button
          onClick={(e) => copyValue('uuid', todo.uuid!, e)}
          className="font-mono opacity-50 hover:opacity-100 hover:text-[var(--color-accent)] cursor-pointer"
          title={todo.uuid}
        >
          {copied === 'uuid' ? 'copied' : todo.uuid.slice(-8)}
        </button>
      )}
      <SourceBadge source={todo.source} />
      {todo.sessionDisplay && todo.sessionUuid && todo.projectName && (
        <Link href={`/projects/${encodeURIComponent(todo.projectName)}/${todo.sessionUuid}`} className="hover:text-[var(--color-accent)] truncate max-w-[100px]" onClick={(e) => e.stopPropagation()}>
          {todo.sessionDisplay}
        </Link>
      )}
      {projectPath && !isActive && (
        <CardDeployMenu
          todo={todo}
          projectPath={projectPath}
          bootKey={bootKey}
          booting={booting}
          meshNodes={meshNodes}
          onUpdate={onUpdate}
          onBoot={onBoot}
        />
      )}
      {isActive && todo.tmuxSession && (
        <Link href={`/tmux/${encodeURIComponent(todo.tmuxSession)}`} onClick={(e) => e.stopPropagation()}
          className="px-1.5 py-0.5 text-xs font-bold bg-blue-500 text-white rounded hover:opacity-90">
          Watch
        </Link>
      )}
      <CardDeleteControl onConfirm={() => onDelete(todo.id)} />
      <span className="ml-auto shrink-0" title={formatTimestamp(todo.createdAt)}>{formatRelativeTime(todo.updatedAt)}</span>
    </div>
  );
}

// --- Kanban Card (Pending / In Progress) ---
export function KanbanCard({ todo, onUpdate, onDelete, projectPath, onBoot, booting, bootResult, onDragStart, onDragEnd, isDragging, landed, meshNodes }: {
  todo: Todo; onUpdate: (id: number, u: any) => void; onDelete: (id: number) => void;
  projectPath: string | null; onBoot: BootAgentFn;
  booting: string | null; bootResult: BootResult;
  onDragStart: (t: Todo) => void; onDragEnd: () => void; isDragging: boolean; landed: boolean;
  meshNodes: MeshNode[];
}) {
  const [editing, setEditing] = useState(false);
  const needsTicket = (todo.estimatedMinutes ?? 0) > TICKET_THRESHOLD;
  const bootKey = `todo-${todo.id}`;
  const isActive = todo.status === 'in_progress';

  return (
    <div
      draggable={!editing}
      onDragStart={(e) => {
        const clone = buildDragClone(e.currentTarget);
        e.dataTransfer.setDragImage(clone, e.nativeEvent.offsetX, e.nativeEvent.offsetY);
        requestAnimationFrame(() => document.body.removeChild(clone));
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(todo.id));
        onDragStart(todo);
      }}
      onDragEnd={onDragEnd}
      className={`rounded-xl border p-3.5 text-sm transition-all duration-200 select-none ${cardSurfaceClass(isDragging, landed)} ${cardToneClass(isDragging, needsTicket, isActive)}`}
    >
      <CardDeploymentStatus todo={todo} isActive={isActive} />
      <CardContentEditor todo={todo} editing={editing} setEditing={setEditing} onUpdate={onUpdate} />
      <CardAttachments attachments={todo.attachments} />
      <CardEstimate todo={todo} needsTicket={needsTicket} onUpdate={onUpdate} />
      <CardFooter
        todo={todo}
        isActive={isActive}
        projectPath={projectPath}
        bootKey={bootKey}
        booting={booting}
        meshNodes={meshNodes}
        onUpdate={onUpdate}
        onDelete={onDelete}
        onBoot={onBoot}
      />
      <CardBootResult bootResult={bootResult} bootKey={bootKey} />
    </div>
  );
}

// --- Completed card (compact) ---
function CompletedCard({ todo, landed }: { todo: Todo; landed: boolean }) {
  return (
    <div className={`rounded-lg border border-[#10b981]/20 p-2.5 mb-1.5 text-sm bg-[var(--color-surface)] ${landed ? 'card-landed' : ''}`}>
      <p className="line-through text-[var(--color-muted)] text-xs leading-snug">{todo.content}</p>
      <div className="flex items-center gap-1.5 mt-1 text-xs text-[var(--color-muted)]">
        <SourceBadge source={todo.source} />
        {todo.completedAt && <span className="text-[#10b981]">{formatRelativeTime(todo.completedAt)}</span>}
      </div>
    </div>
  );
}

// --- Mega panel ---
function MegaPanel({ megaStatus, onClose }: { megaStatus: any; onClose: () => void }) {
  return (
    <div role="region" aria-label="Agent Fleet status" className="mb-4 border border-[var(--color-border)] rounded-lg p-4 bg-[var(--color-surface)]">
      <div className="flex items-center gap-3 mb-3">
        <h2 className="font-bold text-sm">Agent Fleet</h2>
        {megaStatus.active != null && (
          <>
            <span className="text-xs px-2 py-0.5 rounded bg-green-400/20 text-green-400">{megaStatus.active} alive</span>
            {megaStatus.allDone > 0 && <span className="text-xs px-2 py-0.5 rounded bg-blue-400/20 text-blue-400">{megaStatus.allDone} done</span>}
            {megaStatus.dead > 0 && <span className="text-xs px-2 py-0.5 rounded bg-[var(--color-error)]/20 text-[var(--color-error)]">{megaStatus.dead} dead</span>}
          </>
        )}
        {megaStatus.launched != null && <span className="text-xs px-2 py-0.5 rounded bg-[var(--color-error)]/20 text-[var(--color-error)]">{megaStatus.launched}/{megaStatus.total} launched</span>}
        <button type="button" aria-label="Close Agent Fleet panel" onClick={onClose} className="ml-auto text-[var(--color-muted)] hover:text-[var(--color-foreground)] text-sm cursor-pointer">Close</button>
      </div>
      {megaStatus.results && (
        <div className="space-y-1 text-sm">
          {megaStatus.results.map((r: any, i: number) => (
            <div key={i} className="flex items-center gap-2">
              <span className={`w-2 h-2 rounded-full shrink-0 ${r.status === 'launched' ? 'bg-green-400' : r.status === 'skipped' ? 'bg-yellow-400' : 'bg-[var(--color-error)]'}`} />
              <span className="font-medium">{r.project}</span>
              <span className="text-[var(--color-muted)]">{r.status === 'launched' ? `${r.tmuxSession} (${r.todoCount} todos)` : r.reason}</span>
            </div>
          ))}
        </div>
      )}
      {megaStatus.deployments && (
        <div className="space-y-1 text-sm">
          {megaStatus.deployments.map((d: any) => (
            <div key={d.id} className="flex items-center gap-2">
              <span className={`w-2 h-2 rounded-full shrink-0 ${d.allDone ? 'bg-blue-400' : d.alive ? 'bg-green-400' : 'bg-[var(--color-error)]'}`} />
              <span className="font-medium">{d.project}</span>
              <span className="font-mono text-xs text-[var(--color-muted)]">{d.tmuxSession}</span>
              <span className="text-xs">{d.todosCompleted}/{d.todoCount} done</span>
              {d.allDone && <span className="text-xs text-blue-400">ready to cull</span>}
              {!d.alive && <span className="text-xs text-[var(--color-error)]">dead</span>}
              <span className="text-xs text-[var(--color-muted)] ml-auto">{formatRelativeTime(d.startedAt)}</span>
            </div>
          ))}
          {megaStatus.deployments.length === 0 && (
            <EmptyState
              compact
              what="Running agent deployments appear here, one row per tmux session."
              action="Drag a todo to In Progress to boot one."
            />
          )}
        </div>
      )}
      {megaStatus.error && <p className="text-[var(--color-error)] text-sm">{megaStatus.error}</p>}
    </div>
  );
}

// --- Insertion gap for drag target ---
function InsertionGap({ color, label }: { color: string; label: string }) {
  return (
    <div
      className="rounded-xl border-2 border-dashed p-4 text-center transition-all duration-200 animate-pulse"
      style={{ borderColor: color, backgroundColor: `color-mix(in srgb, ${color} 7%, transparent)` }}
    >
      <span className="text-sm font-bold" style={{ color }}>{label}</span>
    </div>
  );
}

// --- Project Deploy Button with node picker ---
function ProjectDeployButton({ group, meshNodes, booting, onBoot }: {
  group: ProjectGroup;
  meshNodes: MeshNode[];
  booting: string | null;
  onBoot: BootAgentFn;
}) {
  const [open, setOpen] = useState(false);
  const bootKey = `project-${group.project}`;
  const activeTodos = group.todos.filter(t => t.status !== 'completed');
  const todoIds = activeTodos.slice(0, 10).map(t => t.id);
  const prompt = `Work on the pending todos for this project:\n${activeTodos.slice(0, 10).map(t => `- ${t.content}`).join('\n')}`;

  return (
    <div className="relative ml-auto">
      <button onClick={() => setOpen(!open)} disabled={booting === bootKey}
        className="px-2 py-1 text-xs font-bold bg-[var(--color-accent)] text-white rounded-lg hover:opacity-90 disabled:opacity-50 cursor-pointer">
        {booting === bootKey ? 'Deploying...' : 'Deploy Agent'}
      </button>
      {open && (
        <NodePickerDropdown
          meshNodes={meshNodes}
          align="right"
          onSelect={(host) => { onBoot(group.projectPath!, bootKey, prompt, host, todoIds, group.project); setOpen(false); }}
        />
      )}
    </div>
  );
}

// --- Small components ---
function StatusDot({ status }: { status: string }) {
  const colors: Record<string, string> = { pending: '#fbbf24', in_progress: '#60a5fa', completed: '#22c55e' };
  return <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: colors[status] ?? 'var(--color-muted)' }} />;
}

function SourceBadge({ source }: { source: string }) {
  const badge = SOURCE_BADGE[source] ?? { label: source, color: 'var(--color-muted)' };
  return <span className="px-1.5 py-0.5 rounded text-xs font-medium" style={{ backgroundColor: `${badge.color}22`, color: badge.color }}>{badge.label}</span>;
}
