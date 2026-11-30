/**
 * Shares of a whole, as a sorted list of bars.
 *
 * The replacement we are weighing for the model-share donuts. uPlot does not
 * draw pies, and recharts costs 326KB to draw one; this costs nothing and
 * answers the question a pie is asked — which ones matter and by how much —
 * with the biggest first and the number beside it, which a pie with eight
 * slices cannot do without a legend. Pure markup, so it renders on the
 * server and needs no canvas.
 */

import type { ReactNode } from 'react';
import { EmptyState } from '@unturf/unfirehose-ui/EmptyState';

const DEFAULT_EMPTY = 'Shares will appear here once something lands to divide.';

export interface Share {
  name: string;
  /** Shown on hover, when the name is an abbreviation. */
  fullName?: string;
  value: number;
  color: string;
}

export function ShareBars({
  data, format, topN = 8, className = '', empty, label = 'Share breakdown',
}: {
  data: Share[];
  /** How to print a value: tokens, dollars, counts. */
  format: (v: number) => string;
  /** Rows past this fold into one "other" row, so a long tail does not push the head off screen. */
  topN?: number;
  className?: string;
  /** What to say when there is nothing to divide; the caller knows which
   *  empty it is — a first run, or a quiet range. */
  empty?: ReactNode;
  /** Accessible chart title for screen readers. */
  label?: string;
}) {
  const sorted = [...data].filter((d) => d.value > 0).sort((a, b) => b.value - a.value);
  const total = sorted.reduce((s, d) => s + d.value, 0);
  if (total === 0) return <div className={className}>{empty ?? <EmptyState compact what={DEFAULT_EMPTY} />}</div>;

  const head = sorted.slice(0, topN);
  const tail = sorted.slice(topN);
  const rows = tail.length
    ? [...head, { name: `other (${tail.length})`, fullName: `${tail.length} smaller`, value: tail.reduce((s, d) => s + d.value, 0), color: 'var(--color-muted)' }]
    : head;
  const max = rows[0].value;
  const summary = `${label} — total ${format(total)}. ${rows.slice(0, 5).map((r) => {
    const pct = (r.value / total) * 100;
    return `${r.fullName ?? r.name}: ${format(r.value)} (${pct < 1 ? '<1' : Math.round(pct)}%)`;
  }).join(', ')}.`;

  return (
    <div className={className}>
      <p className="sr-only">{summary}</p>
      <div className="space-y-1.5" role="list" aria-label={label}>
        {rows.map((r) => {
          const pct = (r.value / total) * 100;
          const pctLabel = pct < 1 ? '<1' : String(Math.round(pct));
          return (
            <div key={r.name} role="listitem" className="grid grid-cols-[minmax(0,9rem)_1fr_3.5rem_auto] items-center gap-2 text-sm" title={r.fullName ?? r.name}>
              <span className="truncate flex items-center gap-1.5">
                <span aria-hidden="true" className="inline-block w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: r.color }} />
                {r.name}
              </span>
              <span
                role="img"
                aria-label={`${r.fullName ?? r.name}: ${pctLabel}% (${format(r.value)})`}
                className="h-2 rounded bg-[var(--color-surface-hover)] overflow-hidden"
              >
                {/* Bar length is relative to the largest row, so the head is always full width and the rest read against it. */}
                <span className="block h-full rounded" style={{ width: `${(r.value / max) * 100}%`, background: r.color }} />
              </span>
              <span className="text-right text-[var(--color-muted)] tabular-nums">{pctLabel}%</span>
              <span className="text-right tabular-nums">{format(r.value)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
