'use client';

import { fetcher } from '@unturf/unfirehose-ui/fetcher';

import { use, useEffect, useState, useRef, useCallback, useMemo, type RefObject } from 'react';
import useSWR from 'swr';
import Link from 'next/link';

import { MessageBlock } from '@unturf/unfirehose-ui/viewer/MessageBlock';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { SessionPopover } from '@unturf/unfirehose-ui/SessionPopover';
import { ReasoningBadge } from '@unturf/unfirehose-ui/ReasoningBadge';
import { ChainBadge, type ChainVerdict, type LaneAnchors } from '@unturf/unfirehose-ui/ChainBadge';
import { useStickyState } from '@unturf/unfirehose-ui/useStickyState';

const HARNESS_COLORS: Record<string, string> = {
  'claude-code': '#a78bfa',
  'agnt': '#34d399',
  'uncloseai': '#60a5fa',
  'uncloseai-cli': '#60a5fa',
  'fetch': '#fbbf24',
  'arborist': '#fb7185',
  'aborist': '#fb7185',
  'codex': '#22d3ee',
  'gemini-cli': '#f97316',
  'agy': '#38bdf8',
  'continue': '#e879f9',
  'aider': '#a3e635',
};

function harnessColor(h: string): string {
  return HARNESS_COLORS[h] ?? '#9ca3af';
}

function HarnessBadge({ harness }: { harness: string }) {
  const c = harnessColor(harness);
  return (
    <span
      className="px-1.5 py-0.5 rounded text-xs font-mono shrink-0"
      style={{
        backgroundColor: `${c}22`,
        color: c,
        border: `1px solid ${c}55`,
      }}
      title={`Harness: ${harness}`}
    >
      {harness}
    </span>
  );
}

/**
 * What this viewer reads off an entry, whichever harness produced it.
 *
 * Narrower than the canonical SessionEntry union on purpose: this endpoint
 * returns rows already normalized to unfirehose/1.0, and the page branches on
 * exactly two of their fields. `thinking` is the legacy spelling of a
 * reasoning block and still appears in older sessions.
 */
interface ViewerBlock {
  type?: string;
  text?: string;
  thinking?: string;
  toolCallId?: string;
}

/** Tool call ids an entry carries, for `#tool-<id>` links from our action ledger. */
function toolIds(entry: ViewerEntry): string | undefined {
  const ids = (entry.content ?? []).filter((b) => b.type === 'tool-call' && b.toolCallId).map((b) => b.toolCallId);
  return ids.length ? ids.join(' ') : undefined;
}

interface ViewerEntry {
  role?: string;
  type?: string;
  content?: ViewerBlock[];
}

interface ChainData {
  state: ChainVerdict;
  recorded?: { anchor_state: 'intact' | 'rewritten' | 'missing' | null } | null;
  live?: {
    breaks: number;
    first_break: number | null;
    first_break_reason: string | null;
    root_computed: string | null;
    entries: number;
  } | null;
  lanes?: LaneAnchors | null;
  closeReason?: string | null;
}

const VISIBLE_ROLES = new Set(['user', 'assistant', 'system', 'tool']);

function deriveHarness(decodedProject: string): string {
  const colonIdx = decodedProject.indexOf(':');
  return colonIdx < 0 ? 'claude-code' : decodedProject.slice(0, colonIdx);
}

function matchTmuxSession(decodedProject: string, sessions: string[]): string | undefined {
  const projectSuffix = decodedProject.split('-').pop() || '';
  return sessions.find(
    (s) => decodedProject.includes(s) || (projectSuffix.length > 3 && s.includes(projectSuffix)),
  );
}

// Detect reasoning on either canonical 'reasoning' blocks or legacy 'thinking'
// blocks. opus-4-7 ships sealed reasoning (empty text + signature only); we
// surface the count and split readable vs sealed so the badge stays honest.
function reasoningInfo(e: ViewerEntry): { sealed: boolean } | null {
  if (!Array.isArray(e?.content)) return null;
  const blocks = e.content.filter((b) => b?.type === 'reasoning' || b?.type === 'thinking');
  if (blocks.length === 0) return null;
  const text = blocks.map((b) => b.text ?? b.thinking ?? '').join('');
  return { sealed: text.length === 0 };
}

function computeReasoningStats(entries: ViewerEntry[]): { total: number; sealed: number } {
  return entries.reduce(
    (acc, e) => {
      const r = reasoningInfo(e);
      if (!r) return acc;
      acc.total += 1;
      if (r.sealed) acc.sealed += 1;
      return acc;
    },
    { total: 0, sealed: 0 },
  );
}

function filterViewerEntries(entries: ViewerEntry[], reasoningOnly: boolean): ViewerEntry[] {
  return entries.filter((e) => {
    const role = e.role ?? e.type;
    if (!role || !VISIBLE_ROLES.has(role)) return false;
    return reasoningOnly ? !!reasoningInfo(e) : true;
  });
}

function readHashTool(): string | null {
  if (typeof window === 'undefined' || !window.location.hash.startsWith('#tool-')) return null;
  return decodeURIComponent(window.location.hash.slice('#tool-'.length));
}

function SessionHeader({
  project,
  sessionId,
  harness,
  projectPath,
  matchingTmux,
  entryCount,
  loading,
  hasMore,
  loadingMore,
  onLoadAll,
  reasoningStats,
  chainData,
  showThinking,
  setShowThinking,
  reasoningOnly,
  setReasoningOnly,
  showTools,
  setShowTools,
  prettyShell,
  setPrettyShell,
  autoScroll,
  setAutoScroll,
  onScrollToBottom,
}: {
  project: string;
  sessionId: string;
  harness: string;
  projectPath?: string;
  matchingTmux?: string;
  entryCount: number;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadAll: () => void;
  reasoningStats: { total: number; sealed: number };
  chainData?: ChainData;
  showThinking: boolean;
  setShowThinking: (v: boolean) => void;
  reasoningOnly: boolean;
  setReasoningOnly: (v: boolean) => void;
  showTools: boolean;
  setShowTools: (v: boolean) => void;
  prettyShell: boolean;
  setPrettyShell: (v: boolean) => void;
  autoScroll: boolean;
  setAutoScroll: (v: boolean) => void;
  onScrollToBottom: () => void;
}) {
  const reasoningCount = reasoningStats.total;
  return (
    <div className="shrink-0 mb-4">
      <Link
        href={`/projects/${project}`}
        className="text-base text-[var(--color-muted)] hover:text-[var(--color-foreground)]"
      >
        &larr; Sessions
      </Link>
      <div className="flex items-center gap-3 mt-1 flex-wrap">
        <HarnessBadge harness={harness} />
        <h2 className="text-base font-bold break-all">
          Session: {sessionId}
        </h2>
        <SessionPopover
          sessionId={sessionId}
          project={project}
          projectPath={projectPath}
          label="actions"
        />
        {matchingTmux && (
          <Link
            href={`/tmux/${encodeURIComponent(matchingTmux)}`}
            className="px-2 py-1 text-xs font-bold bg-blue-500 text-white rounded hover:opacity-90 flex items-center gap-1.5"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
            Watch terminal
          </Link>
        )}
      </div>
      <div className="flex items-center gap-4 mt-2 flex-wrap">
        <span className="text-base text-[var(--color-muted)]">
          {entryCount}{hasMore ? '+' : ''} entries
          {loading && ' (loading…)'}
        </span>
        {!loading && hasMore && (
          <button
            onClick={onLoadAll}
            disabled={loadingMore}
            className="px-2 py-0.5 text-xs font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-50"
          >
            {loadingMore ? 'Loading…' : 'Load all'}
          </button>
        )}
        <ReasoningBadge count={reasoningCount} sealed={reasoningStats.sealed} />
        {chainData && (
          <ChainBadge
            state={chainData.state}
            breaks={chainData.live?.breaks}
            firstBreak={chainData.live?.first_break}
            firstBreakReason={chainData.live?.first_break_reason}
            root={chainData.live?.root_computed}
            entries={chainData.live?.entries}
            source={chainData.live ? 'live' : 'recorded'}
            anchor={chainData.recorded?.anchor_state ?? null}
            lanes={chainData.lanes ?? null}
            closeReason={chainData.closeReason ?? null}
          />
        )}
        <label className="flex items-center gap-1.5 text-base text-[var(--color-muted)] cursor-pointer">
          <input
            type="checkbox"
            checked={showThinking}
            onChange={(e) => setShowThinking(e.target.checked)}
            className="accent-[var(--color-thinking)]"
          />
          Thinking
        </label>
        <label
          className={`flex items-center gap-1.5 text-base cursor-pointer ${reasoningCount === 0 ? 'opacity-40 cursor-not-allowed' : 'text-[var(--color-muted)]'}`}
          title={reasoningCount === 0 ? 'No reasoning blocks in this session' : 'Show only entries that contain reasoning'}
        >
          <input
            type="checkbox"
            checked={reasoningOnly}
            disabled={reasoningCount === 0}
            onChange={(e) => {
              setReasoningOnly(e.target.checked);
              if (e.target.checked) setShowThinking(true);
            }}
            className="accent-[var(--color-thinking)]"
          />
          Reasoning only
        </label>
        <label className="flex items-center gap-1.5 text-base text-[var(--color-muted)] cursor-pointer">
          <input
            type="checkbox"
            checked={showTools}
            onChange={(e) => setShowTools(e.target.checked)}
            className="accent-[var(--color-tool)]"
          />
          Tools
        </label>
        <label
          className="flex items-center gap-1.5 text-base text-[var(--color-muted)] cursor-pointer"
          title="Lay bash one-liners out one statement per line"
        >
          <input
            type="checkbox"
            checked={prettyShell}
            onChange={(e) => setPrettyShell(e.target.checked)}
            className="accent-[var(--color-tool)]"
          />
          Pretty shell
        </label>
        <label className="flex items-center gap-1.5 text-base text-[var(--color-muted)] cursor-pointer">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          Auto-scroll
        </label>
        <button
          onClick={onScrollToBottom}
          className="text-base text-[var(--color-accent)] hover:underline"
        >
          Jump to end
        </button>
        <span className="text-sm text-[var(--color-muted)] flex items-center gap-1.5">
          Download:
          <a
            href={`/api/sessions/${sessionId}?project=${project}&download=md`}
            className="text-[var(--color-accent)] hover:underline"
          >
            .md
          </a>
          <a
            href={`/api/sessions/${sessionId}?project=${project}&download=jsonl`}
            className="text-[var(--color-accent)] hover:underline"
          >
            .jsonl
          </a>
        </span>
      </div>
    </div>
  );
}

function SessionMessageList({
  scrollRef,
  project,
  entries,
  filteredEntries,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  onLoadAll,
  showThinking,
  showTools,
  prettyShell,
  onClearFilter,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  project: string;
  entries: ViewerEntry[];
  filteredEntries: ViewerEntry[];
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onLoadAll: () => void;
  showThinking: boolean;
  showTools: boolean;
  prettyShell: boolean;
  onClearFilter: () => void;
}) {
  return (
    <div ref={scrollRef} className="flex-1 overflow-auto space-y-2">
      {filteredEntries.map((entry, i) => (
        <div key={('uuid' in entry ? String(entry.uuid) : '') || i} data-tool-ids={toolIds(entry)}>
          <MessageBlock
            entry={entry}
            showThinking={showThinking}
            showTools={showTools}
            prettyShell={prettyShell}
          />
        </div>
      ))}
      {!loading && filteredEntries.length === 0 && (entries.length > 0 ? (
        <EmptyState
          kind="quiet"
          what="No entry in this session matches our filter."
          action="Entries with reasoning appear here when the reasoning filter is on; clear it to read the whole session."
          onWiden={onClearFilter}
          widenLabel="Show every entry"
        />
      ) : (
        <EmptyState
          what="This session's prompts, replies, reasoning and tool calls will appear here."
          action="Nothing from it has been ingested yet; a running session's lines land here within a minute."
          link={{ href: `/projects/${project}`, label: 'Back to our project' }}
        />
      ))}
      {!loading && hasMore && (
        <div className="flex items-center justify-center gap-3 py-4 border-t border-[var(--color-border)]">
          <span className="text-sm text-[var(--color-muted)]">
            Showing {entries.length} messages (more available)
          </span>
          <button
            onClick={onLoadMore}
            disabled={loadingMore}
            className="px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-accent)] disabled:opacity-50"
          >
            {loadingMore ? 'Loading…' : 'Load next 500'}
          </button>
          <button
            onClick={onLoadAll}
            disabled={loadingMore}
            className="px-3 py-1.5 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-50"
          >
            {loadingMore ? 'Loading…' : 'Load all'}
          </button>
        </div>
      )}
      {loading && (
        <div className="text-center py-4 text-[var(--color-muted)] text-base">
          Loading session data…
        </div>
      )}
    </div>
  );
}

export default function SessionViewerPage({
  params,
}: {
  params: Promise<{ project: string; sessionId: string }>;
}) {
  const { project, sessionId } = use(params);
  const [showThinking, setShowThinking] = useState(true);
  const [showTools, setShowTools] = useState(true);
  // Bash one-liners laid out one statement per line. Off by default and
  // remembered, under the same key the live feed reads, so choosing it once
  // holds across both views.
  const [prettyShell, setPrettyShell] = useStickyState<boolean>('unfirehose.prettyShell', false);
  const [reasoningOnly, setReasoningOnly] = useState(false);
  const [autoScroll, setAutoScroll] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const { data: projectData } = useSWR<{ originalPath: string }>(
    `/api/projects/${project}/sessions`,
    fetcher,
  );
  const { data: tmuxData } = useSWR<{ sessions: string[] }>(
    '/api/tmux/stream',
    fetcher,
    { refreshInterval: 10000 },
  );

  const decodedProject = decodeURIComponent(project);
  const matchingTmux = matchTmuxSession(decodedProject, tmuxData?.sessions ?? []);
  const harness = deriveHarness(decodedProject);

  // `project` from Next.js params is the raw URL-encoded segment (e.g. "agnt%3Achat") —
  // it must NOT be encoded again, or special chars (e.g. ":") double-encode and the server
  // resolves the wrong harness path.
  const { data: sessionData, isLoading: loading } = useSWR<{ entries: ViewerEntry[]; count: number; hasMore?: boolean }>(
    `/api/sessions/${sessionId}?project=${project}&types=user,assistant,system,tool`,
    fetcher,
  );
  const [extraPages, setExtraPages] = useState<{ key: string; entries: ViewerEntry[]; hasMore: boolean } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const pageKey = `${project}/${sessionId}`;
  const activeExtra = extraPages?.key === pageKey ? extraPages : null;

  const entries: ViewerEntry[] = useMemo(
    () => (activeExtra ? [...(sessionData?.entries ?? []), ...activeExtra.entries] : (sessionData?.entries ?? [])),
    [sessionData?.entries, activeExtra],
  );
  const hasMore = activeExtra ? activeExtra.hasMore : Boolean(sessionData?.hasMore);

  const loadPages = useCallback(async (all: boolean) => {
    // Synchronous ref lock prevents rapid clicks before React re-renders from
    // spawning overlapping fetch loops that race on offset.
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const baseLen = sessionData?.entries?.length ?? 0;
      const acc: ViewerEntry[] = activeExtra ? [...activeExtra.entries] : [];
      let more = true;
      // Use the API's max page size (20,000) for "Load all" so large sessions
      // on slow disks are read in a single pass instead of re-scanning from
      // byte 0 every 2,000 entries.
      const chunk = all ? 20_000 : 500;
      while (more) {
        const offset = baseLen + acc.length;
        const page = await fetcher(
          `/api/sessions/${sessionId}?project=${project}&types=user,assistant,system,tool&offset=${offset}&limit=${chunk}`,
        ) as { entries?: ViewerEntry[]; hasMore?: boolean };
        const next = page?.entries ?? [];
        if (next.length > 0) acc.push(...next);
        more = Boolean(page?.hasMore) && next.length > 0;
        setExtraPages({ key: pageKey, entries: [...acc], hasMore: more });
        if (!all) break;
      }
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [sessionData?.entries?.length, activeExtra, sessionId, project, pageKey]);

  // Provenance: recomputed from the file on every refresh (live=1), so
  // the badge is the journal AS IT IS, not as ingest last saw it.
  const { data: chainData } = useSWR<ChainData>(
    `/api/sessions/${sessionId}/chain?project=${project}&live=1`,
    fetcher,
    { refreshInterval: 15000 },
  );

  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries, autoScroll]);

  const reasoningStats = computeReasoningStats(entries);
  const filteredEntries = filterViewerEntries(entries, reasoningOnly);

  // `#tool-<id>` (a link from /actions): scroll to that tool call once it
  // has loaded, and mark it so the eye lands on it.
  const hashTool = readHashTool();
  useEffect(() => {
    if (!hashTool || !scrollRef.current) return;
    const el = [...scrollRef.current.querySelectorAll<HTMLElement>('[data-tool-ids]')]
      .find((n) => (n.dataset.toolIds ?? '').split(' ').includes(hashTool));
    if (!el) return;
    el.scrollIntoView?.({ block: 'center' });
    el.style.outline = '2px solid var(--color-accent)';
  }, [hashTool, filteredEntries.length]);

  const scrollToBottom = useCallback(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, []);

  return (
    <div className="flex flex-col h-[calc(100vh-3rem)]">
      <PageContext
        pageType="session-viewer"
        summary={`Session ${sessionId.slice(0, 8)}. ${filteredEntries.length} entries${loading ? ' (loading...)' : ''}. Project: ${decodedProject}.`}
        metrics={{
          session_id: sessionId,
          project: decodedProject,
          entries: filteredEntries.length,
          reasoning_blocks: reasoningStats.total,
          chain: chainData?.state ?? 'unknown',
          loading: loading ? 'yes' : 'no',
          show_thinking: showThinking ? 'yes' : 'no',
          show_tools: showTools ? 'yes' : 'no',
          reasoning_only: reasoningOnly ? 'yes' : 'no',
        }}
      />
      <SessionHeader
        project={project}
        sessionId={sessionId}
        harness={harness}
        projectPath={projectData?.originalPath}
        matchingTmux={matchingTmux}
        entryCount={filteredEntries.length}
        loading={loading}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadAll={() => { void loadPages(true); }}
        reasoningStats={reasoningStats}
        chainData={chainData}
        showThinking={showThinking}
        setShowThinking={setShowThinking}
        reasoningOnly={reasoningOnly}
        setReasoningOnly={setReasoningOnly}
        showTools={showTools}
        setShowTools={setShowTools}
        prettyShell={prettyShell}
        setPrettyShell={setPrettyShell}
        autoScroll={autoScroll}
        setAutoScroll={setAutoScroll}
        onScrollToBottom={scrollToBottom}
      />
      <SessionMessageList
        scrollRef={scrollRef}
        project={project}
        entries={entries}
        filteredEntries={filteredEntries}
        loading={loading}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadMore={() => { void loadPages(false); }}
        onLoadAll={() => { void loadPages(true); }}
        showThinking={showThinking}
        showTools={showTools}
        prettyShell={prettyShell}
        onClearFilter={() => setReasoningOnly(false)}
      />
    </div>
  );
}
