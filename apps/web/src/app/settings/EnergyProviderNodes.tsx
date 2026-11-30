'use client';

import { useId, useMemo, useRef, useState } from 'react';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import { writeSetting } from '@/lib/settings-write';
import { isValidHost } from '@/lib/security';

export const ENERGY_PROVIDER_NODES_KEY = 'energy_provider_nodes';

const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface ProviderNodeEntry {
  provider: string;
  node: string;
}

interface ProviderNodeRow extends ProviderNodeEntry {
  id: number;
}

export type ValidationResult =
  | { ok: true; map: Record<string, string> }
  | { ok: false; error: string };

/** Parse the JSON string stored under `energy_provider_nodes`. Never throws. */
export function parseProviderNodes(raw: string | undefined): ProviderNodeEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const entries: ProviderNodeEntry[] = [];
    for (const [provider, node] of Object.entries(parsed)) {
      if (typeof node === 'string' && provider.trim() && node.trim()) {
        entries.push({ provider: provider.trim(), node: node.trim() });
      }
    }
    return entries.sort((a, b) => a.provider.localeCompare(b.provider));
  } catch {
    return [];
  }
}

/** Validate editable rows before persisting to `/api/settings`. */
export function validateProviderNodeRows(rows: ProviderNodeEntry[]): ValidationResult {
  const map: Record<string, string> = {};
  const seenLower = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const rowNum = i + 1;
    const provider = rows[i].provider.trim();
    const node = rows[i].node.trim();

    if (!provider) {
      return { ok: false, error: `Row ${rowNum}: provider name is required.` };
    }
    if (!PROVIDER_RE.test(provider)) {
      return {
        ok: false,
        error: `Row ${rowNum}: provider "${provider}" must start with a letter or digit and use only letters, digits, . _ : / -.`,
      };
    }
    if (!node) {
      return { ok: false, error: `Row ${rowNum}: mesh node hostname is required.` };
    }
    if (!isValidHost(node)) {
      return {
        ok: false,
        error: `Row ${rowNum}: mesh node "${node}" is not a valid hostname.`,
      };
    }

    const lower = provider.toLowerCase();
    if (seenLower.has(lower)) {
      return { ok: false, error: `Row ${rowNum}: duplicate provider "${provider}".` };
    }
    seenLower.add(lower);
    map[provider] = node;
  }

  return { ok: true, map };
}

interface MeshHistoryNodes {
  hostnames?: string[];
}

export function EnergyProviderNodes({
  settings,
  onSave,
}: {
  settings?: Record<string, string>;
  onSave?: (key: string, value: string) => Promise<void> | void;
}) {
  const datalistId = useId();
  const nextIdRef = useRef(1000);
  const { data: fetchedSettings, mutate } = useSWR<Record<string, string>>(
    settings === undefined ? '/api/settings' : null,
    fetcher,
  );
  const { data: meshHistory } = useSWR<MeshHistoryNodes>(
    '/api/mesh/history?hours=168&nodes=0&points=50',
    fetcher,
  );

  const effectiveSettings = settings ?? fetchedSettings;
  const rawSetting = effectiveSettings?.[ENERGY_PROVIDER_NODES_KEY] ?? '';

  const [draft, setDraft] = useState<{ base: string; rows: ProviderNodeRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const rows: ProviderNodeRow[] = useMemo(() => {
    if (draft && draft.base === rawSetting) return draft.rows;
    return parseProviderNodes(rawSetting).map((entry, idx) => ({
      id: idx + 1,
      ...entry,
    }));
  }, [draft, rawSetting]);

  const knownNodes = useMemo(() => {
    const set = new Set<string>();
    for (const h of meshHistory?.hostnames ?? []) {
      if (typeof h === 'string' && h.trim()) set.add(h.trim());
    }
    for (const r of rows) {
      if (r.node.trim()) set.add(r.node.trim());
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [meshHistory, rows]);

  const isDirty = draft !== null && draft.base === rawSetting;

  function updateRows(next: ProviderNodeRow[]) {
    setDraft({ base: rawSetting, rows: next });
    setError(null);
    setStatus(null);
  }

  function addRow() {
    nextIdRef.current += 1;
    updateRows([...rows, { id: nextIdRef.current, provider: '', node: '' }]);
  }

  function removeRow(id: number) {
    updateRows(rows.filter((r) => r.id !== id));
  }

  function changeField(id: number, field: 'provider' | 'node', value: string) {
    updateRows(rows.map((r) => (r.id === id ? { ...r, [field]: value } : r)));
  }

  async function handleSave() {
    const validated = validateProviderNodeRows(rows);
    if (!validated.ok) {
      setError(validated.error);
      setStatus(null);
      return;
    }

    setSaving(true);
    setError(null);
    setStatus(null);
    const serialized = JSON.stringify(validated.map);
    try {
      if (onSave) {
        await onSave(ENERGY_PROVIDER_NODES_KEY, serialized);
      } else {
        await writeSetting(mutate, ENERGY_PROVIDER_NODES_KEY, serialized);
      }
      setDraft(null);
      setStatus('Saved provider node mapping');
    } catch {
      setError('Failed to save provider node mapping.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      data-section="energy-provider-nodes"
      className="bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-base font-bold text-[var(--color-muted)]">
            Energy Attribution: Provider &rarr; Mesh Node
          </h3>
          <p className="text-sm text-[var(--color-muted)] mt-1">
            Maps self-hosted inference provider names to the mesh hostname that runs them when messages do not carry an endpoint URL.
          </p>
        </div>
        <button
          type="button"
          onClick={addRow}
          className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] transition-colors cursor-pointer"
        >
          + Add Row
        </button>
      </div>

      <datalist id={datalistId}>
        {knownNodes.map((host) => (
          <option key={host} value={host} />
        ))}
      </datalist>

      {rows.length === 0 ? (
        <div
          data-empty-mappings
          className="text-sm text-[var(--color-muted)] border border-dashed border-[var(--color-border)] rounded p-4"
        >
          No provider-to-node mappings configured yet. Add a row to attribute local providers (such as <code className="font-mono text-[var(--color-foreground)]">qwen</code> or <code className="font-mono text-[var(--color-foreground)]">ollama</code>) to a mesh node.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[var(--color-border)] text-sm text-[var(--color-muted)]">
                <th scope="col" className="py-2 pr-3 font-medium">Provider</th>
                <th scope="col" className="py-2 pr-3 font-medium">Mesh Node</th>
                <th scope="col" className="py-2 text-right font-medium w-24">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => (
                <tr key={row.id} className="border-b border-[var(--color-border)]/60">
                  <td className="py-2 pr-3">
                    <input
                      type="text"
                      value={row.provider}
                      onChange={(e) => changeField(row.id, 'provider', e.target.value)}
                      placeholder="e.g. qwen"
                      aria-label={`Provider for row ${idx + 1}`}
                      className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <input
                      type="text"
                      list={datalistId}
                      value={row.node}
                      onChange={(e) => changeField(row.id, 'node', e.target.value)}
                      placeholder="e.g. gpu-box.local"
                      aria-label={`Mesh node for row ${idx + 1}`}
                      className="w-full bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm font-mono"
                    />
                  </td>
                  <td className="py-2 text-right">
                    <button
                      type="button"
                      onClick={() => removeRow(row.id)}
                      aria-label={`Remove row ${idx + 1}`}
                      className="px-2.5 py-1 text-sm rounded border border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-error)] hover:border-[var(--color-error)] transition-colors cursor-pointer"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {error && (
        <div role="alert" className="text-sm text-[var(--color-error)]">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="text-xs text-[var(--color-muted)]">
          {knownNodes.length > 0
            ? `Known mesh nodes: ${knownNodes.join(', ')}`
            : 'Type any mesh hostname; known nodes appear automatically once sampled.'}
        </div>
        <div className="flex items-center gap-3">
          {status && (
            <span role="status" className="text-sm text-[var(--color-accent)]">
              {status}
            </span>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !isDirty}
            className="px-4 py-1.5 text-sm font-bold rounded bg-[var(--color-accent)] text-black hover:opacity-90 transition-opacity disabled:opacity-40 cursor-pointer disabled:cursor-default"
          >
            {saving ? 'Saving...' : 'Save Mappings'}
          </button>
        </div>
      </div>
    </div>
  );
}
