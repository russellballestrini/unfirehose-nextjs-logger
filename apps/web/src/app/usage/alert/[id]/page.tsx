'use client';

import { fetcher } from '@unturf/unfirehose-ui/fetcher';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import useSWR from 'swr';
import Link from 'next/link';
import { Donut } from '@/components/Donut';
import { UPlotTimeChart } from '@/components/UPlotTimeChart';
import type { ProjectMetadata } from '@unturf/unfirehose/types';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { formatTokens, formatCost, formatRelativeTime, formatTimestamp, gitRemoteToWebUrl, commitUrl } from '@unturf/unfirehose/format';
import { StatCard } from '@unturf/unfirehose-ui/StatCard';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { SecretAlertDetail } from './SecretAlertDetail';

/* eslint-disable @typescript-eslint/no-explicit-any */

const PIE_COLORS = ['#10b981', '#60a5fa', '#a78bfa', '#fbbf24', '#f87171', '#34d399', '#fb923c', '#e879f9'];

// --- Spinner ---

function Spinner() {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-4">
      <div className="relative w-12 h-12">
        <div className="absolute inset-0 border-2 border-[var(--color-border)] rounded-full" />
        <div className="absolute inset-0 border-2 border-transparent border-t-[var(--color-accent)] rounded-full animate-spin" />
        <div className="absolute inset-2 border-2 border-transparent border-t-[var(--color-thinking)] rounded-full animate-spin" style={{ animationDirection: 'reverse', animationDuration: '0.6s' }} />
        <div className="absolute inset-4 border-2 border-transparent border-t-[var(--color-user)] rounded-full animate-spin" style={{ animationDuration: '0.4s' }} />
      </div>
      <div className="text-base text-[var(--color-muted)] animate-pulse">
        Assembling forensic report...
      </div>
    </div>
  );
}

// --- Progress Bar ---

function ProgressBar({ value, max, color }: { value: number; max: number; color?: string }) {
  const pct = max > 0 ? (value / max) * 100 : 0;
  return (
    <div className="w-24 h-2.5 bg-[var(--color-surface-hover)] rounded overflow-hidden inline-block align-middle ml-2">
      <div
        className="h-full rounded transition-all"
        style={{ width: `${Math.min(pct, 100)}%`, background: color ?? 'var(--color-accent)' }}
      />
    </div>
  );
}

// --- Stat Card ---

// --- Thinking Block ---

function ThinkingBlock({ block, forceExpand }: { block: any; forceExpand: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const isExpanded = forceExpand || expanded;
  const content = block.text_content ?? '';

  return (
    <div className="border-l-3 border-[var(--color-thinking)] bg-[var(--color-surface)] rounded-r p-4 space-y-2">
      <div className="flex items-center flex-wrap gap-2 text-base">
        <span className="text-[var(--color-muted)]">{formatTimestamp(block.timestamp)}</span>
        <span className="text-[var(--color-thinking)] font-bold">{block.display_name}</span>
        {block.model && (
          <span className="bg-[var(--color-surface-hover)] px-1.5 py-0.5 rounded text-base text-[var(--color-foreground)]">
            {block.model}
          </span>
        )}
        <span className="bg-[var(--color-surface-hover)] px-1.5 py-0.5 rounded text-base text-[var(--color-muted)]">
          {block.char_count.toLocaleString()} chars
        </span>
        {block.preceding_prompt && (
          <span className="text-[var(--color-user)] italic break-words">
            &ldquo;{block.preceding_prompt}&rdquo;
          </span>
        )}
        {content.length > 500 && !forceExpand && (
          <button
            onClick={() => setExpanded(!expanded)}
            className="text-[var(--color-accent)] hover:underline ml-auto"
          >
            {isExpanded ? 'collapse' : 'expand full'}
          </button>
        )}
      </div>
      <pre className="text-base font-mono whitespace-pre-wrap text-[var(--color-foreground)] leading-relaxed max-h-[80vh] overflow-auto">
        {content}
      </pre>
    </div>
  );
}

// --- Repo Context ---

function RepoContext({ projectName }: { projectName: string }) {
  const { data: meta } = useSWR<ProjectMetadata>(
    `/api/projects/metadata?project=${encodeURIComponent(projectName)}`,
    fetcher
  );

  if (!meta) return <div className="text-base text-[var(--color-muted)] animate-pulse">loading git data...</div>;
  // Every list here is optional: this endpoint answers with an error body
  // for a project it cannot resolve, and reading .length off that took the
  // whole alert page down rather than one panel on it.
  if (!meta.branch && !meta.remotes?.length && !meta.recentCommits?.length) {
    return (
      <EmptyState
        compact
        what="No git repository at this project's path."
        action="Its branch, remotes and the commits around this alert appear here when the project is a git repo."
      />
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        {meta.branch && (
          <span className="inline-block text-base bg-[var(--color-surface-hover)] text-[var(--color-accent)] px-2 py-0.5 rounded font-mono">
            {meta.branch}
          </span>
        )}
        {meta.remotes.filter((r) => r.type === 'fetch').map((r) => {
          const webUrl = gitRemoteToWebUrl(r.url);
          return webUrl ? (
            <a key={`${r.name}-${r.url}`} href={webUrl} target="_blank" rel="noopener noreferrer" className="text-base text-[var(--color-accent)] hover:underline">
              {r.name}: {webUrl.replace(/^https?:\/\//, '')}
            </a>
          ) : (
            <span key={`${r.name}-${r.url}`} className="text-base font-mono text-[var(--color-muted)]">{r.name}: {r.url}</span>
          );
        })}
      </div>
      {meta.recentCommits.length > 0 && (() => {
        const fetchRemote = meta.remotes.find((r) => r.type === 'fetch');
        return (
          <div className="text-base space-y-1 font-mono">
            {meta.recentCommits.slice(0, 8).map((c) => {
              const cUrl = fetchRemote ? commitUrl(fetchRemote.url, c.hash) : null;
              return (
                <div key={c.hash} className="flex gap-2">
                  {cUrl ? (
                    <a href={cUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--color-accent)] hover:underline shrink-0">
                      {c.hash}
                    </a>
                  ) : (
                    <span className="text-[var(--color-accent)] shrink-0">{c.hash}</span>
                  )}
                  <span className="break-words">{c.subject}</span>
                  <span className="text-[var(--color-muted)] shrink-0">
                    {c.author}, {formatRelativeTime(c.date)}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })()}
      {meta.claudeMdExists && meta.claudeMd && (
        <details className="text-base">
          <summary className="text-[var(--color-muted)] cursor-pointer hover:text-[var(--color-foreground)]">CLAUDE.md preview</summary>
          <pre className="mt-1 bg-[var(--color-background)] border border-[var(--color-border)] rounded p-2 whitespace-pre-wrap max-h-32 overflow-auto">
            {meta.claudeMd}
          </pre>
        </details>
      )}
    </div>
  );
}

// --- Narrative Helpers ---

function windowNarrative(minutes: number): string {
  if (minutes <= 5) return `In a brief ${minutes}-minute burst`;
  if (minutes <= 15) return `Over the course of ${minutes} minutes`;
  return `Across a ${minutes}-minute window`;
}

function projectNarrative(projectBreakdown: any[], totalCostUsd: number): string | null {
  const top = projectBreakdown[0];
  if (!top) return null;
  if (projectBreakdown.length === 1) {
    return `the ${top.display_name} project consumed ${formatCost(totalCostUsd)} in equivalent API cost`;
  }
  return `${projectBreakdown.length} projects consumed a combined ${formatCost(totalCostUsd)} in equivalent API cost, with ${top.display_name} accounting for ${top.pct_of_total.toFixed(0)}% of the spend`;
}

function cacheNarrative(hitRate: number): string | null {
  if (hitRate > 50) return `Cache efficiency was strong at ${hitRate}%, keeping input costs in check`;
  if (hitRate > 0) return `Cache hit rate was a modest ${hitRate}%`;
  return null;
}

function reasoningNarrative(count: number, readable: number, sealed: number, chars: number): string | null {
  if (count === 0) return null;
  if (readable > 0 && sealed > 0) {
    return `The model produced ${count} reasoning blocks — ${readable} readable (${chars.toLocaleString()} chars) and ${sealed} sealed by Anthropic`;
  }
  if (sealed > 0) {
    return `The model produced ${count} reasoning blocks, all sealed by Anthropic (claude-opus-4-7 ships signed proofs without readable text)`;
  }
  return `The model produced ${count} reasoning stream${count > 1 ? 's' : ''} totalling ${chars.toLocaleString()} characters of internal reasoning`;
}

function buildAlertNarrative(
  win: any,
  projectBreakdown: any[],
  modelBreakdown: any[],
  reasoningCount: number,
  readableReasoning: number,
  sealedReasoning: number,
  totals: any,
  stats: any,
): string {
  const topModel = modelBreakdown[0];
  const parts = [
    windowNarrative(win.duration_minutes),
    projectNarrative(projectBreakdown, totals.total_cost_usd),
    topModel ? `${topModel.model ?? 'an unknown model'} bore the lion's share at ${formatCost(topModel.cost_usd)}` : null,
    cacheNarrative(stats.cache_hit_rate),
    reasoningNarrative(reasoningCount, readableReasoning, sealedReasoning, stats.reasoning_chars ?? 0),
  ].filter((p): p is string => Boolean(p));
  return `${parts.join('. ')}.`;
}

function splitCostSub(split: Record<string, number> | undefined, key: string): string | undefined {
  return split ? formatCost(split[key] ?? 0) : undefined;
}

// --- Report Sections ---

function AlertHeader({
  alert,
  ratio,
  windowMinutes,
  onAcknowledge,
}: {
  alert: any;
  ratio: string;
  windowMinutes: number;
  onAcknowledge: () => void;
}) {
  return (
    <div className={`rounded p-5 space-y-3 border ${alert.acknowledged ? 'bg-[var(--color-surface)] border-[var(--color-border)]' : 'bg-red-950/30 border-[var(--color-error)]'}`}>
      <div className="flex items-center justify-between">
        <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.2em] font-bold">
          Alert Investigation Report
        </div>
        {alert.acknowledged ? (
          <span className="text-base text-[var(--color-accent)] bg-[var(--color-surface-hover)] px-2 py-0.5 rounded uppercase">Acknowledged</span>
        ) : (
          <button
            onClick={onAcknowledge}
            className="text-base px-3 py-1 bg-[var(--color-error)] text-white rounded font-bold hover:opacity-90 transition-opacity"
          >
            Acknowledge
          </button>
        )}
      </div>
      <div className="text-lg font-bold">
        #{alert.id}{' '}
        <span className="text-[var(--color-muted)] font-normal text-base">{formatTimestamp(alert.triggered_at)}</span>
      </div>
      <div className="flex items-center gap-4 text-base flex-wrap">
        <span className="bg-[var(--color-error)] text-white px-2 py-0.5 rounded text-base font-bold uppercase">
          {alert.metric.replace(/_/g, ' ')}
        </span>
        <span>
          <span className="text-[var(--color-muted)]">threshold</span>{' '}
          <span className="font-bold">{formatTokens(alert.threshold_value)}</span>
        </span>
        <span>
          <span className="text-[var(--color-muted)]">actual</span>{' '}
          <span className="font-bold text-[var(--color-error)]">{formatTokens(alert.actual_value)}</span>
        </span>
        <span className="text-[var(--color-error)] font-bold text-lg">{ratio}x</span>
        <span className="bg-[var(--color-surface-hover)] text-[var(--color-muted)] px-2 py-0.5 rounded text-base">
          {windowMinutes}min window
        </span>
      </div>
    </div>
  );
}

function ExecutiveSummary({
  totals,
  stats,
  sessionCount,
  narrative,
}: {
  totals: any;
  stats: any;
  sessionCount: number;
  narrative: string;
}) {
  const split = totals.cost_split_usd;
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-4">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        A &mdash; Executive Summary
      </div>

      {/* Stat cards grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-2">
        <StatCard label="Total Cost" value={formatCost(totals.total_cost_usd)} sub={`${formatCost(stats.cost_per_minute)}/min`} tone="warn" />
        <StatCard label="Total Tokens" value={formatTokens(totals.total_tokens)} sub={`${formatTokens(stats.tokens_per_minute)}/min`} />
        <StatCard label="Messages" value={totals.messages.toLocaleString()} sub={`${sessionCount} sessions`} />
        <StatCard label="Output Share" value={`${stats.output_share_pct}%`} sub={`${formatTokens(totals.output_tokens)} of ${formatTokens(totals.total_tokens)}`} />
        <StatCard label="Cache Hit Rate" value={`${stats.cache_hit_rate}%`} sub={`${formatTokens(totals.cache_read_tokens)} cached`} />
      </div>

      {/* Second row */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-2">
        {/* Costs come from totals.cost_split_usd, priced per model by the API. */}
        <StatCard label="Input Tokens" value={formatTokens(totals.input_tokens)} sub={splitCostSub(split, 'input')} />
        <StatCard label="Output Tokens" value={formatTokens(totals.output_tokens)} sub={splitCostSub(split, 'output')} tone={stats.output_share_pct > 40 ? 'warn' : 'default'} />
        <StatCard label="Cache Read" value={formatTokens(totals.cache_read_tokens)} sub={splitCostSub(split, 'cache_read')} />
        <StatCard label="Cache Write" value={formatTokens(totals.cache_creation_tokens)} sub={splitCostSub(split, 'cache_write')} />
        <StatCard label="I/O Ratio" value={`${stats.input_output_ratio}:1`} sub={`${stats.unique_models} model${stats.unique_models !== 1 ? 's' : ''}`} />
      </div>

      {/* Narrative */}
      <div className="text-base leading-relaxed text-[var(--color-foreground)] border-l-2 border-[var(--color-accent)] pl-4 italic">
        {narrative}
      </div>
    </div>
  );
}

function AlertTimelineSection({ timeline }: { timeline: any[] | undefined }) {
  if (!timeline || timeline.length <= 1) return null;
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-3">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        Token Burn &mdash; Minute by Minute
      </div>
      <UPlotTimeChart
        data={timeline.map((t: any) => ({
          ...t,
          tsMs: new Date(String(t.minute).length <= 10 ? t.minute + 'T00:00Z' : t.minute + 'Z').getTime(),
        }))}
        height={200}
        syncKey="alert-burn"
        domain={null}
        yMin={0}
        series={[
          { key: 'input_tokens', label: 'Input', stroke: '#60a5fa', fill: 'rgba(96,165,250,0.15)' },
          { key: 'output_tokens', label: 'Output', stroke: '#a78bfa', fill: 'rgba(167,139,250,0.15)' },
          { key: 'cache_read_tokens', label: 'Cache Read', stroke: '#10b981', fill: 'rgba(16,185,129,0.10)' },
        ]}
      />
    </div>
  );
}

function ProjectCostSection({ projectBreakdown }: { projectBreakdown: any[] }) {
  if (projectBreakdown.length === 0) return null;
  const projectPie = projectBreakdown
    .filter((p: any) => p.cost_usd > 0)
    .map((p: any) => ({ name: p.display_name, value: p.cost_usd }));

  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-4">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        B &mdash; Cost by Project
      </div>

      <div className="flex gap-6 items-start">
        <div className="flex-1 overflow-x-auto">
          <table className="w-full text-base">
            <thead>
              <tr className="text-left text-[var(--color-muted)] border-b border-[var(--color-border)]">
                <th className="pb-2">Project</th>
                <th className="pb-2 text-right">Input</th>
                <th className="pb-2 text-right">Output</th>
                <th className="pb-2 text-right">Cache</th>
                <th className="pb-2 text-right">Msgs</th>
                <th className="pb-2 text-right">Cost</th>
                <th className="pb-2 text-right">Share</th>
              </tr>
            </thead>
            <tbody>
              {projectBreakdown.map((p: any, i: number) => (
                <tr key={p.name} className={`border-b border-[var(--color-border)] ${i === 0 ? 'bg-[var(--color-background)]' : ''}`}>
                  <td className="py-2 font-bold">
                    <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />
                    {p.display_name}
                  </td>
                  <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(p.input_tokens)}</td>
                  <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(p.output_tokens)}</td>
                  <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(p.cache_read_tokens + p.cache_creation_tokens)}</td>
                  <td className="py-2 text-right text-[var(--color-muted)]">{p.message_count}</td>
                  <td className="py-2 text-right font-bold text-[var(--color-error)]">{formatCost(p.cost_usd)}</td>
                  <td className="py-2 text-right whitespace-nowrap">
                    {p.pct_of_total.toFixed(1)}%
                    <ProgressBar value={p.pct_of_total} max={100} color={PIE_COLORS[i % PIE_COLORS.length]} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {projectPie.length > 1 && (
          <div className="shrink-0 w-44">
            <Donut data={projectPie.map((d: any, i: number) => ({ ...d, color: PIE_COLORS[i % PIE_COLORS.length] }))} format={formatCost} height={160} />
          </div>
        )}
      </div>
    </div>
  );
}

function ModelCostSection({ modelBreakdown }: { modelBreakdown: any[] }) {
  if (modelBreakdown.length === 0) return null;
  const modelPie = modelBreakdown
    .filter((m: any) => m.cost_usd > 0)
    .map((m: any) => ({ name: m.model ?? 'unknown', value: m.cost_usd }));

  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-4">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        C &mdash; Cost by Model
      </div>

      <div className="flex gap-6 items-start">
        <div className="flex-1 overflow-x-auto">
          <table className="w-full text-base">
            <thead>
              <tr className="text-left text-[var(--color-muted)] border-b border-[var(--color-border)]">
                <th className="pb-2">Model</th>
                <th className="pb-2 text-right">Messages</th>
                <th className="pb-2 text-right">Input</th>
                <th className="pb-2 text-right">Output</th>
                <th className="pb-2 text-right">Cache</th>
                <th className="pb-2 text-right">Cost</th>
                <th className="pb-2 text-right">$/msg</th>
              </tr>
            </thead>
            <tbody>
              {modelBreakdown.map((m: any, i: number) => {
                const costPerMsg = m.message_count > 0 ? m.cost_usd / m.message_count : 0;
                return (
                  <tr key={i} className="border-b border-[var(--color-border)]">
                    <td className="py-2 font-mono font-bold">
                      <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />
                      {m.model ?? 'unknown'}
                    </td>
                    <td className="py-2 text-right text-[var(--color-muted)]">{m.message_count}</td>
                    <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(m.input_tokens)}</td>
                    <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(m.output_tokens)}</td>
                    <td className="py-2 text-right text-[var(--color-muted)]">{formatTokens(m.cache_read_tokens + m.cache_creation_tokens)}</td>
                    <td className="py-2 text-right font-bold text-[var(--color-error)]">{formatCost(m.cost_usd)}</td>
                    <td className="py-2 text-right text-[var(--color-muted)]">{formatCost(costPerMsg)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {modelPie.length > 1 && (
          <div className="shrink-0 w-44">
            <Donut data={modelPie.map((d: any, i: number) => ({ ...d, color: PIE_COLORS[i % PIE_COLORS.length] }))} format={formatCost} height={160} />
          </div>
        )}
      </div>
    </div>
  );
}

function ActiveSessionsSection({ activeSessions }: { activeSessions: any[] }) {
  if (activeSessions.length === 0) return null;
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-3">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        D &mdash; Active Sessions ({activeSessions.length})
      </div>
      <div className="space-y-1">
        {activeSessions.map((s: any) => (
          <div key={s.session_uuid} className="flex items-center gap-3 text-base py-2 px-2 rounded hover:bg-[var(--color-surface-hover)] border-b border-[var(--color-border)] last:border-0">
            <span className="font-bold w-36 break-words">{s.display_name}</span>
            {s.git_branch && (
              <span className="bg-[var(--color-surface-hover)] text-[var(--color-accent)] px-1.5 py-0.5 rounded font-mono text-base shrink-0">
                {s.git_branch}
              </span>
            )}
            <span className="text-[var(--color-muted)] break-words">
              {s.first_prompt || 'no initial prompt'}
            </span>
            <span className="text-[var(--color-muted)] shrink-0">{s.message_count} msgs</span>
            <span className="font-bold shrink-0">{formatTokens(s.input_tokens + s.output_tokens)}</span>
            <Link
              href={`/projects/${encodeURIComponent(s.project_name)}/${s.session_uuid}`}
              className="text-[var(--color-accent)] hover:underline shrink-0"
            >
              inspect &rarr;
            </Link>
          </div>
        ))}
      </div>
    </div>
  );
}

function RepoContextSection({ activeSessions }: { activeSessions: any[] }) {
  const uniqueProjects = [...new Set(activeSessions.map((s: any) => s.project_name))] as string[];
  if (uniqueProjects.length === 0) return null;
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-4">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        E &mdash; Repository Context
      </div>
      {uniqueProjects.map((proj: string) => {
        const displayName = activeSessions.find((s: any) => s.project_name === proj)?.display_name ?? proj;
        return (
          <div key={proj} className="border-l-2 border-[var(--color-accent)] pl-4 space-y-2">
            <div className="text-base font-bold">{displayName}</div>
            <RepoContext projectName={proj} />
          </div>
        );
      })}
    </div>
  );
}

function UserPromptsSection({ userPrompts }: { userPrompts: any[] | undefined }) {
  if (!userPrompts || userPrompts.length === 0) return null;
  return (
    <div className="bg-[var(--color-surface)] border border-[var(--color-border)] rounded p-5 space-y-3">
      <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
        F &mdash; What the Human Asked ({userPrompts.length} prompts)
      </div>
      <div className="space-y-2">
        {userPrompts.map((p: any, i: number) => (
          <div key={i} className="border-l-2 border-[var(--color-user)] pl-3 py-1">
            <div className="flex items-center gap-2 text-base text-[var(--color-muted)]">
              <span>{formatTimestamp(p.timestamp)}</span>
              <span className="text-[var(--color-user)] font-bold">{p.display_name}</span>
            </div>
            <div className="text-base text-[var(--color-foreground)] mt-0.5">
              {p.prompt}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ReasoningStreamsSection({
  reasoningBlocks,
  readableReasoning,
  sealedReasoning,
  reasoningChars,
  expandAll,
  onToggleExpand,
}: {
  reasoningBlocks: any[] | undefined;
  readableReasoning: number;
  sealedReasoning: number;
  reasoningChars: number;
  expandAll: boolean;
  onToggleExpand: () => void;
}) {
  if (!reasoningBlocks || reasoningBlocks.length === 0) return null;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-base text-[var(--color-muted)] uppercase tracking-[0.15em] font-bold">
          G &mdash; Reasoning Streams
          <span className="normal-case tracking-normal font-normal ml-2">
            {reasoningBlocks.length} blocks
            {readableReasoning > 0 && `, ${reasoningChars.toLocaleString()} readable chars`}
            {sealedReasoning > 0 && `, ${sealedReasoning} sealed by Anthropic`}
          </span>
        </div>
        <button
          onClick={onToggleExpand}
          className="text-base text-[var(--color-accent)] hover:underline"
        >
          {expandAll ? 'Collapse All' : 'Expand All'}
        </button>
      </div>
      <div className="text-base text-[var(--color-muted)] italic">
        Latest first. Sealed blocks (claude-opus-4-7) are signed proofs without readable text.
      </div>
      <div className="space-y-2">
        {reasoningBlocks.map((b: any, i: number) => (
          <ThinkingBlock key={i} block={b} forceExpand={expandAll} />
        ))}
      </div>
    </div>
  );
}

// --- Main Page ---

export default function AlertDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const [expandAll, setExpandAll] = useState(false);

  const { data, error } = useSWR(`/api/alerts/${id}`, fetcher);

  if (error) {
    return (
      <div className="text-[var(--color-error)] p-8">
        Failed to load alert: {String(error)}
      </div>
    );
  }
  if (!data) return <Spinner />;
  if (data.error) {
    return (
      <div className="text-[var(--color-error)] p-8">
        {data.error}: {data.detail ?? ''}
      </div>
    );
  }
  if (data.secret) return <SecretAlertDetail alert={data.alert} secret={data.secret} words={data.words} />;

  const {
    alert, window: win, projectBreakdown, modelBreakdown,
    activeSessions, reasoningBlocks, timeline, userPrompts, totals, stats,
  } = data;
  const sealedReasoning = stats?.sealed_reasoning_blocks ?? 0;
  const reasoningCount = reasoningBlocks?.length ?? 0;
  const readableReasoning = reasoningCount - sealedReasoning;
  const ratio = stats ? (alert.actual_value / alert.threshold_value).toFixed(2) : '?';

  const acknowledge = async () => {
    await fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'acknowledge', id: alert.id }),
    });
    window.location.reload();
  };

  const narrative = buildAlertNarrative(
    win, projectBreakdown, modelBreakdown, reasoningCount, readableReasoning, sealedReasoning, totals, stats,
  );

  return (
    <div className="space-y-6 max-w-6xl">
      <PageContext
        pageType="alert-detail"
        summary={`Alert #${alert.id}: ${alert.metric} exceeded ${formatTokens(alert.threshold_value)} (actual: ${formatTokens(alert.actual_value)}, ${ratio}x) in ${win.duration_minutes}min window. Total cost: ${formatCost(totals.total_cost_usd)}.`}
        metrics={{
          alert_id: alert.id,
          metric: alert.metric,
          ratio,
          window_minutes: win.duration_minutes,
          total_cost: totals.total_cost_usd,
          cost_per_minute: stats.cost_per_minute,
          projects_involved: projectBreakdown.length,
          reasoning_blocks: stats.reasoning_blocks ?? stats.thinking_blocks,
          sealed_reasoning_blocks: sealedReasoning,
        }}
      />

      {/* Navigation */}
      <div className="flex items-center gap-3">
        <Link href="/usage" className="text-base text-[var(--color-accent)] hover:underline">
          &larr; Usage Monitor
        </Link>
        <span className="text-base text-[var(--color-border)]">/</span>
        <span className="text-base text-[var(--color-muted)]">Alert #{alert.id}</span>
      </div>

      <AlertHeader alert={alert} ratio={ratio} windowMinutes={win.duration_minutes} onAcknowledge={acknowledge} />
      <ExecutiveSummary totals={totals} stats={stats} sessionCount={activeSessions.length} narrative={narrative} />
      <AlertTimelineSection timeline={timeline} />
      <ProjectCostSection projectBreakdown={projectBreakdown} />
      <ModelCostSection modelBreakdown={modelBreakdown} />
      <ActiveSessionsSection activeSessions={activeSessions} />
      <RepoContextSection activeSessions={activeSessions} />
      <UserPromptsSection userPrompts={userPrompts} />
      <ReasoningStreamsSection
        reasoningBlocks={reasoningBlocks}
        readableReasoning={readableReasoning}
        sealedReasoning={sealedReasoning}
        reasoningChars={stats.reasoning_chars ?? 0}
        expandAll={expandAll}
        onToggleExpand={() => setExpandAll(!expandAll)}
      />
    </div>
  );
}
