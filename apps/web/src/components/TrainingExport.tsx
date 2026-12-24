'use client';

import { useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import type { CommonTracesStatus } from '@/lib/commontraces';

/**
 * Export training set: one project's sessions as SFT lines or Hugging Face
 * `agent-traces/v1` CC0 JSONL (ticket 4011 item 8). Pick filters, optionally
 * triage sessions, review masked redaction previews and high-entropy audit
 * findings, then download locally.
 */

export interface TrainingExportForm {
  format: 'sft' | 'agent-traces';
  license: string;
  model: string;
  harness: string;
  from: string;
  to: string;
  toolErrors: 'turn' | 'session' | 'keep';
  minTurns: string;
  maxTurns: string;
  reasoning: boolean;
  tools: boolean;
  metadata: boolean;
  obfuscatePaths: boolean;
  includeSealedThinking: boolean;
  customTerms: string;
  sessionIds: string[];
}

export const EMPTY_TRAINING_FORM: TrainingExportForm = {
  format: 'sft',
  license: 'cc0-1.0',
  model: '',
  harness: '',
  from: '',
  to: '',
  toolErrors: 'turn',
  minTurns: '',
  maxTurns: '',
  reasoning: false,
  tools: true,
  metadata: false,
  obfuscatePaths: false,
  includeSealedThinking: false,
  customTerms: '',
  sessionIds: [],
};

function parseCsvList(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function appendScopeParams(q: URLSearchParams, f: TrainingExportForm): void {
  if (f.format !== 'sft') q.set('format', f.format);
  if (f.format === 'agent-traces' && f.license && f.license !== 'cc0-1.0') q.set('license', f.license);
  if (f.model) q.set('model', f.model);
  if (f.harness) q.set('harness', f.harness);
  if (f.from) q.set('from', f.from);
  if (f.to) q.set('to', f.to);
  if (f.toolErrors !== 'turn') q.set('toolErrors', f.toolErrors);
  if (f.minTurns) q.set('minTurns', f.minTurns);
  if (f.maxTurns) q.set('maxTurns', f.maxTurns);
}

function appendOptionParams(q: URLSearchParams, f: TrainingExportForm, dryRun: boolean): void {
  if (f.reasoning) q.set('reasoning', '1');
  if (!f.tools) q.set('tools', '0');
  if (f.metadata) q.set('metadata', '1');
  if (f.obfuscatePaths) q.set('obfuscatePaths', '1');
  if (f.includeSealedThinking) q.set('includeSealedThinking', '1');
  const terms = parseCsvList(f.customTerms);
  if (terms.length > 0) q.set('customTerms', terms.join(','));
  if (f.sessionIds.length > 0) q.set('sessionIds', f.sessionIds.join(','));
  if (dryRun) q.set('dryRun', '1');
}

/** Our API route's query for a form: defaults are left out. */
export function trainingExportQuery(project: string, f: TrainingExportForm, dryRun = false): string {
  const q = new URLSearchParams({ project });
  appendScopeParams(q, f);
  appendOptionParams(q, f, dryRun);
  return q.toString();
}

interface RedactionPreviewItem {
  kind: string;
  token: string;
  snippet: string;
}

interface SuspiciousFindingItem {
  masked: string;
  entropy: number;
  snippet: string;
}

interface DryRun {
  stats: {
    sessionsScanned: number;
    examples: number;
    turns: number;
    messages: number;
    toolCalls: number;
    turnsDroppedForToolErrors: number;
    skipped: Record<string, number>;
    redactions: Record<string, number>;
    redactionsTotal: number;
  };
  bytes: number;
  redactionPreviews?: RedactionPreviewItem[];
  suspiciousFindings?: SuspiciousFindingItem[];
}

interface TriageCandidate {
  sessionUuid: string;
  harness: string;
  model: string | null;
  turns: number;
  toolCalls?: number;
  evidenceRatio?: number;
  calibrationBucket?: 'verified' | 'prose_only' | 'sycophancy_risk' | 'secret_flagged';
  recoveredErrors: number;
  secretAlerts: number;
  score: number;
  recommended: boolean;
}

const FIELD = 'text-sm bg-[var(--color-background)] border border-[var(--color-border)] rounded px-2 py-1 focus:outline-none focus:border-[var(--color-accent)] min-w-0';
const LABEL = 'flex flex-col gap-1 text-xs text-[var(--color-muted)]';

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

type SetField = <K extends keyof TrainingExportForm>(k: K, v: TrainingExportForm[K]) => void;

function TrainingFilterFields({
  form,
  models,
  harnesses,
  set,
}: {
  form: TrainingExportForm;
  models: string[];
  harnesses: string[];
  set: SetField;
}) {
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <label className={`${LABEL} col-span-2`}>Format
          <select
            value={form.format}
            onChange={(e) => set('format', e.target.value as TrainingExportForm['format'])}
            className={FIELD}
          >
            <option value="sft">OpenAI / TRL SFT</option>
            <option value="agent-traces">Hugging Face agent-traces</option>
          </select>
        </label>
        {form.format === 'agent-traces' && (
          <label className={`${LABEL} col-span-2`}>License
            <select
              value={form.license}
              onChange={(e) => set('license', e.target.value)}
              className={FIELD}
            >
              <option value="cc0-1.0">CC0 1.0 (Public Domain)</option>
              <option value="apache-2.0">Apache 2.0</option>
              <option value="mit">MIT</option>
              <option value="cc-by-4.0">CC BY 4.0</option>
            </select>
          </label>
        )}
        <label className={LABEL}>Model
          <select value={form.model} onChange={(e) => set('model', e.target.value)} className={FIELD}>
            <option value="">any</option>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
        <label className={LABEL}>Harness
          <select value={form.harness} onChange={(e) => set('harness', e.target.value)} className={FIELD}>
            <option value="">any</option>
            {harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
          </select>
        </label>
        <label className={LABEL}>From
          <input type="date" value={form.from} onChange={(e) => set('from', e.target.value)} className={FIELD} />
        </label>
        <label className={LABEL}>To
          <input type="date" value={form.to} onChange={(e) => set('to', e.target.value)} className={FIELD} />
        </label>
        <label className={LABEL}>Min turns
          <input type="number" min={0} inputMode="numeric" value={form.minTurns} onChange={(e) => set('minTurns', e.target.value)} className={FIELD} />
        </label>
        <label className={LABEL}>Max turns
          <input type="number" min={0} inputMode="numeric" value={form.maxTurns} onChange={(e) => set('maxTurns', e.target.value)} className={FIELD} />
        </label>
        <label className={`${LABEL} col-span-2`}>Errored tool results
          <select value={form.toolErrors} onChange={(e) => set('toolErrors', e.target.value as TrainingExportForm['toolErrors'])} className={FIELD}>
            <option value="turn">drop that turn</option>
            <option value="session">drop the session</option>
            <option value="keep">keep</option>
          </select>
        </label>
        <label className={`${LABEL} col-span-2`}>Custom redaction terms
          <input
            type="text"
            placeholder="comma-separated literals (e.g. AcmeCorp, internal-host)"
            value={form.customTerms}
            onChange={(e) => set('customTerms', e.target.value)}
            className={FIELD}
          />
        </label>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={form.tools} onChange={(e) => set('tools', e.target.checked)} className="accent-[var(--color-accent)]" />
          tool calls
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={form.reasoning} onChange={(e) => set('reasoning', e.target.checked)} className="accent-[var(--color-accent)]" />
          reasoning
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={form.metadata} onChange={(e) => set('metadata', e.target.checked)} className="accent-[var(--color-accent)]" />
          metadata
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={form.obfuscatePaths} onChange={(e) => set('obfuscatePaths', e.target.checked)} className="accent-[var(--color-accent)]" />
          Obfuscate paths
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={form.includeSealedThinking} onChange={(e) => set('includeSealedThinking', e.target.checked)} className="accent-[var(--color-accent)]" />
          Preserve sealed thinking
        </label>
      </div>
    </>
  );
}

function SessionTriageSection({
  project,
  selectedIds,
  onToggleId,
  onClearIds,
}: {
  project: string;
  selectedIds: string[];
  onToggleId: (uuid: string) => void;
  onClearIds: () => void;
}) {
  const [candidates, setCandidates] = useState<TriageCandidate[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadCandidates = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/training-export?candidates=1&project=${encodeURIComponent(project)}`);
      const body = await res.json();
      if (!res.ok) {
        setError(body.error ?? `HTTP ${res.status}`);
        return;
      }
      setCandidates(Array.isArray(body.candidates) ? body.candidates : []);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="border-t border-[var(--color-border)] pt-3 space-y-2" data-testid="session-triage">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--color-muted)]">
          Smart Session Triage{selectedIds.length > 0 ? ` (${selectedIds.length} selected)` : ''}
        </span>
        <div className="flex items-center gap-2">
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={onClearIds}
              className="text-xs text-[var(--color-muted)] hover:text-[var(--color-foreground)] cursor-pointer"
            >
              Clear
            </button>
          )}
          <button
            type="button"
            onClick={loadCandidates}
            disabled={loading}
            className="px-2.5 py-1 text-xs bg-[var(--color-surface-hover)] text-[var(--color-foreground)] rounded hover:bg-[var(--color-border)] transition-colors disabled:opacity-40 cursor-pointer"
          >
            {loading ? 'Ranking…' : 'Triage sessions'}
          </button>
        </div>
      </div>

      {error && <p className="text-xs text-[var(--color-error)]">{error}</p>}

      {candidates && candidates.length === 0 && (
        <p className="text-xs text-[var(--color-muted)]">No eligible sessions found for triage.</p>
      )}

      {candidates && candidates.length > 0 && (
        <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
          {candidates.map((c) => {
            const checked = selectedIds.includes(c.sessionUuid);
            return (
              <label
                key={c.sessionUuid}
                className="flex items-center justify-between gap-2 text-xs p-1.5 rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleId(c.sessionUuid)}
                    aria-label={`Select session ${c.sessionUuid}`}
                    className="accent-[var(--color-accent)]"
                  />
                  <span className="font-mono truncate">{c.sessionUuid.slice(0, 8)}</span>
                  <span className="text-[var(--color-muted)]">{c.turns}t</span>
                  {c.calibrationBucket === 'sycophancy_risk' && (
                    <span className="px-1 rounded bg-[var(--color-error)]/15 text-[var(--color-error)]">
                      sycophancy risk
                    </span>
                  )}
                  {c.calibrationBucket === 'prose_only' && (
                    <span className="px-1 rounded bg-[var(--color-surface-hover)] text-[var(--color-muted)]">
                      prose-only
                    </span>
                  )}
                  {c.recoveredErrors > 0 && (
                    <span className="px-1 rounded bg-[var(--color-surface-hover)] text-[var(--color-foreground)]">
                      {c.recoveredErrors} recovered
                    </span>
                  )}
                  {c.secretAlerts > 0 && (
                    <span className="px-1 rounded bg-[var(--color-error)]/15 text-[var(--color-error)] font-semibold">
                      {c.secretAlerts} secret alert{c.secretAlerts === 1 ? '' : 's'}
                    </span>
                  )}
                </span>
                <span className="font-mono text-[var(--color-muted)] shrink-0">score {c.score}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AgentTracesPublishSnippet() {
  const [copied, setCopied] = useState(false);
  const cmd = 'hf upload <your-handle>/agent-traces ./unfirehose-agent-traces.jsonl --repo-type dataset';

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="border-t border-[var(--color-border)] pt-2 space-y-1" data-testid="hf-command-snippet">
      <div className="flex items-center justify-between">
        <span className="font-semibold text-[var(--color-muted)]">Local-first Hugging Face / CommonTraces upload command</span>
        <button
          type="button"
          onClick={copy}
          className="px-2 py-0.5 text-[11px] rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="text-[11px] text-[var(--color-muted)]">
        Downloads stay local. Review the file first, then run manually if you choose to publish:
      </p>
      <pre className="text-[11px] font-mono bg-[var(--color-background)] border border-[var(--color-border)] rounded p-2 overflow-x-auto">
        {cmd}
      </pre>
    </div>
  );
}

function RedactionReviewPanel({
  fresh,
  format,
}: {
  fresh: DryRun;
  format: TrainingExportForm['format'];
}) {
  const redactions = Object.entries(fresh.stats.redactions).sort((a, b) => b[1] - a[1]);
  const skipped = Object.entries(fresh.stats.skipped).filter(([, n]) => n > 0);
  const previews = fresh.redactionPreviews ?? [];
  const suspicious = fresh.suspiciousFindings ?? [];

  return (
    <div className="text-xs space-y-2 border-t border-[var(--color-border)] pt-3" data-testid="training-preview">
      <div className="font-semibold text-[var(--color-muted)]">Pre-Export Redaction Review</div>
      <div className="space-y-1">
        <div className="flex justify-between"><span className="text-[var(--color-muted)]">Examples</span><span>{fresh.stats.examples} of {fresh.stats.sessionsScanned} sessions</span></div>
        <div className="flex justify-between"><span className="text-[var(--color-muted)]">Turns · messages</span><span>{fresh.stats.turns} · {fresh.stats.messages}</span></div>
        <div className="flex justify-between"><span className="text-[var(--color-muted)]">Tool calls</span><span>{fresh.stats.toolCalls}</span></div>
        {fresh.stats.turnsDroppedForToolErrors > 0 && (
          <div className="flex justify-between"><span className="text-[var(--color-muted)]">Turns dropped for tool errors</span><span>{fresh.stats.turnsDroppedForToolErrors}</span></div>
        )}
        {skipped.map(([k, n]) => (
          <div key={k} className="flex justify-between"><span className="text-[var(--color-muted)]">Skipped, {k.replace(/([A-Z])/g, ' $1').toLowerCase()}</span><span>{n}</span></div>
        ))}
        <div className="flex justify-between"><span className="text-[var(--color-muted)]">Redactions</span><span>{fresh.stats.redactionsTotal}</span></div>
        {redactions.map(([k, n]) => (
          <div key={k} className="flex justify-between pl-3"><span className="text-[var(--color-muted)] font-mono">{k}</span><span>{n}</span></div>
        ))}
        <div className="flex justify-between"><span className="text-[var(--color-muted)]">Size</span><span>{fmtBytes(fresh.bytes)}</span></div>
      </div>

      {previews.length > 0 && (
        <div className="space-y-1 pt-1" data-testid="redaction-previews">
          <div className="font-semibold text-[var(--color-muted)]">Masked redaction samples ({previews.length})</div>
          <div className="max-h-36 overflow-y-auto space-y-1">
            {previews.map((p, idx) => (
              <div key={`${p.token}-${idx}`} className="p-1.5 rounded bg-[var(--color-background)] border border-[var(--color-border)] space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="px-1 rounded bg-[var(--color-surface-hover)] font-mono text-[10px]">{p.kind}</span>
                  <span className="font-mono text-[var(--color-accent)]">{p.token}</span>
                </div>
                <div className="font-mono text-[11px] text-[var(--color-muted)] break-all">{p.snippet}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {suspicious.length > 0 && (
        <div
          className="p-2 rounded border border-[var(--color-error)] bg-[var(--color-error)]/10 space-y-1"
          role="alert"
          data-testid="suspicious-findings"
        >
          <div className="font-semibold text-[var(--color-error)]">
            High-entropy strings remaining ({suspicious.length}) — consider adding custom redaction terms
          </div>
          <div className="max-h-32 overflow-y-auto space-y-1">
            {suspicious.map((f, idx) => (
              <div key={`${f.masked}-${idx}`} className="font-mono text-[11px] break-all">
                <span className="font-bold">{f.masked}</span>{' '}
                <span className="text-[var(--color-muted)]">({f.entropy} bits)</span>{' '}
                <span>{f.snippet}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {format === 'agent-traces' && <AgentTracesPublishSnippet />}
    </div>
  );
}

export function TrainingExport({ project }: {
  /** Encoded project name, as our API takes it. */
  project: string;
}) {
  const { data: facets } = useSWR<{ harnesses?: string[]; models?: string[] }>(
    `/api/training-export?facets=1&project=${encodeURIComponent(project)}`, fetcher,
  );
  const { data: ctStatus } = useSWR<CommonTracesStatus>('/api/commontraces', fetcher);
  const models = Array.isArray(facets?.models) ? facets.models : [];
  const harnesses = Array.isArray(facets?.harnesses) ? facets.harnesses : [];
  const [form, setForm] = useState<TrainingExportForm>(EMPTY_TRAINING_FORM);
  const [preview, setPreview] = useState<{ query: string; result: DryRun } | null>(null);
  const [state, setState] = useState<'idle' | 'pending' | { error: string }>('idle');
  const [ctUploading, setCtUploading] = useState(false);
  const [ctPublish, setCtPublish] = useState(false);
  const [ctDeletingId, setCtDeletingId] = useState<string | null>(null);
  const [ctResult, setCtResult] = useState<{
    uploaded: Array<{ id?: string; sessionId: string; title: string; reviewUrl: string; publicUrl?: string }>;
    errors: Array<{ sessionId: string; error: string }>;
  } | null>(null);
  const [ctError, setCtError] = useState<string | null>(null);

  const set: SetField = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    setPreview(null);
  };

  const toggleSessionId = (uuid: string) => {
    setForm((f) => {
      const exists = f.sessionIds.includes(uuid);
      const sessionIds = exists ? f.sessionIds.filter((id) => id !== uuid) : [...f.sessionIds, uuid];
      return { ...f, sessionIds };
    });
    setPreview(null);
  };

  const query = trainingExportQuery(project, form);

  const runPreview = async () => {
    setState('pending');
    try {
      const res = await fetch(`/api/training-export?${trainingExportQuery(project, form, true)}`);
      const body = await res.json();
      if (!res.ok) { setState({ error: body.error ?? `HTTP ${res.status}` }); return; }
      setPreview({ query, result: body });
      setState('idle');
    } catch (err) {
      setState({ error: String(err) });
    }
  };

  const fresh = preview?.query === query ? preview.result : null;

  const uploadToCommonTraces = async () => {
    setCtUploading(true);
    setCtError(null);
    setCtResult(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'upload',
          project,
          model: form.model || undefined,
          harness: form.harness || undefined,
          from: form.from || undefined,
          to: form.to || undefined,
          toolErrors: form.toolErrors,
          minTurns: form.minTurns ? Number(form.minTurns) : undefined,
          maxTurns: form.maxTurns ? Number(form.maxTurns) : undefined,
          reasoning: form.reasoning,
          tools: form.tools,
          obfuscatePaths: form.obfuscatePaths,
          includeSealedThinking: form.includeSealedThinking,
          customTerms: form.customTerms,
          sessionIds: form.sessionIds,
          publish: ctPublish,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setCtResult({ uploaded: out.uploaded ?? [], errors: out.errors ?? [] });
    } catch (err) {
      setCtError(err instanceof Error ? err.message : String(err));
    } finally {
      setCtUploading(false);
    }
  };

  const deleteFromCommonTraces = async (id: string) => {
    setCtDeletingId(id);
    setCtError(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setCtResult((prev) =>
        prev ? { ...prev, uploaded: prev.uploaded.filter((u) => u.id !== id) } : null,
      );
    } catch (err) {
      setCtError(err instanceof Error ? err.message : String(err));
    } finally {
      setCtDeletingId(null);
    }
  };

  return (
    <div className="border border-[var(--color-border)] rounded p-4 space-y-3">
      <div>
        <h3 className="text-sm font-bold text-[var(--color-muted)]">Export training set</h3>
        <p className="text-xs text-[var(--color-muted)] mt-1">
          Sessions as SFT lines (<code>{'{"messages":[…]}'}</code>) or CC0 <code>agent-traces/v1</code>, with secrets, home paths and PII redacted.
        </p>
      </div>

      <TrainingFilterFields form={form} models={models} harnesses={harnesses} set={set} />

      <SessionTriageSection
        project={project}
        selectedIds={form.sessionIds}
        onToggleId={toggleSessionId}
        onClearIds={() => set('sessionIds', [])}
      />

      {fresh && <RedactionReviewPanel fresh={fresh} format={form.format} />}
      {typeof state === 'object' && <p className="text-xs text-[var(--color-error)]">{state.error}</p>}

      {fresh && fresh.stats.examples > 0 && (
        <div className="border-t border-[var(--color-border)] pt-3 space-y-2 text-xs" data-testid="commontraces-project-upload">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="font-semibold text-[var(--color-accent)]">Contribute to commontraces.org</span>
            {ctStatus?.configured ? (
              <span className="font-mono text-[var(--color-success)]">
                Connected{ctStatus.accountName ? ` (${ctStatus.accountName})` : ''}
              </span>
            ) : (
              <Link href="/settings#api-keys" className="text-[var(--color-accent)] underline">
                Connect in Settings → API Keys
              </Link>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={ctPublish}
                onChange={(e) => setCtPublish(e.target.checked)}
                className="accent-[var(--color-accent)]"
              />
              <span>Publish immediately as CC0 (otherwise private draft)</span>
            </label>
            <span className="text-[var(--color-muted)]">Always under your account so you can delete anytime</span>
          </div>
          {ctError && <p className="text-[var(--color-error)]">{ctError}</p>}
          {ctResult && (
            <div className="p-2 rounded border border-[var(--color-border)] bg-[var(--color-background)] space-y-1">
              <div className="font-semibold text-[var(--color-success)]">
                Uploaded {ctResult.uploaded.length} trace{ctResult.uploaded.length === 1 ? '' : 's'} to commontraces.org
              </div>
              {ctResult.uploaded.slice(0, 5).map((u) => (
                <div key={u.id || u.sessionId} className="flex items-center justify-between gap-2">
                  <a
                    href={u.publicUrl || u.reviewUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[var(--color-accent)] underline truncate"
                  >
                    {u.title} → {u.publicUrl || u.reviewUrl}
                  </a>
                  {u.id && (
                    <button
                      type="button"
                      onClick={() => void deleteFromCommonTraces(u.id!)}
                      disabled={ctDeletingId === u.id}
                      className="px-1.5 py-0.5 text-xs rounded border border-[var(--color-error)]/60 text-[var(--color-error)] hover:bg-[var(--color-error)]/10 disabled:opacity-40 cursor-pointer shrink-0"
                    >
                      {ctDeletingId === u.id ? 'Deleting…' : 'Delete'}
                    </button>
                  )}
                </div>
              ))}
              {ctResult.errors.length > 0 && (
                <div className="text-[var(--color-error)]">
                  {ctResult.errors.length} failed: {ctResult.errors[0].error}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 flex-wrap">
        <button onClick={runPreview} disabled={state === 'pending'}
          className="px-3 py-1.5 text-sm bg-[var(--color-surface-hover)] text-[var(--color-foreground)] rounded-lg hover:bg-[var(--color-border)] transition-colors disabled:opacity-40 cursor-pointer">
          {state === 'pending' ? 'Counting…' : 'Preview'}
        </button>
        {fresh && fresh.stats.examples > 0 && (
          <button
            type="button"
            onClick={() => void uploadToCommonTraces()}
            disabled={ctUploading || !ctStatus?.configured}
            title={ctStatus?.configured ? 'Upload sanitized traces to commontraces.org' : 'Connect CommonTraces in Settings → API Keys first'}
            className="px-3 py-1.5 text-sm font-medium rounded-lg border border-[var(--color-accent)] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 disabled:opacity-40 cursor-pointer"
          >
            {ctUploading ? 'Uploading…' : ctPublish ? 'Upload & Publish (CC0)' : 'Upload to CommonTraces'}
          </button>
        )}
        {fresh && fresh.stats.examples > 0 ? (
          <a href={`/api/training-export?${query}`} download
            className="px-4 py-1.5 text-sm font-bold bg-[var(--color-accent)] text-[var(--color-background)] rounded-lg hover:opacity-90 transition-opacity">
            Download .jsonl
          </a>
        ) : (
          <span className="px-4 py-1.5 text-sm font-bold bg-[var(--color-accent)] text-[var(--color-background)] rounded-lg opacity-40" aria-disabled="true"
            title={fresh ? 'Nothing matches these filters' : 'Preview first'}>
            Download .jsonl
          </span>
        )}
      </div>
    </div>
  );
}
