'use client';

import { tryPrettyJson } from '@unturf/unfirehose-ui/json-output';
import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { formatTimestamp } from '@unturf/unfirehose/format';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { handleTabKeyDown } from '@unturf/unfirehose-ui/TabStrip';
// Dual-shape block extraction lives in core so every viewer reads Claude Code
// and unfirehose/1.0 the same way. The copies that used to live here handled
// the Claude shape only, so uncloseai tool calls and results were dropped and
// the stream rendered as bare `[→ bash]` placeholders.
import {
  extractText,
  extractTools,
  extractToolResults,
  extractReasoningInfo,
  entryRole as effectiveType,
} from '@unturf/unfirehose/stream-blocks';
import { prettifyShell, shellHasStructure } from '@unturf/unfirehose/shell-pretty';
import { ReasoningBadge } from '@unturf/unfirehose-ui/ReasoningBadge';
import { useStickyState } from '@unturf/unfirehose-ui/useStickyState';
import { ChainBadge } from '@unturf/unfirehose-ui/ChainBadge';
import { useChainStates } from '@unturf/unfirehose-ui/useChainStates';
import { RewritesTab, RewritesTabBadge, fetchRewriteCount } from './RewritesTab';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface LiveEntry {
  type: 'entry';
  project: string;
  projectName: string;
  sessionId: string;
  entry: any;
  harness?: string;
}

interface LiveSession {
  project: string;
  projectName: string;
  sessionId: string;
  originalPath?: string;
  harness?: string;
}

// Deterministic muted color per harness — same hash style as session colors so
// claude-code, uncloseai, agnt, fetch, etc. each get a stable distinct tone.
function harnessColor(harness: string): string {
  let h = 0;
  for (let i = 0; i < harness.length; i++) h = (h * 31 + harness.charCodeAt(i)) | 0;
  return SESSION_COLORS[Math.abs(h) % SESSION_COLORS.length];
}

const SESSION_COLORS = [
  '#10b981', '#a78bfa', '#60a5fa', '#f472b6', '#fbbf24',
  '#34d399', '#818cf8', '#38bdf8', '#fb923c', '#a3e635',
  '#e879f9', '#2dd4bf', '#f87171', '#facc15', '#4ade80',
  '#c084fc', '#22d3ee', '#fb7185', '#a8a29e', '#84cc16',
  '#67e8f9',
];

function getSessionColor(index: number): string {
  return SESSION_COLORS[index % SESSION_COLORS.length];
}

// Two shapes flow through the live SSE stream:
//   - Claude Code:   entry.message.content (string OR ContentBlock[])
//   - unfirehose/1.0: entry.content        (always ContentBlock[])
// Both block types use { type: 'text', text: string } for text payload.
function shortModel(model?: string): string {
  if (!model) return '';
  return model.replace('claude-', '').replace(/-\d{8}$/, '');
}

// Simple markdown-ish rendering: code blocks, inline code, bold, links
function renderMarkdownish(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const lines = text.split('\n');
  let inCodeBlock = false;
  let codeLines: string[] = [];
  let codeLang = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('```') && !inCodeBlock) {
      inCodeBlock = true;
      codeLang = line.slice(3).trim();
      codeLines = [];
      continue;
    }
    if (line.startsWith('```') && inCodeBlock) {
      inCodeBlock = false;
      nodes.push(
        <pre key={`code-${i}`} className="bg-[var(--color-background)] rounded px-3 py-2 my-1 overflow-x-auto text-[var(--color-foreground)] text-sm leading-relaxed">
          {codeLang && <span className="text-[var(--color-muted)] text-xs block mb-1">{codeLang}</span>}
          {codeLines.join('\n')}
        </pre>
      );
      continue;
    }
    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    // Regular line — process inline formatting
    nodes.push(<span key={`line-${i}`}>{renderInline(line)}{i < lines.length - 1 ? '\n' : ''}</span>);
  }

  // Unclosed code block
  if (inCodeBlock && codeLines.length > 0) {
    nodes.push(
      <pre key="code-unclosed" className="bg-[var(--color-background)] rounded px-3 py-2 my-1 overflow-x-auto text-[var(--color-foreground)] text-sm leading-relaxed">
        {codeLines.join('\n')}
      </pre>
    );
  }

  return nodes;
}

function renderInline(text: string): React.ReactNode[] {
  // Split on inline code, bold, and file paths
  const parts: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const m = match[0];
    if (m.startsWith('`') && m.endsWith('`')) {
      parts.push(
        <code key={match.index} className="bg-[var(--color-background)] px-1 py-0.5 rounded text-[var(--color-accent)] text-sm">
          {m.slice(1, -1)}
        </code>
      );
    } else if (m.startsWith('**') && m.endsWith('**')) {
      parts.push(<strong key={match.index} className="font-bold">{m.slice(2, -2)}</strong>);
    }
    lastIndex = match.index + m.length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

// Try to pretty-print if it looks like JSON
/**
 * A tool result, ready to show.
 *
 * Most are plain text and go through untouched. A few are JSON, and the
 * feed is unreadable without indentation — but a string that merely
 * starts with a brace is not JSON, and reformatting it would mangle it,
 * so anything that will not parse is left exactly as it arrived.
 */
export function formatOutput(text: string): { formatted: string; isJson: boolean } {
  const { pretty, isJson } = tryPrettyJson(text);
  return { formatted: pretty, isJson };
}


// Tools whose detail is a shell command line. Kept small on purpose: a
// `grep` pattern or a `fetch` url has `|` and `&&` in it too, and splitting
// those would lie about what ran.
const SHELL_TOOLS = new Set(['bash', 'shell', 'terminal', 'execute']);

/**
 * A tool's detail line, laid out as a script when it is one.
 *
 * With "pretty shell" on, a bash one-liner with something to split renders
 * as a block, one statement per line. Everything else — the toggle off, a
 * non-shell tool, a command with no operators — stays the inline span it
 * always was.
 */
function ToolDetailText({ name, detail, pretty }: { name: string; detail: string; pretty: boolean }) {
  if (pretty && SHELL_TOOLS.has((name ?? '').toLowerCase()) && shellHasStructure(detail)) {
    return (
      <pre className="text-[var(--color-muted)] font-mono whitespace-pre text-sm leading-relaxed overflow-x-auto max-h-[60vh] overflow-y-auto mt-0.5 mb-1">
        {prettifyShell(detail)}
      </pre>
    );
  }
  return <span className="text-[var(--color-muted)] ml-1">{detail}</span>;
}

/**
 * One entry in the live feed.
 *
 * This was a two-hundred-line callback inside the page's map, which made it
 * the branchiest function in the repo and unreachable by anything short of
 * driving the whole page. As a component it takes what it needs and can be
 * shown a single entry.
 */
export function LiveEntry(props: any) {
  const {
item, i, reasoningOnly, showThinking, expanded, setExpanded,
    getColorForSession, sessionNames, now, entries, hoveredEntry,
    mostRecentOutputIdx, onEntryMouseEnter, onEntryMouseLeave, onEntryPointerDown, onEntryTap, chain,
    prettyShell = false,
  } = props;
        const e = item.entry;
        // Always extract reasoning info so reasoningOnly can filter against
        // it, even when showThinking is off. opus-4-7 sessions have sealed
        // (signature-only) reasoning — those still count as "reasoning happened".
        const reasoningInfo = extractReasoningInfo(e);
        if (reasoningOnly && !reasoningInfo) return null;
        const color = getColorForSession(item.sessionId);
        const text = extractText(e);
        const thinking = showThinking && reasoningInfo && !reasoningInfo.sealed ? reasoningInfo.text : null;
        const tools = extractTools(e);
        const toolResults = extractToolResults(e);
        const model = e?.message?.model;
        const usage = e?.message?.usage;
        const isHovered = hoveredEntry === i;

        // effectiveType normalizes Claude (`entry.type`) vs
        // unfirehose/1.0 (`entry.type='message' + entry.role`)
        // so the bubble-rendering branch works on both shapes.
        const et = effectiveType(e);
        const isUser = et === 'user';
        const isAssistant = et === 'assistant';
        const isSystem = et === 'system';

        const typeTag = isUser ? 'USR' : isAssistant ? 'AST' : 'SYS';
        const typeBg = isUser
          ? 'var(--color-user)'
          : isAssistant
            ? 'var(--color-assistant)'
            : 'var(--color-muted)';

        // For user messages that are just tool results, show as tool output
        const isToolOutput = isUser && toolResults.length > 0 && !text.trim();
        const hasErrors = toolResults.some(r => r.isError);

        // Expandable content check
        const textLineCount = text ? text.split('\n').length : 0;
        const toolResultLineCount = toolResults.reduce((s, r) => s + (r.content ? r.content.split('\n').length : 0), 0);
        const hasExpandableContent = textLineCount > 1 || toolResultLineCount > 1 || !!thinking;

        // Auto-expand logic: last 5 entries are expanded, most recent output always expanded
        const isRecentEntry = i >= entries.length - 5;
        const isMostRecentOutput = i === mostRecentOutputIdx;
        const autoExpanded = hasExpandableContent && (isRecentEntry || isMostRecentOutput);
        const showExpanded = autoExpanded || isHovered;

        return (
          <div
            key={i}
            className={`group border-b border-[var(--color-border)]/30 hover:bg-[var(--color-surface)] transition-colors ${
              isToolOutput ? 'bg-[var(--color-background)]' : ''
            } ${hasErrors ? 'border-l-2 border-l-[var(--color-error)]' : ''}`}
            onMouseEnter={() => hasExpandableContent && onEntryMouseEnter(i)}
            onMouseLeave={onEntryMouseLeave}
            onPointerDown={(ev: { pointerType: string }) => onEntryPointerDown?.(ev.pointerType)}
            onClick={() => hasExpandableContent && onEntryTap?.(i)}
          >
            {/* Header row — metadata only; output always goes on its own line below */}
            <div className="flex flex-wrap gap-x-2 gap-y-0.5 pt-1.5 pb-0.5 px-3 select-none min-w-0 items-center">
              {/* Session dot + harness badge + project */}
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="inline-block w-2 h-2 rounded-full shrink-0"
                  style={{ background: color }}
                />
                {item.harness && (
                  <span
                    className="shrink-0 text-xs px-1.5 py-0.5 rounded border whitespace-nowrap"
                    style={{
                      color: harnessColor(item.harness),
                      borderColor: 'color-mix(in srgb, currentColor 40%, transparent)',
                    }}
                    title={`harness: ${item.harness}`}
                  >
                    {item.harness}
                  </span>
                )}
                <span
                  className="truncate text-sm"
                  style={{ color }}
                  title={item.projectName}
                >
                  {item.projectName}
                </span>
                {chain && (
                  <ChainBadge state={chain.state} anchor={chain.anchor} breaks={chain.breaks} firstBreak={chain.firstBreak} source="recorded" />
                )}
              </div>

              {/* Type badge */}
              <span
                className="shrink-0 text-sm font-bold px-1.5 py-0.5 rounded"
                style={{ color: typeBg }}
              >
                {isToolOutput ? 'OUT' : typeTag}
              </span>

              {/* Timestamp */}
              <span className="shrink-0 text-[var(--color-muted)] text-sm">
                {e.timestamp
                  ? formatTimestamp(e.timestamp).slice(11, 19)
                  : ''}
              </span>

              {/* Model tag for assistant */}
              {isAssistant && model && (
                <span className="min-w-0 break-all text-[var(--color-muted)] text-sm">
                  [{shortModel(model)}
                  {usage ? ` in:${(usage.input_tokens / 1000).toFixed(0)}k out:${(usage.output_tokens / 1000).toFixed(0)}k` : ''}]
                </span>
              )}

              {/* System subtype */}
              {isSystem && (
                <span className="shrink-0 text-[var(--color-muted)] text-sm">
                  {e.subtype ?? 'event'}
                  {e.durationMs ? ` (${(e.durationMs / 1000).toFixed(1)}s)` : ''}
                </span>
              )}
            </div>

            {/* Output line — full width under the header, never squeezed by long names */}
            {(tools.length > 0 ||
              (!showExpanded && isToolOutput && toolResults.length > 0) ||
              (!showExpanded && text && !isToolOutput)) && (
              <div className="px-3 pb-1.5 pl-8 text-sm min-w-0">
                {/* Tool names + details */}
                {tools.length > 0 && (
                  <span className="text-[var(--color-tool)] break-words">
                    {tools.map((t, ti) => (
                      <span key={ti}>
                        [{t.name}]
                        {t.detail && (
                          <ToolDetailText name={t.name} detail={t.detail} pretty={prettyShell} />
                        )}
                        {' '}
                      </span>
                    ))}
                  </span>
                )}

                {/* Tool result preview (only when collapsed) */}
                {!showExpanded && isToolOutput && toolResults.length > 0 && (
                  <span className={`break-words ${hasErrors ? 'text-[var(--color-error)]' : 'text-[var(--color-foreground)] opacity-60'}`}>
                    {toolResults[0].content.split('\n')[0]}
                    {toolResults[0].content.split('\n').length > 1 ? '...' : ''}
                  </span>
                )}

                {/* Text preview (only when collapsed) */}
                {!showExpanded && text && !isToolOutput && (
                  <span className="text-[var(--color-foreground)] break-words">
                    {text.split('\n')[0]}
                  </span>
                )}
              </div>
            )}

            {/* Expanded content — auto for recent entries, hover for older */}
            <div
              className={`overflow-hidden transition-all duration-400 ${
                showExpanded && hasExpandableContent ? 'max-h-[2000px] opacity-100' : 'max-h-0 opacity-0'
              }`}
            >
              <div
                className="px-3 pb-2 pl-8 space-y-2"
                style={{
                  background: isMostRecentOutput
                    ? 'color-mix(in srgb, var(--color-accent) 5%, var(--color-surface))'
                    : 'color-mix(in srgb, var(--color-accent) 3%, var(--color-surface))',
                }}
              >
                {/* Thinking */}
                {thinking && (
                  <div className="text-[var(--color-thinking)] text-sm leading-relaxed whitespace-pre-wrap italic">
                    {thinking}
                  </div>
                )}

                {/* Tool results */}
                {toolResults.length > 0 && (
                  <div className="space-y-1.5">
                    {toolResults.map((r, ri) => {
                      const { formatted, isJson } = formatOutput(r.content);
                      return (
                        <pre key={ri} className={`whitespace-pre-wrap break-words text-sm leading-relaxed ${
                          r.isError ? 'text-[var(--color-error)]' : 'text-[var(--color-foreground)] opacity-80'
                        } ${isJson ? 'bg-[var(--color-background)] rounded px-2 py-1.5' : ''}`}>
                          {formatted}
                        </pre>
                      );
                    })}
                  </div>
                )}

                {/* Text content */}
                {text && (
                  <div className="text-sm text-[var(--color-foreground)] leading-relaxed whitespace-pre-wrap break-words">
                    {renderMarkdownish(text)}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
}


export default function LivePage() {
  const [entries, setEntries] = useState<LiveEntry[]>([]);
  // Chain verdict + witness state per session in view, so a line's provenance
  // sits beside its project name and the sessions strip can show the same.
  const [sessions, setSessions] = useState<LiveSession[]>([]);
  const chains = useChainStates([...entries.map((e) => e.sessionId), ...sessions.map((s) => s.sessionId)]);
  const [connected, setConnected] = useState(false);
  // Feed is everything this page always was; Rewrites is the witness's
  // ledger of harnesses caught rewriting a live journal (RewritesTab.tsx).
  const [tab, setTab] = useState<'feed' | 'rewrites'>('feed');
  const [rewriteCount, setRewriteCount] = useState(0);
  useEffect(() => { fetchRewriteCount().then(setRewriteCount); }, []);
  const [showThinking, setShowThinking] = useState(true);
  const [reasoningOnly, setReasoningOnly] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  // Bash one-liners laid out one statement per line. Off by default and
  // remembered, under the same key the session view reads, so choosing it
  // once holds across both views.
  const [prettyShell, setPrettyShell] = useStickyState<boolean>('unfirehose.prettyShell', false);
  const [hoveredEntry, setHoveredEntry] = useState<number | null>(null);
  const hoverTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [sessionColorMap, setSessionColorMap] = useState<Map<string, number>>(() => new Map());

  const getColorForSession = useCallback((sessionId: string): string => {
    if (!sessionColorMap.has(sessionId)) {
      setSessionColorMap(prev => {
        if (prev.has(sessionId)) return prev;
        const next = new Map(prev);
        next.set(sessionId, next.size);
        return next;
      });
      return getSessionColor(sessionColorMap.size);
    }
    return getSessionColor(sessionColorMap.get(sessionId)!);
  }, [sessionColorMap]);

  // A phone has no hover: a tap sends a synthetic mouseenter that would open
  // an entry 180ms later and never close it. So a touch or pen marks the
  // gesture, hover ignores it, and the tap toggles the entry instead.
  const lastPointerTouch = useRef(false);
  const onEntryPointerDown = useCallback((pointerType: string) => {
    lastPointerTouch.current = pointerType !== 'mouse';
  }, []);
  const onEntryTap = useCallback((index: number) => {
    if (!lastPointerTouch.current) return;
    clearTimeout(hoverTimeout.current);
    setHoveredEntry((cur) => (cur === index ? null : index));
  }, []);

  const onEntryMouseEnter = useCallback((index: number) => {
    if (lastPointerTouch.current) return;
    clearTimeout(hoverTimeout.current);
    hoverTimeout.current = setTimeout(() => setHoveredEntry(index), 180);
  }, []);

  const onEntryMouseLeave = useCallback(() => {
    if (lastPointerTouch.current) return;
    clearTimeout(hoverTimeout.current);
    hoverTimeout.current = setTimeout(() => setHoveredEntry(null), 150);
  }, []);

  useEffect(() => {
    let eventSource: EventSource | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout>;

    function connect() {
      eventSource = new EventSource('/api/live');

      eventSource.onopen = () => setConnected(true);

      eventSource.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);

          if (data.type === 'sessions') {
            setSessions(data.sessions);
          } else if (data.type === 'entry') {
            setEntries((prev) => {
              const next = [...prev, data];
              return next.length > 500 ? next.slice(-500) : next;
            });
          }
        } catch { /* skip parse errors */ }
      };

      eventSource.onerror = () => {
        setConnected(false);
        eventSource?.close();
        reconnectTimeout = setTimeout(connect, 3000);
      };
    }

    connect();

    return () => {
      eventSource?.close();
      clearTimeout(reconnectTimeout);
    };
  }, []);

  // Auto-scroll
  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
    }
  }, [entries, autoScroll]);

  // Detect manual scroll
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      setAutoScroll(atBottom);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const activeSessionIds = new Set(
    entries.slice(-100).map((e) => e.sessionId)
  );

  // Count entries in the buffer that carry reasoning — used for the header
  // badge and to disable the filter when there's nothing to filter to.
  const reasoningStats = useMemo(() => {
    let total = 0, sealed = 0;
    for (const item of entries) {
      const r = extractReasoningInfo(item.entry);
      if (!r) continue;
      total++;
      if (r.sealed) sealed++;
    }
    return { total, sealed, readable: total - sealed };
  }, [entries]);
  const reasoningCount = reasoningStats.total;
  const allSealed = reasoningCount > 0 && reasoningStats.readable === 0;


  // Find the most recent output entry (assistant or tool result)
  const mostRecentOutputIdx = useMemo(() => {
    for (let j = entries.length - 1; j >= 0; j--) {
      const le = entries[j].entry;
      // Shape-agnostic: `le.type === 'assistant'` only ever matched Claude
      // Code, so an uncloseai stream never had a "most recent output" and
      // never auto-expanded.
      const role = effectiveType(le);
      if (role === 'assistant') return j;
      if (role === 'user' && extractToolResults(le).length > 0 && !extractText(le)) return j;
    }
    return -1;
  }, [entries]);

  return (
    <div className="flex flex-col h-[calc(100dvh-5.5rem)] sm:h-[calc(100dvh-6.5rem)] lg:h-[calc(100vh-3rem)]">
      <PageContext
        pageType="live"
        summary={`Live stream. ${connected ? 'Connected' : 'Disconnected'}. ${sessions.length} hot sessions, ${activeSessionIds.size} active, ${entries.length} entries buffered.`}
        metrics={{
          connected: connected ? 'yes' : 'no',
          hot_sessions: sessions.length,
          active_sessions: activeSessionIds.size,
          buffered_entries: entries.length,
        }}
        details={sessions.map((s) => `${s.projectName} (${s.sessionId.slice(0, 8)})`).join('\n')}
      />

      {/* Header */}
      <div className="shrink-0 mb-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-lg font-bold">Live</h2>
          <span
            className={`inline-block w-2 h-2 rounded-full ${
              connected ? 'bg-[var(--color-accent)] animate-pulse' : 'bg-[var(--color-error)]'
            }`}
          />
          <span className="text-base text-[var(--color-muted)]">
            {connected ? 'streaming' : 'reconnecting...'}
          </span>
          <span className="text-base text-[var(--color-muted)]">
            {sessions.length} hot sessions
          </span>
          <span className="text-base text-[var(--color-muted)]">
            {activeSessionIds.size} active
          </span>
        </div>

        {/* Tab strip */}
        <div className="flex items-center gap-1 mt-2 border-b border-[var(--color-border)]/50" role="tablist" aria-label="Live stream views">
          {([['feed', 'Feed'], ['rewrites', 'Rewrites']] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              onKeyDown={(e) => handleTabKeyDown(e, ['feed', 'rewrites'] as const, tab, setTab)}
              className={`text-base px-3 py-1 min-h-10 -mb-px border-b-2 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${
                tab === id
                  ? 'border-[var(--color-accent)] text-[var(--color-foreground)]'
                  : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
              }`}
            >
              {label}
              {id === 'rewrites' && <RewritesTabBadge count={rewriteCount} />}
            </button>
          ))}
        </div>

        {tab === 'feed' && (
        <div className="flex items-center gap-x-4 gap-y-0 mt-2 flex-wrap">
          <label className="flex items-center gap-1.5 min-h-10 text-base text-[var(--color-muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={showThinking}
              onChange={(e) => setShowThinking(e.target.checked)}
              className="accent-[var(--color-thinking)]"
            />
            Show reasoning
          </label>
          <label
            className={`flex items-center gap-1.5 min-h-10 text-base cursor-pointer ${reasoningCount === 0 ? 'opacity-40 cursor-not-allowed' : 'text-[var(--color-muted)]'}`}
            title={
              reasoningCount === 0
                ? 'No reasoning in the buffer yet'
                : allSealed
                  ? `Filter the stream to entries with reasoning. All ${reasoningCount} reasoning blocks in this buffer are sealed by Anthropic — claude-opus-4-7 ships signatures only, not readable text.`
                  : `Filter the stream to entries with reasoning (${reasoningStats.readable} readable · ${reasoningStats.sealed} sealed)`
            }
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
            <ReasoningBadge count={reasoningCount} sealed={reasoningStats.sealed} />
          </label>
          <label className="flex items-center gap-1.5 min-h-10 text-base text-[var(--color-muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(e) => setAutoScroll(e.target.checked)}
              className="accent-[var(--color-accent)]"
            />
            Auto-scroll
          </label>
          <label
            className="flex items-center gap-1.5 min-h-10 text-base text-[var(--color-muted)] cursor-pointer"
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
          <button
            onClick={() => { setEntries([]); setHoveredEntry(null); }}
            className="min-h-10 px-1 text-base text-[var(--color-muted)] hover:text-[var(--color-foreground)] cursor-pointer"
          >
            Clear
          </button>
        </div>
        )}

        {/* Active sessions bar — grouped by project, single scrollable row */}
        {tab === 'feed' && sessions.length > 0 && (
          <div className="flex items-center gap-1.5 mt-2 overflow-x-auto pb-0.5 min-h-[2rem]">
            <span className="text-base text-[var(--color-muted)] shrink-0 whitespace-nowrap">
              {sessions.length} hot
            </span>
            {Array.from(
              sessions.reduce((map, s) => {
                // Key on (harness, projectName) so the same slug under different
                // harnesses (e.g. claude-code vs uncloseai) doesn't collide.
                const key = `${s.harness ?? ''}\x00${s.projectName}`;
                if (!map.has(key)) {
                  map.set(key, { first: s, count: 0, hasActive: false });
                }
                const entry = map.get(key)!;
                entry.count++;
                if (activeSessionIds.has(s.sessionId)) entry.hasActive = true;
                return map;
              }, new Map<string, { first: LiveSession; count: number; hasActive: boolean }>())
            )
              .sort(([, a], [, b]) => (b.hasActive ? 1 : 0) - (a.hasActive ? 1 : 0))
              .map(([key, { first, count, hasActive }]) => {
                const color = getColorForSession(first.sessionId);
                return (
                  <Link
                    key={key}
                    href={`/projects/${encodeURIComponent(first.project)}`}
                    className="text-base px-2 py-0.5 min-h-10 rounded-full border shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 hover:opacity-80 transition-opacity"
                    style={{
                      borderColor: hasActive ? color : 'var(--color-border)',
                      color: hasActive ? color : 'var(--color-muted)',
                    }}
                  >
                    {first.harness && (
                      <span
                        className="text-xs opacity-70"
                        style={{ color: harnessColor(first.harness) }}
                      >
                        {first.harness}
                      </span>
                    )}
                    <span>{first.projectName}</span>
                    {count > 1 && (
                      <span className="opacity-50">×{count}</span>
                    )}
                    {chains[first.sessionId] && (
                      <ChainBadge state={chains[first.sessionId].state} anchor={chains[first.sessionId].anchor} source="recorded" />
                    )}
                  </Link>
                );
              })}
          </div>
        )}
      </div>

      {tab === 'rewrites' && <RewritesTab onTotal={setRewriteCount} />}

      {/* Live stream — kept mounted (hidden) under the Rewrites tab so the
          buffer, colors and scroll position survive a tab switch. */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-auto font-mono text-base"
        hidden={tab !== 'feed'}
      >
        {entries.length === 0 && connected && (
          <EmptyState
            className="my-4"
            what="Watching for activity across all sessions. Every line a running session writes appears here as it lands."
            action="Start or resume a session in any repo and its first message shows up within seconds:"
            command="cd ~/your/repo && claude"
            link={{ href: '/active', label: 'Active sessions' }}
          />
        )}

        {entries.length > 0 && reasoningOnly && reasoningCount === 0 && (
          <EmptyState
            className="my-4"
            kind="quiet"
            what="No reasoning yet in the live buffer."
            action="Thinking blocks appear here as a model writes them; sealed ones are counted beside the filter. Clear our filter to see everything else."
            onWiden={() => setReasoningOnly(false)}
            widenLabel="Show every entry"
          />
        )}

        {entries.map((item: any, i: number) => (
          <LiveEntry
            key={item.key ?? i}
            item={item} i={i}
            reasoningOnly={reasoningOnly} showThinking={showThinking}
            prettyShell={prettyShell}
            getColorForSession={getColorForSession}
            chain={chains[item.sessionId]}
            entries={entries} hoveredEntry={hoveredEntry}
            mostRecentOutputIdx={mostRecentOutputIdx}
            onEntryMouseEnter={onEntryMouseEnter} onEntryMouseLeave={onEntryMouseLeave}
            onEntryPointerDown={onEntryPointerDown} onEntryTap={onEntryTap}
          />
        ))}
      </div>
    </div>
  );
}
