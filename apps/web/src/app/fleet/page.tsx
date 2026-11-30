'use client';

import { useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import { PageContext } from '@unturf/unfirehose-ui/PageContext';
import { StatCard } from '@unturf/unfirehose-ui/StatCard';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';
import { TimeRangeSelect, useTimeRange } from '@unturf/unfirehose-ui/TimeRangeSelect';
import { formatCost, formatRelativeTime, formatTokens, truncate } from '@unturf/unfirehose/format';
import {
  FLEET_RANGES,
  parseFleetRange,
  type FleetOrigin,
  type FleetResponse,
  type FleetSeatSummary,
  type FleetSessionRow,
} from '@/lib/fleet';

const ORIGIN_LABELS: Record<FleetOrigin, string> = {
  replicated: 'replicated',
  'fleet-worker': 'fleet worker',
  local: 'local host',
};

const ORIGIN_STYLE: Record<FleetOrigin, string> = {
  replicated: 'border-[var(--color-accent)] text-[var(--color-accent)]',
  'fleet-worker': 'border-[var(--color-user)] text-[var(--color-user)]',
  local: 'border-[var(--color-border)] text-[var(--color-muted)]',
};

const EMPTY_SUMMARY: FleetResponse['summary'] = {
  activeHosts: 0,
  activeSeats: 0,
  fleetSeats: 0,
  sessions: 0,
  messages: 0,
  totalTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUSD: 0,
  measuredCostUSD: 0,
  energyCostUSD: 0,
};

function normalizeFleetSummary(raw?: Partial<FleetResponse['summary']>): FleetResponse['summary'] {
  const out = { ...EMPTY_SUMMARY };
  if (!raw) return out;
  for (const k of Object.keys(EMPTY_SUMMARY) as Array<keyof FleetResponse['summary']>) {
    const v = raw[k];
    if (typeof v === 'number') out[k] = v;
  }
  return out;
}

function OriginBadge({ origin }: { origin: FleetOrigin }) {
  return (
    <span className={`inline-block px-1.5 py-0.5 text-xs rounded border font-mono ${ORIGIN_STYLE[origin]}`}>
      {ORIGIN_LABELS[origin]}
    </span>
  );
}

function costSubtitle(measured: number, energy: number): string | undefined {
  const parts: string[] = [];
  if (measured > 0) parts.push(`${formatCost(measured)} invoiced`);
  if (energy > 0) parts.push(`${formatCost(energy)} power`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function FilterChipGroup({
  label,
  allLabel,
  items,
  selected,
  onSelect,
}: {
  label: string;
  allLabel: string;
  items: string[];
  selected: string;
  onSelect: (value: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-[var(--color-muted)] uppercase tracking-wider mr-1">{label}</span>
      <button
        type="button"
        aria-pressed={selected === ''}
        onClick={() => onSelect('')}
        className={`px-2.5 py-1 text-xs rounded border transition-colors cursor-pointer ${
          selected === ''
            ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-foreground)] font-bold'
            : 'border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
        }`}
      >
        {allLabel}
      </button>
      {items.map((item) => {
        const active = selected === item;
        return (
          <button
            key={item}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(active ? '' : item)}
            className={`px-2.5 py-1 text-xs font-mono rounded border transition-colors cursor-pointer ${
              active
                ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-foreground)] font-bold'
                : 'border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
            }`}
          >
            {item}
          </button>
        );
      })}
    </div>
  );
}

function FleetSummaryCards({
  summary,
  replicatedHostCount,
  localHost,
}: {
  summary: FleetResponse['summary'];
  replicatedHostCount: number;
  localHost: string | undefined;
}) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
      <StatCard
        label="Active Hosts"
        value={summary.activeHosts.toLocaleString()}
        sub={replicatedHostCount > 0 ? `${replicatedHostCount} replicated` : localHost}
      />
      <StatCard
        label="Active Seats"
        value={summary.activeSeats.toLocaleString()}
        sub={`${summary.fleetSeats} fleet seat${summary.fleetSeats === 1 ? '' : 's'}`}
      />
      <StatCard
        label="Sessions"
        value={summary.sessions.toLocaleString()}
        sub={`${summary.messages.toLocaleString()} messages`}
      />
      <StatCard
        label="Tokens"
        value={formatTokens(summary.totalTokens)}
        sub={`${formatTokens(summary.inputTokens)} in · ${formatTokens(summary.outputTokens)} out`}
      />
      <StatCard
        label="Total Cost"
        value={formatCost(summary.costUSD)}
        tone="accent"
        sub={costSubtitle(summary.measuredCostUSD, summary.energyCostUSD)}
      />
    </div>
  );
}

function FleetFilterBar({
  availableHosts,
  availableSeats,
  selectedHost,
  selectedSeat,
  onSelectHost,
  onSelectSeat,
  onClearHostAndSeat,
}: {
  availableHosts: string[];
  availableSeats: string[];
  selectedHost: string;
  selectedSeat: string;
  onSelectHost: (host: string) => void;
  onSelectSeat: (seat: string) => void;
  onClearHostAndSeat: () => void;
}) {
  if (availableHosts.length === 0 && availableSeats.length === 0) return null;
  return (
    <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-3 space-y-2.5">
      <FilterChipGroup
        label="Hosts"
        allLabel="All hosts"
        items={availableHosts}
        selected={selectedHost}
        onSelect={onSelectHost}
      />
      <FilterChipGroup
        label="Seats"
        allLabel="All seats"
        items={availableSeats}
        selected={selectedSeat}
        onSelect={onSelectSeat}
      />
      {(selectedHost || selectedSeat) && (
        <div className="pt-1">
          <button
            type="button"
            onClick={onClearHostAndSeat}
            className="text-xs text-[var(--color-accent)] hover:underline cursor-pointer"
          >
            Clear host &amp; seat filters
          </button>
        </div>
      )}
    </div>
  );
}

function FleetStatusNotice({
  error,
  isLoading,
  hasData,
  hasSeats,
  hasFilters,
  range,
  onClearFilters,
}: {
  error: unknown;
  isLoading: boolean;
  hasData: boolean;
  hasSeats: boolean;
  hasFilters: boolean;
  range: string;
  onClearFilters: () => void;
}) {
  if (error && !hasData) {
    return (
      <EmptyState
        what="Fleet activity could not be loaded."
        action="Check that the local web server can read our SQLite database, then reload."
      />
    );
  }
  if (!error && isLoading && !hasData) {
    return <div className="text-[var(--color-muted)] text-sm">Loading fleet activity…</div>;
  }
  if (!error && !isLoading && !hasSeats) {
    return (
      <EmptyState
        kind={hasFilters ? 'quiet' : 'first-run'}
        range={range}
        what="No fleet activity recorded in this window."
        action={
          hasFilters
            ? 'Try widening the time window or clearing host and seat filters.'
            : 'Run a local harness or fleet mission; worker homes and replicated seats appear automatically after ingest.'
        }
        onWiden={hasFilters ? onClearFilters : undefined}
        widenLabel="Show all fleet history"
      />
    );
  }
  return null;
}

function FleetHostsTable({
  seats,
  selectedHost,
  selectedSeat,
  onSelectHost,
  onSelectSeat,
}: {
  seats: FleetSeatSummary[];
  selectedHost: string;
  selectedSeat: string;
  onSelectHost: (host: string) => void;
  onSelectSeat: (seat: string) => void;
}) {
  if (seats.length === 0) return null;
  return (
    <section className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-base font-bold text-[var(--color-muted)]">Hosts &amp; Seats</h2>
        <span className="text-xs text-[var(--color-muted)]">{seats.length} seat{seats.length === 1 ? '' : 's'}</span>
      </div>
      <div className="overflow-x-auto">
        <table aria-label="Fleet hosts and seats breakdown" className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[var(--color-border)] text-xs text-[var(--color-muted)]">
              <th scope="col" className="py-2 pr-3 font-medium">Host</th>
              <th scope="col" className="py-2 pr-3 font-medium">Seat</th>
              <th scope="col" className="py-2 pr-3 font-medium">Origin</th>
              <th scope="col" className="py-2 pr-3 font-medium">Harnesses</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Sessions</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Messages</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Tokens</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Cost</th>
              <th scope="col" className="py-2 font-medium text-right">Last Active</th>
            </tr>
          </thead>
          <tbody>
            {seats.map((row) => (
              <tr
                key={`${row.host}:${row.seat}`}
                className="border-b border-[var(--color-border)]/60 hover:bg-[var(--color-surface-hover)]"
              >
                <td className="py-2 pr-3 font-mono text-sm">
                  <button
                    type="button"
                    aria-label={`Filter by host ${row.host}`}
                    onClick={() => onSelectHost(selectedHost === row.host ? '' : row.host)}
                    className="hover:text-[var(--color-accent)] cursor-pointer text-left"
                  >
                    {row.host}
                  </button>
                </td>
                <td className="py-2 pr-3 font-mono text-sm">
                  <button
                    type="button"
                    aria-label={`Filter by seat ${row.seat}`}
                    onClick={() => onSelectSeat(selectedSeat === row.seat ? '' : row.seat)}
                    className="hover:text-[var(--color-accent)] cursor-pointer text-left"
                  >
                    {row.seat}
                  </button>
                </td>
                <td className="py-2 pr-3 whitespace-nowrap">
                  <OriginBadge origin={row.origin} />
                </td>
                <td className="py-2 pr-3 text-sm text-[var(--color-muted)]">
                  {row.harnesses.join(', ') || '—'}
                </td>
                <td className="py-2 pr-3 font-mono text-sm text-right">{row.sessions.toLocaleString()}</td>
                <td className="py-2 pr-3 font-mono text-sm text-right">{row.messages.toLocaleString()}</td>
                <td className="py-2 pr-3 font-mono text-sm text-right">{formatTokens(row.totalTokens)}</td>
                <td className="py-2 pr-3 font-mono text-sm text-right">
                  <div>{formatCost(row.costUSD)}</div>
                  {row.measuredCostUSD > 0 && (
                    <div className="text-xs text-[var(--color-muted)]">{formatCost(row.measuredCostUSD)} inv</div>
                  )}
                </td>
                <td className="py-2 text-sm text-[var(--color-muted)] text-right whitespace-nowrap" title={row.lastActive ?? ''}>
                  {row.lastActive ? formatRelativeTime(row.lastActive) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function FleetSessionsTable({ sessions }: { sessions: FleetSessionRow[] }) {
  if (sessions.length === 0) return null;
  return (
    <section className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-base font-bold text-[var(--color-muted)]">Recent Fleet Sessions</h2>
        <span className="text-xs text-[var(--color-muted)]">{sessions.length} shown</span>
      </div>
      <div className="overflow-x-auto">
        <table aria-label="Recent fleet sessions" className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-[var(--color-border)] text-xs text-[var(--color-muted)]">
              <th scope="col" className="py-2 pr-3 font-medium">When</th>
              <th scope="col" className="py-2 pr-3 font-medium">Host / Seat</th>
              <th scope="col" className="py-2 pr-3 font-medium">Session &amp; Project</th>
              <th scope="col" className="py-2 pr-3 font-medium">Harness / Model</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Messages</th>
              <th scope="col" className="py-2 pr-3 font-medium text-right">Tokens</th>
              <th scope="col" className="py-2 font-medium text-right">Cost</th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((s) => {
              const projectHref = `/projects/${encodeURIComponent(s.projectName)}`;
              const sessionHref = `${projectHref}/${encodeURIComponent(s.sessionUuid)}`;
              return (
                <tr
                  key={s.sessionUuid}
                  className="border-b border-[var(--color-border)]/60 hover:bg-[var(--color-surface-hover)] align-top"
                >
                  <td className="py-2 pr-3 text-sm text-[var(--color-muted)] whitespace-nowrap" title={s.lastActive ?? ''}>
                    {s.lastActive ? formatRelativeTime(s.lastActive) : '—'}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <div className="font-mono text-sm">{s.host}</div>
                    <div className="text-xs text-[var(--color-muted)] font-mono flex items-center gap-1.5 mt-0.5">
                      <span>{s.seat}</span>
                      {s.mission && <span>· {s.mission}</span>}
                    </div>
                  </td>
                  <td className="py-2 pr-3 min-w-0">
                    <Link
                      href={sessionHref}
                      className="text-sm font-medium hover:text-[var(--color-accent)] hover:underline block"
                    >
                      {truncate(s.displayName, 80)}
                    </Link>
                    <Link
                      href={projectHref}
                      className="text-xs text-[var(--color-muted)] hover:text-[var(--color-accent)]"
                    >
                      {s.projectDisplayName}
                    </Link>
                  </td>
                  <td className="py-2 pr-3 text-sm">
                    <div className="font-mono">{s.harness}</div>
                    {s.models.length > 0 && (
                      <div className="text-xs text-[var(--color-muted)] font-mono">
                        {truncate(s.models.join(', '), 44)}
                      </div>
                    )}
                  </td>
                  <td className="py-2 pr-3 font-mono text-sm text-right">{s.messages.toLocaleString()}</td>
                  <td className="py-2 pr-3 font-mono text-sm text-right">{formatTokens(s.totalTokens)}</td>
                  <td className="py-2 font-mono text-sm text-right whitespace-nowrap">{formatCost(s.costUSD)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function FleetPage() {
  const [rawRange, setRange] = useTimeRange('fleet_range', '7d');
  const range = parseFleetRange(rawRange);
  const [selectedHost, setSelectedHost] = useState('');
  const [selectedSeat, setSelectedSeat] = useState('');

  const params = new URLSearchParams({ range });
  if (selectedHost) params.set('host', selectedHost);
  if (selectedSeat) params.set('seat', selectedSeat);

  const { data, error, isLoading } = useSWR<FleetResponse>(`/api/fleet?${params.toString()}`, fetcher, {
    refreshInterval: 30_000,
    keepPreviousData: true,
  });

  const summary = normalizeFleetSummary(data?.summary);
  const hosts = data?.hosts ?? [];
  const seats = data?.seats ?? [];
  const recentSessions = data?.recentSessions ?? [];
  const availableHosts = data?.availableHosts ?? [];
  const availableSeats = data?.availableSeats ?? [];
  const replicatedHostCount = hosts.filter((h) => h.replicated).length;
  const hasFilters = Boolean(selectedHost || selectedSeat || range !== 'all');

  function clearFilters() {
    setSelectedHost('');
    setSelectedSeat('');
    setRange('all');
  }

  return (
    <div className="space-y-6">
      <PageContext
        pageType="fleet"
        summary={`Fleet view (${range}): ${summary.activeHosts} hosts, ${summary.activeSeats} seats, ${summary.sessions} sessions, ${formatCost(summary.costUSD)} total cost.`}
        metrics={{
          range,
          hosts: summary.activeHosts,
          seats: summary.activeSeats,
          fleet_seats: summary.fleetSeats,
          sessions: summary.sessions,
          tokens: summary.totalTokens,
          cost_usd: Number(summary.costUSD.toFixed(4)),
        }}
      />

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold">Fleet</h1>
          <p className="text-[var(--color-muted)]">
            Who ran what, where, when, and at what cost across local workers, mesh-replicated seats, and this host.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--color-muted)]">Window</span>
          <TimeRangeSelect value={range} onChange={setRange} options={FLEET_RANGES} />
        </div>
      </div>

      <FleetSummaryCards
        summary={summary}
        replicatedHostCount={replicatedHostCount}
        localHost={data?.localHost}
      />

      <FleetFilterBar
        availableHosts={availableHosts}
        availableSeats={availableSeats}
        selectedHost={selectedHost}
        selectedSeat={selectedSeat}
        onSelectHost={setSelectedHost}
        onSelectSeat={setSelectedSeat}
        onClearHostAndSeat={() => {
          setSelectedHost('');
          setSelectedSeat('');
        }}
      />

      <FleetStatusNotice
        error={error}
        isLoading={isLoading}
        hasData={Boolean(data)}
        hasSeats={seats.length > 0}
        hasFilters={hasFilters}
        range={range}
        onClearFilters={clearFilters}
      />

      <FleetHostsTable
        seats={seats}
        selectedHost={selectedHost}
        selectedSeat={selectedSeat}
        onSelectHost={setSelectedHost}
        onSelectSeat={setSelectedSeat}
      />

      <FleetSessionsTable sessions={recentSessions} />
    </div>
  );
}
