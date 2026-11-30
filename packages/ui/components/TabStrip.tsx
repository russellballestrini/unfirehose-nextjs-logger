'use client';

import type { KeyboardEvent, ReactNode } from 'react';

export interface TabOption<T extends string = string> {
  value: T;
  label: ReactNode;
  badge?: ReactNode;
  panelId?: string;
}

/**
 * Roving-focus keyboard handler for WAI-ARIA tablists.
 *
 * Moves selection and focus across tabs with ArrowLeft, ArrowRight, Home,
 * and End so any tab strip (custom or TabStrip) gets full keyboard reach
 * without duplicating key handling.
 */
export function handleTabKeyDown<T extends string>(
  e: KeyboardEvent<HTMLElement>,
  values: readonly T[],
  current: T,
  onSelect: (next: T) => void,
): void {
  if (values.length === 0) return;
  const idx = Math.max(0, values.indexOf(current));
  let nextIdx: number | null = null;
  if (e.key === 'ArrowRight') nextIdx = (idx + 1) % values.length;
  else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + values.length) % values.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = values.length - 1;
  if (nextIdx === null) return;

  e.preventDefault();
  onSelect(values[nextIdx]);

  const list = e.currentTarget.closest('[role="tablist"]');
  const tabs = list?.querySelectorAll<HTMLElement>('[role="tab"]');
  tabs?.[nextIdx]?.focus();
}

export interface TabStripProps<T extends string = string> {
  tabs: readonly TabOption<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}

export function TabStrip<T extends string = string>({
  tabs,
  value,
  onChange,
  ariaLabel = 'Tabs',
  className = '',
}: TabStripProps<T>) {
  const safeTabs = Array.isArray(tabs) ? tabs : [];
  const values = safeTabs.map((t) => t.value);
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-1 border-b border-[var(--color-border)] overflow-x-auto ${className}`}
    >
      {safeTabs.map((t) => {
        const selected = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={t.panelId}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.value)}
            onKeyDown={(e) => handleTabKeyDown(e, values, value, onChange)}
            className={`px-4 py-2 min-h-10 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] ${
              selected
                ? 'border-[var(--color-accent)] text-[var(--color-foreground)]'
                : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-foreground)] hover:border-[var(--color-border)]'
            }`}
          >
            {t.label}
            {t.badge != null && (
              <span className="ml-1.5 text-xs px-1.5 py-0.5 rounded-full bg-[var(--color-surface-hover)]">
                {t.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
