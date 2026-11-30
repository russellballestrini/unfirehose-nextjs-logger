'use client';

import { postSetting } from '@/lib/settings-write';
import { useHashTab } from '@/lib/use-hash-tab';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';

import { DEFAULT_KWH_RATE as PRICING_DEFAULT_KWH_RATE } from '@unturf/unfirehose/pricing';

import { useParams } from 'next/navigation';
import useSWR from 'swr';
import Link from 'next/link';
import React, { useState, useEffect, useCallback, useDeferredValue, useMemo, useRef } from 'react';
import { useTimeRange, getTimeRangeMinutes, TIME_RANGE_OPTIONS } from '@unturf/unfirehose-ui/TimeRangeSelect';
import { handleTabKeyDown } from '@unturf/unfirehose-ui/TabStrip';
import { toNodeSeries, seriesBounds } from '@/lib/node-series';
import { resolveMeshHostname } from '@/lib/node-vitals';
import { memCapGB as hardwareMemCapGB } from '@/lib/mesh-probe';
// uplot CSS is bundled by UPlotTimeChart's import

// Re-exported from @unturf/unfirehose/pricing so pages and server cost math
// cannot drift apart — this file used 0.31 while pricing.ts used 0.33.
const DEFAULT_KWH_RATE = PRICING_DEFAULT_KWH_RATE;

/* eslint-disable @typescript-eslint/no-explicit-any */

type BootStatus = { state: 'idle' } | { state: 'verifying' } | { state: 'success'; version: string; steps: any[] } | { state: 'error'; detail: string; steps?: any[] };

const TABS = ['Overview', 'Harnesses', 'Processes', 'Containers', 'Bootstrap', 'Settings'] as const;
type Tab = (typeof TABS)[number];
import { OverviewTab, HarnessesTab, ProcessesTab, ContainersTab, BootstrapTab, SettingsTab } from './tabs';
import type { Harness } from '@/lib/harnesses';

const NODE_TAB_COMPONENTS: Record<Tab, React.ComponentType<any>> = {
  Overview: OverviewTab,
  Harnesses: HarnessesTab,
  Processes: ProcessesTab,
  Containers: ContainersTab,
  Bootstrap: BootstrapTab,
  Settings: SettingsTab,
};

interface NodeEnergySummary {
  idleWatts: number | null;
  standingMonthlyUSD: number | null;
  attributedUSD: number;
  unattributedUSD: number;
}

interface NodePowerSummary {
  systemWatts: number;
  gpuWatts: number;
  totalWatts: number;
  kwhPerMonth: number;
  elecPerMonth: number;
  totalPerMonth: number;
}

function closestRangeForZoom(spanMs: number): string {
  for (const opt of TIME_RANGE_OPTIONS) {
    if (opt.ms > 0 && opt.ms >= spanMs) return opt.value;
  }
  return TIME_RANGE_OPTIONS[TIME_RANGE_OPTIONS.length - 2].value;
}

// Direct-DOM updaters. querySelectorAll finds every overlay across all 8
// charts in one shot; transform/translateX is GPU-composited (no reflow).
function updateCursors(xPx: number | null): void {
  const els = document.querySelectorAll<HTMLElement>('[data-chart-cursor="node-detail"]');
  if (xPx == null) {
    els.forEach(el => { el.style.opacity = '0'; });
    return;
  }
  els.forEach(el => {
    el.style.transform = `translate3d(${xPx}px, 0, 0)`;
    el.style.opacity = '1';
  });
}

function updateDragRects(aPx: number | null, bPx: number | null): void {
  const els = document.querySelectorAll<HTMLElement>('[data-chart-drag="node-detail"]');
  if (aPx == null || bPx == null) {
    els.forEach(el => { el.style.opacity = '0'; });
    return;
  }
  const lo = Math.min(aPx, bPx);
  const w = Math.abs(bPx - aPx);
  els.forEach(el => {
    el.style.transform = `translate3d(${lo}px, 0, 0)`;
    el.style.width = `${w}px`;
    el.style.opacity = '1';
  });
}

function computeNodePower(
  node: any,
  kwhRate: number,
  ispCost: number,
  diskOverride: number | undefined,
  wattsOverride: number | undefined,
): NodePowerSummary {
  let systemWatts = wattsOverride || node?.powerWatts || 0;
  if (!wattsOverride && diskOverride !== undefined && node) {
    const extraDisks = Math.max(0, diskOverride - (node.spinningDisks ?? 0));
    systemWatts += extraDisks * 8;
  }
  const gpuWatts = node?.gpuPowerWatts ?? 0;
  const totalWatts = systemWatts + gpuWatts;
  const kwhPerMonth = (totalWatts * 24 * 30) / 1000;
  const elecPerMonth = kwhPerMonth * kwhRate;
  return { systemWatts, gpuWatts, totalWatts, kwhPerMonth, elecPerMonth, totalPerMonth: elecPerMonth + ispCost };
}

function formatHarnessCounts(node: any): string {
  const counts: Record<string, number> = node.harnessCounts ?? {};
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total > 0) {
    return Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ');
  }
  return `${node.claudeProcesses ?? 0} claudes`;
}

function useNodeTunables(settings: Record<string, string> | undefined, host: string) {
  const [kwhRate, setKwhRate] = useState(DEFAULT_KWH_RATE);
  const [ispCost, setIspCost] = useState(0);
  const [diskOverride, setDiskOverride] = useState<number | undefined>();
  const [wattsOverride, setWattsOverride] = useState<number | undefined>();

  /* eslint-disable react-hooks/set-state-in-effect -- hydrate per-node tunables from SWR settings */
  useEffect(() => {
    if (!settings) return;
    const r = settings[`electricity_rate_${host}`];
    const i = settings[`isp_cost_${host}`];
    const d = settings[`disk_override_${host}`];
    const w = settings[`watts_override_${host}`];
    if (r) setKwhRate(parseFloat(r) || DEFAULT_KWH_RATE);
    if (i) setIspCost(parseFloat(i) || 0);
    if (d) setDiskOverride(parseInt(d) || 0);
    if (w) setWattsOverride(parseFloat(w) || 0);
  }, [settings, host]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return { kwhRate, setKwhRate, ispCost, setIspCost, diskOverride, setDiskOverride, wattsOverride, setWattsOverride };
}

function useChartSyncZoom(
  range: string,
  setRange: (r: string) => void,
  chartDataRef: React.MutableRefObject<any[]>,
) {
  // Click-and-drag zoom — select x1→x2 on any chart, all charts zoom together.
  // We keep ALL mouse-driven visuals out of React. Native event listeners
  // attached at the document level (in useEffect below) run synchronously with
  // the browser's input pipeline — no React batching, no chart-library internal
  // syncId churn before our cursor moves. Refs hold all live state.
  const [zoomDomain, setZoomDomain] = useState<[number, number] | null>(null);
  const zoomDomainRef = useRef<[number, number] | null>(null);
  zoomDomainRef.current = zoomDomain;
  const viewMinRef = useRef(0);
  const viewMaxRef = useRef(0);
  const dragStartTsRef = useRef<number | null>(null);
  const dragEndTsRef = useRef<number | null>(null);
  const dragStartPxRef = useRef<number | null>(null);
  const [, setHoverInfo] = useState<any | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleHover = useCallback((ts: number) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      const cd = chartDataRef.current;
      if (cd.length === 0) return;
      let lo = 0, hi = cd.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cd[mid].tsMs < ts) lo = mid + 1; else hi = mid;
      }
      const cand = cd[lo];
      const prev = lo > 0 ? cd[lo - 1] : cand;
      const nearest = Math.abs(cand.tsMs - ts) < Math.abs(prev.tsMs - ts) ? cand : prev;
      setHoverInfo(nearest);
    }, 80);
  }, [chartDataRef]);

  // Snap range dropdown to the smallest option that covers the zoom span.
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const zoomDrivenRangeRef = useRef(false);

  const applyZoom = useCallback((a: number, b: number) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (hi - lo < 1000) return;
    setZoomDomain([lo, hi]);
    // Range must cover from the zoom's LEFT edge all the way to dataMax,
    // not just the zoom span.
    const cd = chartDataRef.current;
    const dataMaxMs = cd && cd.length > 0 ? cd[cd.length - 1].tsMs : hi;
    const required = Math.max(dataMaxMs - lo, hi - lo);
    const next = closestRangeForZoom(required);
    if (next !== rangeRef.current) {
      zoomDrivenRangeRef.current = true;
      setRange(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset zoom when outer history range changes — UNLESS this range change
  // was triggered by a zoom snap (in which case we want the zoom to stick).
  useEffect(() => {
    if (zoomDrivenRangeRef.current) {
      zoomDrivenRangeRef.current = false;
      return;
    }
    setZoomDomain(null);
  }, [range]);

  // Native mouse listeners — bypass React's synthetic event system entirely.
  useEffect(() => {
    const PLOT_LEFT_INSET = 40;
    const PLOT_RIGHT_INSET = 10;
    const xToTs = (xInWrapper: number, wrapperW: number): number => {
      const plotW = wrapperW - PLOT_LEFT_INSET - PLOT_RIGHT_INSET;
      if (plotW <= 0) return viewMinRef.current;
      const ratio = Math.max(0, Math.min(1, (xInWrapper - PLOT_LEFT_INSET) / plotW));
      return viewMinRef.current + ratio * (viewMaxRef.current - viewMinRef.current);
    };

    const findWrapper = (target: EventTarget | null): HTMLElement | null => {
      const el = target as HTMLElement | null;
      return el?.closest?.('[data-chart-wrapper="node-detail"]') as HTMLElement | null ?? null;
    };

    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    const onMove = (e: MouseEvent) => {
      const wrapper = findWrapper(e.target);
      if (!wrapper) {
        if (dragStartPxRef.current == null && hideTimer == null) {
          hideTimer = setTimeout(() => {
            hideTimer = null;
            updateCursors(null);
            if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
            setHoverInfo(null);
          }, 80);
        }
        return;
      }
      if (hideTimer != null) { clearTimeout(hideTimer); hideTimer = null; }
      const rect = wrapper.getBoundingClientRect();
      const x = e.clientX - rect.left;
      updateCursors(x);
      const ts = xToTs(x, rect.width);
      scheduleHover(ts);
      if (dragStartPxRef.current != null) {
        updateDragRects(dragStartPxRef.current, x);
        dragEndTsRef.current = ts;
      }
    };

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const wrapper = findWrapper(e.target);
      if (!wrapper) return;
      const rect = wrapper.getBoundingClientRect();
      const x = e.clientX - rect.left;
      dragStartPxRef.current = x;
      dragStartTsRef.current = xToTs(x, rect.width);
      dragEndTsRef.current = dragStartTsRef.current;
      updateDragRects(x, x);
    };

    const onUp = () => {
      const s = dragStartTsRef.current;
      const e = dragEndTsRef.current;
      if (s != null && e != null && Math.abs(e - s) > 1000) {
        applyZoom(s, e);
      }
      dragStartPxRef.current = null;
      dragStartTsRef.current = null;
      dragEndTsRef.current = null;
      updateDragRects(null, null);
    };

    document.addEventListener('mousemove', onMove, { passive: true });
    document.addEventListener('mousedown', onDown);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('mouseup', onUp);
    };
  }, [scheduleHover, applyZoom]);

  return {
    zoomDomain, setZoomDomain, viewMinRef, viewMaxRef,
    hoverTimerRef, setHoverInfo, rangeRef, zoomDrivenRangeRef, applyZoom,
  };
}

function useHarnessStreams(isLocal: boolean, host: string) {
  // Harness preview state
  const [previewSession, setPreviewSession] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState('');
  const previewRef = useRef<HTMLPreElement>(null);
  // A harness session's live tail — the JSONL a bare (non-tmux) agent is
  // writing. Keyed on the file path, which the probe resolved per process.
  const [tailPath, setTailPathState] = useState<string | null>(null);
  const [tailContent, setTailContent] = useState('');
  // Whether a frame has arrived for the current tail. "Connecting" shows only
  // before the first frame; after that the last content stays put, even across
  // a reconnect, so the pane never flashes back to "Connecting".
  const [tailReady, setTailReady] = useState(false);
  const tailRef = useRef<HTMLPreElement>(null);

  const setTailPath = useCallback((next: string | null) => {
    setTailPathState(next);
    if (next) {
      setTailContent('');
      setTailReady(false);
    }
  }, []);

  // SSE connection for inline tmux preview (local or remote via SSH)
  useEffect(() => {
    if (!previewSession) return;
    let alive = true;
    let es: EventSource;
    const hostParam = !isLocal ? `&host=${encodeURIComponent(host)}` : '';
    const connect = () => {
      es = new EventSource(`/api/tmux/stream?session=${encodeURIComponent(previewSession)}${hostParam}`);
      es.onmessage = (e) => {
        try {
          setPreviewContent(JSON.parse(e.data));
          if (previewRef.current) {
            previewRef.current.scrollTop = previewRef.current.scrollHeight;
          }
        } catch { /* skip */ }
      };
      es.onerror = () => {
        es.close();
        if (alive) setTimeout(connect, 2000);
      };
    };
    connect();
    return () => { alive = false; es?.close(); };
  }, [previewSession, isLocal, host]);

  // SSE connection for a harness session's live tail (local or over SSH).
  // Separate from the tmux preview: a node can show a tmux pane and an
  // agent's JSONL at once, and they key on different things.
  useEffect(() => {
    if (!tailPath) return;
    let alive = true;
    let es: EventSource;
    const hostParam = !isLocal ? `&host=${encodeURIComponent(host)}` : '';
    const connect = () => {
      es = new EventSource(`/api/session/tail?path=${encodeURIComponent(tailPath)}${hostParam}`);
      es.onmessage = (e) => {
        try {
          const next = JSON.parse(e.data).content ?? '';
          const atBottom = !tailRef.current || tailRef.current.scrollHeight - tailRef.current.scrollTop - tailRef.current.clientHeight < 60;
          setTailReady(true);
          // The server never sends '' over a tail it already showed, so an
          // empty here is only the genuine "nothing yet" frame.
          setTailContent(next);
          if (atBottom) requestAnimationFrame(() => { if (tailRef.current) tailRef.current.scrollTop = tailRef.current.scrollHeight; });
        } catch { /* skip */ }
      };
      // A dropped connection keeps the last tail on screen and quietly
      // reconnects -- no clear, no "Connecting" flash.
      es.onerror = () => { es.close(); if (alive) setTimeout(connect, 2000); };
    };
    connect();
    return () => { alive = false; es?.close(); };
  }, [tailPath, isLocal, host]);

  return {
    previewSession, setPreviewSession, previewContent, previewRef,
    tailPath, setTailPath, tailContent, tailReady, tailRef,
  };
}

function useSshHostEditor(sshConfig: any, host: string, mutateSsh: () => Promise<any>) {
  const [sshEditing, setSshEditing] = useState(false);
  const [sshForm, setSshForm] = useState<{ name: string; hostname?: string; port?: string; user?: string; identityFile?: string; forwardAgent?: string }>({ name: host });
  const [sshSaving, setSshSaving] = useState(false);

  // Hydrate SSH form from config — never while editing, or every SWR
  // revalidation clobbers in-progress changes mid-keystroke.
  const sshOriginalName = useRef<string | undefined>(undefined);
  /* eslint-disable react-hooks/set-state-in-effect -- hydrate SSH form from SWR config when not editing */
  useEffect(() => {
    if (sshEditing) return;
    if (!sshConfig?.hosts) return;
    const found = sshConfig.hosts.find((h: any) => h.name === host || h.hostname === host);
    if (found) { setSshForm(found); sshOriginalName.current = found.name; }
  }, [sshConfig, host, sshEditing]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const saveSshHost = async () => {
    setSshSaving(true);
    try {
      const res = await fetch('/api/ssh-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // originalName lets the server treat a name change as a rename of the
        // existing block instead of appending a duplicate; hash makes the save
        // fail with 409 if the file changed since we loaded it.
        body: JSON.stringify({ ...sshForm, originalName: sshOriginalName.current, hash: sshConfig?.hash }),
      });
      if (res.status === 409) {
        await mutateSsh();
        alert('SSH config changed on disk since this page loaded — reloaded it. Please re-apply your edit.');
      } else if (!res.ok) {
        alert((await res.json().catch(() => ({}))).error ?? 'Failed to save host');
      } else {
        await mutateSsh();
        setSshEditing(false);
      }
    } catch { /* ignore */ }
    setSshSaving(false);
  };

  return { sshEditing, setSshEditing, sshForm, setSshForm, sshSaving, saveSshHost };
}

function useBootHarness(bootHost: string) {
  const [bootStatuses, setBootStatuses] = useState<Record<string, BootStatus>>({});
  const [bootFilter, setBootFilter] = useState('');

  const bootHarness = useCallback(async (harness: Harness) => {
    setBootStatuses(prev => ({ ...prev, [harness.id]: { state: 'verifying' } }));
    try {
      const res = await fetch('/api/harness/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: bootHost,
          install: harness.install,
          verify: harness.verify,
          id: harness.id,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setBootStatuses(prev => ({ ...prev, [harness.id]: { state: 'success', version: data.version, steps: data.steps } }));
      } else {
        setBootStatuses(prev => ({ ...prev, [harness.id]: { state: 'error', detail: data.error || 'Verification failed', steps: data.steps } }));
      }
    } catch (err) {
      setBootStatuses(prev => ({ ...prev, [harness.id]: { state: 'error', detail: String(err) } }));
    }
  }, [bootHost]);

  return { bootStatuses, bootFilter, setBootFilter, bootHarness };
}

function NodeHeader({ host, node }: { host: string; node: any }) {
  return (
    <>
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-sm text-[var(--color-muted)] mb-4">
        <Link href="/permacomputer" className="hover:text-[var(--color-foreground)]">&larr; Permacomputer</Link>
        <span>/</span>
        <span className="text-[var(--color-foreground)] font-bold">{host}</span>
      </div>

      {/* Header */}
      <div className="flex items-center gap-3 mb-6">
        <span className={`w-3 h-3 rounded-full ${node?.reachable ? 'bg-[var(--color-accent)] animate-pulse' : 'bg-[var(--color-error)]'}`} />
        <h1 className="text-2xl font-bold">{host}</h1>
        {node && (
          <span className="text-sm text-[var(--color-muted)]">
            up {node.uptime} &middot; {formatHarnessCounts(node)}
          </span>
        )}
      </div>
    </>
  );
}

function NodeCostHero({
  node,
  power,
  wattsOverride,
  ispCost,
  nodeEnergy,
}: {
  node: any;
  power: NodePowerSummary;
  wattsOverride: number | undefined;
  ispCost: number;
  nodeEnergy: NodeEnergySummary | undefined;
}) {
  if (!node) return null;
  const { systemWatts, gpuWatts, totalWatts, kwhPerMonth, elecPerMonth, totalPerMonth } = power;
  return (
    <div className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 mb-6">
      <div className="flex items-baseline gap-6 flex-wrap">
        <div>
          <span className="text-3xl font-bold text-[var(--color-accent)]">${totalPerMonth.toFixed(0)}</span>
          <span className="text-sm text-[var(--color-muted)]">/mo total</span>
        </div>
        <div className="text-sm text-[var(--color-muted)]">
          {systemWatts.toFixed(0)}W sys
          {gpuWatts > 0 && <> + {gpuWatts.toFixed(0)}W gpu</>}
          {' = '}{totalWatts.toFixed(0)}W
          {' '}
          <span className={`text-xs ${wattsOverride ? 'text-yellow-400' : 'text-[var(--color-accent)]'}`}>
            [{wattsOverride ? 'override' : node.powerSource ?? 'n/a'}
            {!wattsOverride && node.cpuTdpWatts && ` ${node.cpuTdpWatts}W`}]
          </span>
          {gpuWatts > 0 && <span className="text-xs text-green-400"> [gpu nvidia-smi]</span>}
        </div>
        <div className="text-sm text-[var(--color-muted)]">
          {kwhPerMonth.toFixed(1)} kWh/mo &middot; ${elecPerMonth.toFixed(0)} elec &middot; ${ispCost.toFixed(0)} isp
        </div>
        {/* Measured and attributed by our sampler (ticket 4004): what this
            node burns switched on, and what its draw above that went to.
            Absent until it has been sampled; no empty state of its own. */}
        {nodeEnergy && (
          <div
            className="text-sm text-[var(--color-muted)]"
            data-node-standing
            title="Idle is the 10th percentile of this node's whole draw over the seven days before each day. Standing cost is that draw held for a month. Above it, our sessions on this node are split by GPU-seconds; the rest is other work."
          >
            idle ~{Math.round(nodeEnergy.idleWatts ?? 0)}W &middot; ${(nodeEnergy.standingMonthlyUSD ?? 0).toFixed(0)}/mo standing
            &middot; this range ${nodeEnergy.attributedUSD.toFixed(2)} our sessions, ${nodeEnergy.unattributedUSD.toFixed(2)} other work
          </div>
        )}
      </div>
    </div>
  );
}

function NodeTabBar({ activeTab, setActiveTab }: { activeTab: Tab; setActiveTab: (tab: Tab) => void }) {
  return (
    <div role="tablist" aria-label="Node sections" className="flex gap-1 mb-6 border-b border-[var(--color-border)]">
      {TABS.map(tab => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={activeTab === tab}
          tabIndex={activeTab === tab ? 0 : -1}
          onClick={() => setActiveTab(tab)}
          onKeyDown={(e) => handleTabKeyDown(e, TABS, activeTab, setActiveTab)}
          className={`px-4 py-2 text-sm font-medium transition-colors cursor-pointer -mb-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${
            activeTab === tab
              ? 'border-b-2 border-[var(--color-accent)] text-[var(--color-accent)]'
              : 'text-[var(--color-muted)] hover:text-[var(--color-foreground)]'
          }`}
        >
          {tab}
        </button>
      ))}
    </div>
  );
}

export default function NodeDetailPage() {
  const { node: nodeParam } = useParams<{ node: string }>();
  const host = decodeURIComponent(nodeParam);
  const [activeTab, setActiveTab] = useHashTab<Tab>(TABS, 'Overview');

  const [range, setRange] = useTimeRange('node_chart_range', '24h');
  const chartHours = (() => {
    const mins = getTimeRangeMinutes(range);
    return mins === 0 ? 720 : Math.max(1, Math.ceil(mins / 60));
  })();

  // Live-chart cadence — when a chart is on screen we want smooth lines.
  const LIVE_MS = 6000;
  const { data: mesh } = useSWR('/api/mesh', fetcher, {
    refreshInterval: LIVE_MS,
    focusThrottleInterval: LIVE_MS,
  });
  const { data: sshConfig, mutate: mutateSsh } = useSWR('/api/ssh-config', fetcher, { revalidateOnFocus: false });
  // What the mesh calls this machine — the URL carries the SSH HostName,
  // which can differ from the alias the mesh probed under.
  const meshHost = useMemo(
    () => resolveMeshHostname(host, mesh?.nodes, sshConfig?.hosts),
    [host, mesh, sshConfig],
  );
  const { data: meshHistory } = useSWR(
    // One node's page needs one node's history. Unfiltered, this pulled the
    // whole fleet's timeline every LIVE_MS and threw all but one host away.
    `/api/mesh/history?hours=${chartHours}&hostname=${encodeURIComponent(meshHost)}`,
    fetcher,
    {
      refreshInterval: LIVE_MS,
      focusThrottleInterval: LIVE_MS,
      keepPreviousData: true,
    },
  );

  const { data: probe, isLoading: probeLoading } = useSWR(
    `/api/mesh/node?host=${encodeURIComponent(host)}`,
    fetcher,
    { refreshInterval: LIVE_MS, focusThrottleInterval: LIVE_MS },
  );
  const { data: settings } = useSWR('/api/settings', fetcher, { revalidateOnFocus: false });

  const tunables = useNodeTunables(settings, host);
  const isLocal = mesh?.localHostname === host || host === 'localhost';
  const bootHost = isLocal ? 'localhost' : host;

  const { data: tmuxData } = useSWR(
    activeTab === 'Harnesses'
      ? `/api/tmux/stream${!isLocal ? `?host=${encodeURIComponent(host)}` : ''}`
      : null,
    fetcher,
    { refreshInterval: 5000 },
  );

  const chartDataRef = useRef<any[]>([]);
  const zoom = useChartSyncZoom(range, setRange, chartDataRef);
  const streams = useHarnessStreams(isLocal, host);
  const ssh = useSshHostEditor(sshConfig, host, mutateSsh);
  const boot = useBootHarness(bootHost);

  const saveSetting = (key: string, value: string) => { postSetting(key, value); };

  // Find this node in mesh data
  const node = mesh?.nodes?.find((n: any) => n.hostname === meshHost);
  const power = computeNodePower(node, tunables.kwhRate, tunables.ispCost, tunables.diskOverride, tunables.wattsOverride);

  const sys = probe?.system;
  const mem = probe?.memory;
  const loadPerCore = sys?.cpuCores > 0 && probe?.loadAvg ? probe.loadAvg[0] / sys.cpuCores : 0;
  const memPct = mem ? ((mem.totalGB - mem.availableGB) / mem.totalGB) * 100 : 0;

  const memTotalGB = useMemo(() => probe?.memory?.totalGB ?? 0, [probe?.memory?.totalGB]);
  const memCapGB = useMemo(() => hardwareMemCapGB(memTotalGB), [memTotalGB]);
  const timeline = meshHistory?.timeline;
  const nodeEnergy = (meshHistory?.energy?.hosts ?? [])[0] as NodeEnergySummary | undefined;
  const deferredTimeline = useDeferredValue(timeline);

  // Live (non-deferred) data bounds for pan/zoom decisions.
  const liveDataMinMaxRef = useRef<{ min: number; max: number }>({ min: 0, max: 0 });
  useEffect(() => {
    if (!Array.isArray(timeline) || timeline.length === 0) return;
    const bounds = seriesBounds(toNodeSeries(timeline, host, { memTotalGB: 0, memCapGB: 0, kwhRate: 0 }));
    if (bounds) liveDataMinMaxRef.current = bounds;
  }, [timeline, host]);

  const chartData = useMemo(
    () => toNodeSeries(deferredTimeline, meshHost, { memTotalGB, memCapGB, kwhRate: tunables.kwhRate }),
    [deferredTimeline, meshHost, memTotalGB, memCapGB, tunables.kwhRate],
  );

  // One bag rather than twenty-four props on each tab: these are the
  // page's state, and every tab reads some of it.
  const tabProps = {
    ...tunables, ...zoom, ...streams, ...ssh, ...boot,
    bootHost, chartData, chartDataRef, closestRangeForZoom, host, isLocal,
    liveDataMinMaxRef, loadPerCore, mem, memPct, node, probe, probeLoading,
    range, saveSetting, setRange, sys, tmuxData,
  };
  const ActiveTab = NODE_TAB_COMPONENTS[activeTab];

  return (
    <div className="p-6 w-full">
      <NodeHeader host={host} node={node} />
      <NodeCostHero
        node={node}
        power={power}
        wattsOverride={tunables.wattsOverride}
        ispCost={tunables.ispCost}
        nodeEnergy={nodeEnergy}
      />
      <NodeTabBar activeTab={activeTab} setActiveTab={setActiveTab} />
      <ActiveTab {...tabProps} />
    </div>
  );
}

// Static style refs for the chart overlay — module-level so React sees the same
// reference on every render and (with React.memo on ChartOverlay) skips
// reconciling these divs entirely. That keeps the DOM mutations from the
// native mouse listener intact even when meshHistory polls new data.
