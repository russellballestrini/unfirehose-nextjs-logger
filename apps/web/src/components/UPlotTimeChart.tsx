'use client';

/**
 * Canvas-based time series chart, no React reconciliation in the hot path.
 * uPlot mounts once via useEffect, gets new data via setData, and renders
 * straight to canvas. cursor.sync keeps every chart's crosshair locked
 * together. Drag-to-zoom is built in.
 *
 * Per chart render: ~1ms for ~300 points. 8 charts = ~8ms total, well
 * within a 16ms frame budget — mouse never sees a hitch.
 */

import uPlot from '@/lib/uplot';
import 'uplot/dist/uPlot.min.css';
import { useEffect, useRef } from 'react';
import { touchHold } from '@/lib/uplot-touch';

export interface UPlotSeries {
  key: string;          // field in `data` rows
  label: string;
  stroke: string;       // line color (any CSS color — NOT a CSS var: canvas
                        //   can't resolve var(--…), use a literal hex/rgba)
  fill?: string;        // area fill color (rgba recommended)
  width?: number;
  step?: boolean;       // step-after (for the claudes chart)
  dash?: number[];      // dashed line
  watermark?: boolean;  // visual reference only — no active dot, doesn't
                        //   trigger cursor focus dimming on neighbors
}

interface UPlotTimeChartProps {
  /**
   * Rows keyed by series name. Values may be strings — a row carries its own
   * timestamp alongside its numbers — and only the keys named in `series`
   * are read, so a stricter type here would reject every real row.
   */
  data: Array<Record<string, number | string>>;
  series: UPlotSeries[];
  height: number;
  syncKey: string;
  domain: [number, number] | null;   // tsMs window, null = full range
  onZoom?: (rangeMs: [number, number]) => void;
  onCursor?: (idx: number | null, xMs: number | null) => void;
  yUnit?: string;
  yMin?: number;
  yMax?: number;
  // Fraction of the visible time span to leave as empty future space on
  // the right edge. Defaults to 5% — visual breathing room AND a slot for
  // forecasting overlays. Ignored when a zoom domain is explicitly set.
  futurePadFraction?: number;
  /** Accessible chart title for screen readers. */
  ariaLabel?: string;
}

function summarizeTimeChart(
  data: UPlotTimeChartProps['data'],
  series: UPlotSeries[],
  yUnit?: string,
  ariaLabel?: string,
): string {
  const dataSeries = series.filter((s) => !s.watermark);
  const title = ariaLabel ?? (dataSeries.length > 0 ? `Time series chart: ${dataSeries.map((s) => s.label).join(', ')}` : 'Time series chart');
  if (data.length === 0) return `${title}. No samples.`;
  const unit = yUnit ?? '';
  const stats = dataSeries.slice(0, 4).map((s) => {
    const vals = data.map((r) => r[s.key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (vals.length === 0) return `${s.label}: no readings`;
    const latest = vals[vals.length - 1];
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(0) : Math.abs(n) >= 10 ? n.toFixed(1) : n.toFixed(2));
    return `${s.label} latest ${fmt(latest)}${unit} (range ${fmt(min)}–${fmt(max)}${unit})`;
  });
  return `${title}. ${data.length} samples${stats.length ? `; ${stats.join(', ')}` : ''}.`;
}

/**
 * Rows keyed by series name, as uPlot's column-major aligned data.
 *
 * Exported because it is the one part of this component that decides
 * anything: uPlot wants seconds where every row carries milliseconds, and
 * a gap in a series has to be a null rather than a zero — a zero is drawn
 * as a reading of nothing, which on a watts chart is a machine that was
 * off rather than a sample we never took.
 */
export function buildData(rows: UPlotTimeChartProps['data'], series: UPlotSeries[]): uPlot.AlignedData {
  if (rows.length === 0) {
    return [[], ...series.map(() => [])] as unknown as uPlot.AlignedData;
  }
  const xs = new Array<number>(rows.length);
  // tsMs is the one key this component requires to be a number; the rest are
  // read through the series list and skipped when they are not.
  for (let i = 0; i < rows.length; i++) xs[i] = Number(rows[i].tsMs) / 1000; // uPlot wants seconds
  const cols: (number | null)[][] = series.map(() => new Array(rows.length));
  for (let i = 0; i < rows.length; i++) {
    for (let s = 0; s < series.length; s++) {
      const v = rows[i][series[s].key];
      cols[s][i] = typeof v === 'number' ? v : null;
    }
  }
  return [xs, ...cols] as unknown as uPlot.AlignedData;
}

export function UPlotTimeChart({
  data, series, height, syncKey, domain, onZoom, onCursor, yUnit, yMin, yMax,
  futurePadFraction = 0.05, ariaLabel,
}: UPlotTimeChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const uRef = useRef<uPlot | null>(null);
  // Inline horizontal value lines + labels, mutated via DOM in setCursor.
  const valueLayerRef = useRef<HTMLDivElement | null>(null);
  const valueItemsRef = useRef<HTMLDivElement[]>([]);
  // Vertical reference lines: "now" at the edge of real data, and the
  // sliding forecast-window edge at scaleMax.
  const nowLineRef = useRef<HTMLDivElement | null>(null);
  const forecastEdgeRef = useRef<HTMLDivElement | null>(null);
  // Latest refs so the option hooks (created once at mount) see current values.
  const dataRef = useRef(data);
  dataRef.current = data;
  const seriesRef = useRef(series);
  seriesRef.current = series;
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const onCursorRef = useRef(onCursor);
  onCursorRef.current = onCursor;
  // Mirror the domain so the data effect can decide whether to reset uPlot's
  // scale on a polling update (no zoom → fit new data; zoom active → keep it).
  const domainRef = useRef(domain);
  domainRef.current = domain;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Only count data (non-watermark) series toward focus — single-data
    // charts shouldn't dim anything on hover even if a watermark is present.
    const dataSeriesCount = series.filter(s => !s.watermark).length;
    const hold = touchHold();
    const opts: uPlot.Options = {
      width: el.clientWidth || 600,
      height,
      // [top, right, bottom, left] — generous right + bottom so the last
      // x-axis date label and the first/last y-axis tick don't get clipped.
      padding: [10, 20, 4, 6],
      scales: {
        x: { time: true },
        // y scale modes:
        //   neither bound       — full auto, uPlot picks min/max from data
        //   both bounds         — fixed [yMin, yMax]
        //   one bound (e.g. yMin=0) — pin that bound, auto-fit the other with
        //     5% headroom on the unfixed side. Required so e.g. the Memory
        //     chart can pin yMin to 0 but let yMax grow if usage exceeds the
        //     cap (swap pop-off) instead of clipping above the cap line.
        y: (() => {
          if (yMin == null && yMax == null) return { auto: true };
          if (yMin != null && yMax != null) return { auto: false, range: [yMin, yMax] as [number, number] };
          return {
            auto: true,
            range: ((_u: uPlot, dMin: number, dMax: number): [number, number] => [
              yMin ?? Math.min(dMin, 0),
              yMax ?? Math.max(dMax * 1.05, dMax + 1),
            ]) as unknown as uPlot.Scale.Range,
          };
        })(),
      },
      legend: { show: false },
      cursor: {
        bind: hold.bind,
        sync: { key: syncKey, scales: ['x', null] },
        drag: { x: true, y: false, setScale: false },
        points: {
          // uPlot expects `show` to be an HTMLElement factory (or null/false
          // to suppress). My earlier attempt returned a boolean which broke
          // the dot entirely. The correct pattern: build and return the dot
          // div ourselves, returning null for series we want to suppress.
          // Watermark series (cap / total reference lines) get null so the
          // phantom dot can't land on them.
          show: ((_u: uPlot, sidx: number) => {
            if (series[sidx - 1]?.watermark) return null;
            const pt = document.createElement('div');
            pt.classList.add('u-cursor-pt');
            pt.style.background = '#ffffff';
            pt.style.width = '7px';
            pt.style.height = '7px';
            pt.style.marginLeft = '-3.5px';
            pt.style.marginTop = '-3.5px';
            return pt;
          }) as unknown as boolean,
          size: 7,
          width: 1,
          stroke: () => '#ffffff',
          fill: () => '#ffffff',
        },
        x: true,
        y: false,
        // Series focus only matters when there's more than one *data* line.
        // Watermark series are visual reference (ceilings / max), not data.
        ...(dataSeriesCount > 1 ? { focus: { prox: 30 } } : {}),
      },
      axes: [
        {
          stroke: '#a1a1aa',
          grid: { stroke: 'rgba(63, 63, 70, 0.4)', width: 1 },
          ticks: { stroke: 'rgba(63, 63, 70, 0.6)', size: 4 },
          font: '11px ui-sans-serif, system-ui, sans-serif',
          // X-axis allotment — taller so the date string + tick has room
          // and the first/last labels aren't clipped against the edge.
          size: 36,
          // Denser ticks than uPlot's default ~50px. At ~680px chart width
          // this means ~17 tick slots which lands at 5m / 15m / 30m / 1h /
          // 2h / 12h for the 1h / 3h / 6h / 12h / 24h / 7d windows.
          space: 40,
        },
        {
          stroke: '#a1a1aa',
          grid: { stroke: 'rgba(63, 63, 70, 0.4)', width: 1 },
          ticks: { stroke: 'rgba(63, 63, 70, 0.6)', size: 4 },
          font: '11px ui-sans-serif, system-ui, sans-serif',
          // Measure the widest rendered label rather than reserving a fixed
          // gutter. 48px fits "100%" and "24GB", but clips the moment a unit
          // rides along with a wide value — " RPM" against a four-digit fan
          // reading needs closer to 70. uPlot re-invokes this as the scale
          // settles, so the gutter tracks whatever the axis actually draws.
          size: (u, values, axisIdx) => {
            const FALLBACK = 48;
            if (!values?.length) return FALLBACK;
            const ctx = u.ctx;
            ctx.save();
            // uPlot rewrites axis.font during init into
            // [scaledFontString, sizePx, cssSizePx] — assigning the array
            // straight to ctx.font stringifies it into an invalid value and
            // silently measures against the canvas default.
            const raw = (u.axes[axisIdx] as { font?: string | unknown[] })?.font;
            const font = Array.isArray(raw) ? String(raw[0]) : raw;
            if (font) ctx.font = font;
            let widest = 0;
            for (const v of values) {
              widest = Math.max(widest, ctx.measureText(String(v)).width);
            }
            ctx.restore();
            // That font is already pxRatio-scaled, so measureText hands back
            // device pixels while `size` is specified in CSS pixels.
            const cssPx = widest / (uPlot.pxRatio || 1);
            // + tick length and the breathing room before the plot edge.
            return Math.max(FALLBACK, Math.ceil(cssPx) + 12);
          },
          values: yUnit ? (_u, vals) => vals.map(v => `${v}${yUnit}`) : undefined,
        },
      ],
      series: [
        { label: 'time' },
        ...series.map<uPlot.Series>(s => ({
          label: s.label,
          stroke: s.stroke,
          fill: s.fill,
          width: s.width ?? 1.5,
          dash: s.dash,
          paths: s.step ? uPlot.paths.stepped?.({ align: 1 }) : undefined,
          // Suppress dots drawn at every data sample (we only want the
          // cursor active dot, which is configured at the cursor level).
          points: { show: false },
        })),
      ],
      hooks: {
        setSelect: [(u) => {
          if (u.select.width > 3) {
            const minSec = u.posToVal(u.select.left, 'x');
            const maxSec = u.posToVal(u.select.left + u.select.width, 'x');
            onZoomRef.current?.([minSec * 1000, maxSec * 1000]);
            // Clear the visual selection — actual zoom is applied by parent
            // via the `domain` prop on the next render.
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
          }
        }],
        setCursor: [(u) => {
          const idx = u.cursor.idx;
          const layer = valueLayerRef.current;
          const items = valueItemsRef.current;
          if (idx == null) {
            onCursorRef.current?.(null, null);
            if (layer) layer.style.opacity = '0';
            return;
          }
          const xSec = u.data[0]?.[idx];
          onCursorRef.current?.(idx, typeof xSec === 'number' ? xSec * 1000 : null);
          // Build the full date+time string once and stamp it into each
          // value label below. The top-of-chart cursor pill was removed
          // because it duplicated this timestamp redundantly.
          let fullStamp = '';
          if (typeof xSec === 'number') {
            const d = new Date(xSec * 1000);
            const yr = d.getFullYear();
            const mo = String(d.getMonth() + 1).padStart(2, '0');
            const dy = String(d.getDate()).padStart(2, '0');
            const hr = String(d.getHours()).padStart(2, '0');
            const mi = String(d.getMinutes()).padStart(2, '0');
            const se = String(d.getSeconds()).padStart(2, '0');
            fullStamp = `${yr}-${mo}-${dy} ${hr}:${mi}:${se}`;
          }
          // Inline horizontal value lines per data series. Position +
          // label updated via direct DOM — instant, no React re-render.
          if (!layer) return;
          layer.style.opacity = '1';
          const plotH = u.over.clientHeight || 0;
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item) continue;
            const sIdx = i + 1;
            const val = u.data[sIdx]?.[idx];
            if (val == null || typeof val !== 'number') {
              item.style.opacity = '0';
              continue;
            }
            const yPx = u.valToPos(val, 'y');
            item.style.opacity = '1';
            item.style.transform = `translate3d(0,${yPx}px,0)`;
            const label = item.firstChild?.nextSibling as HTMLElement | null;
            if (label) {
              const fmtVal = Math.abs(val) >= 100 ? val.toFixed(0)
                : Math.abs(val) >= 10 ? val.toFixed(1)
                : val.toFixed(2);
              // "10GB | 2026-06-12 19:55:00" — value AND full timestamp
              // down to seconds, the exact sample being labeled.
              label.textContent = fullStamp
                ? `${fmtVal}${yUnit ?? ''}  |  ${fullStamp}`
                : `${fmtVal}${yUnit ?? ''}`;
              // Edge-flip: at top edge → label below the line.
              // At bottom edge → label above the line. Otherwise above.
              if (yPx < 18) {
                label.style.top = '6px';
                label.style.bottom = 'auto';
              } else if (yPx > plotH - 18) {
                label.style.top = 'auto';
                label.style.bottom = '6px';
              } else {
                label.style.top = 'auto';
                label.style.bottom = '6px';
              }
            }
          }
        }],
      },
    };

    const u = new uPlot(opts, buildData(data, series), el);
    const releaseHold = hold.attach(u);
    uRef.current = u;

    // Inline-style uPlot's drag-zoom selection rectangle to translucent
    // purple. Inline beats any CSS specificity, so this is the bulletproof
    // way to win the cascade regardless of how Next.js orders the
    // uPlot.min.css and globals.css bundles.
    const selectEl = el.querySelector<HTMLElement>('.u-select');
    if (selectEl) {
      selectEl.style.background = 'rgba(167, 139, 250, 0.22)';
      selectEl.style.border = '1px solid rgba(167, 139, 250, 0.55)';
    }

    // ────────────────────────────────────────────────────────────
    // Inline horizontal value lines per data series. Each non-
    // watermark series gets a dotted white line at its current
    // value + a color-matched label. Lives inside u.over (sized to
    // the plot area, so u.valToPos coords align). All updates are
    // direct DOM mutations in the setCursor hook — never React.
    // ────────────────────────────────────────────────────────────
    const valueLayer = document.createElement('div');
    valueLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;opacity:0;';
    const valueItems: HTMLDivElement[] = [];
    for (let i = 0; i < series.length; i++) {
      const s = series[i];
      if (s.watermark) { valueItems.push(null as unknown as HTMLDivElement); continue; }
      const item = document.createElement('div');
      // 1-based uPlot series index (series[0] is x-axis)
      item.dataset.sidx = String(i + 1);
      item.style.cssText = 'position:absolute;left:0;right:0;height:0;opacity:0;will-change:transform,opacity;';
      const line = document.createElement('div');
      line.style.cssText = 'position:absolute;left:0;right:0;top:-1px;height:0;border-top:1px dotted rgba(255,255,255,0.9);';
      item.appendChild(line);
      const label = document.createElement('span');
      label.dataset.role = 'lbl';
      label.style.cssText = `position:absolute;left:6px;padding:1px 5px;background:rgba(0,0,0,0.7);color:${s.stroke};font-size:11px;font-family:ui-monospace,monospace;border-radius:2px;white-space:nowrap;line-height:1.2;`;
      label.textContent = '—';
      item.appendChild(label);
      valueLayer.appendChild(item);
      valueItems.push(item);
    }
    u.over.appendChild(valueLayer);
    valueLayerRef.current = valueLayer;
    valueItemsRef.current = valueItems;

    // ─── "now" line at edge of real data + forecast-window edge ───
    const nowLine = document.createElement('div');
    nowLine.style.cssText = 'position:absolute;top:0;bottom:0;left:0;width:0;border-left:1px dashed rgba(252,211,77,0.55);transform:translate3d(-1px,0,0);will-change:transform;pointer-events:none;';
    const nowLabel = document.createElement('span');
    nowLabel.textContent = 'now';
    nowLabel.style.cssText = 'position:absolute;top:4px;left:4px;font-size:10px;font-family:ui-monospace,monospace;color:rgba(252,211,77,0.9);background:rgba(0,0,0,0.6);padding:1px 4px;border-radius:2px;white-space:nowrap;';
    nowLine.appendChild(nowLabel);
    u.over.appendChild(nowLine);
    nowLineRef.current = nowLine;

    const forecastEdge = document.createElement('div');
    forecastEdge.style.cssText = 'position:absolute;top:0;bottom:0;left:0;width:0;border-left:1px dotted rgba(167,139,250,0.4);transform:translate3d(-1px,0,0);will-change:transform;pointer-events:none;';
    u.over.appendChild(forecastEdge);
    forecastEdgeRef.current = forecastEdge;

    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width;
      if (w && uRef.current) {
        uRef.current.setSize({ width: Math.floor(w), height });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      releaseHold();
      u.destroy();
      uRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [height, syncKey, yUnit, yMin, yMax, series.length]);

  // Update data when rows change — uPlot.setData is canvas-only, no React.
  // Pass `false` so uPlot never auto-fits the scale; the effect below owns
  // scale (and adds the future-pad on the right when no zoom is active).
  useEffect(() => {
    if (uRef.current) {
      uRef.current.setData(buildData(data, series), false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // Apply zoom domain (or auto-fit) and always add a future-pad on the
  // right edge, snapped up to a nice time tick. Applies regardless of zoom
  // state — when panned, the new visible window still gets forecast space
  // and a labeled tick. The "now" line tracks the latest data point and
  // hides itself when scrolled out of view.
  useEffect(() => {
    const u = uRef.current;
    if (!u) return;
    const xs = u.data[0];
    if (!xs || xs.length === 0) return;
    const dataMin = xs[0] as number;
    const dataMax = xs[xs.length - 1] as number;

    let viewMin: number, viewMax: number;
    if (domain) {
      viewMin = domain[0] / 1000;
      viewMax = domain[1] / 1000;
    } else {
      viewMin = dataMin;
      viewMax = dataMax;
    }
    const rawPad = (viewMax - viewMin) * (futurePadFraction ?? 0);
    const targetMax = viewMax + rawPad;
    // Nice time increments (seconds). Snap up to the next boundary so a
    // tick label always lands in the forecast zone. Added 3d/4d/5d/6d so
    // long-window views (28d, lifetime) don't snap to 7d and pad the
    // scale way past actual data.
    const NICE_TIME_S = [60, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 172800, 259200, 345600, 432000, 518400, 604800];
    const viewSpan = targetMax - viewMin;
    // Divisor 15 keeps the snap closer to rawPad — at /10 a 28d view
    // chose snapIncr=7d, padding the scale into the chart's "we ran out
    // of data" zone visibly. /15 picks 2d for the same view.
    const idealIncr = viewSpan / 15;
    let snapIncr = NICE_TIME_S[NICE_TIME_S.length - 1];
    for (const i of NICE_TIME_S) { if (i >= idealIncr) { snapIncr = i; break; } }
    const snappedMax = Math.ceil(targetMax / snapIncr) * snapIncr;
    u.setScale('x', { min: viewMin, max: snappedMax });

    // "now" line at dataMax. Hide when scrolled left of the visible window.
    const nowLine = nowLineRef.current;
    if (nowLine) {
      if (dataMax >= viewMin && dataMax <= snappedMax) {
        const xPx = u.valToPos(dataMax, 'x');
        nowLine.style.transform = `translate3d(${xPx}px,0,0)`;
        nowLine.style.opacity = '1';
      } else {
        nowLine.style.opacity = '0';
      }
    }
    // Forecast-window edge always at snappedMax.
    const forecastEdge = forecastEdgeRef.current;
    if (forecastEdge) {
      const xPx = u.valToPos(snappedMax, 'x');
      forecastEdge.style.transform = `translate3d(${xPx}px,0,0)`;
      forecastEdge.style.opacity = '1';
    }
  }, [domain, data, futurePadFraction]);

  const summary = summarizeTimeChart(data, series, yUnit, ariaLabel);

  return (
    <>
      <div
        ref={containerRef}
        role="img"
        aria-label={summary}
        style={{ width: '100%', height }}
      />
      <p className="sr-only">{summary}</p>
    </>
  );
}
