'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import type { CommonTracesOutcome, CommonTracesStatus } from '@/lib/commontraces';

interface PreviewResponse {
  stats: {
    sessionsScanned: number;
    examples: number;
    turns: number;
    messages: number;
    toolCalls: number;
    redactions: Record<string, number>;
    redactionsTotal: number;
  };
  bytes: number;
  redactionPreviews?: Array<{ kind: string; token: string; snippet: string }>;
  suspiciousFindings?: Array<{ masked: string; entropy: number; snippet: string }>;
  traces: Array<{ sessionId: string; title: string; bytes: number; turns: number; messages: number }>;
}

interface UploadResponse {
  ok: boolean;
  uploaded: Array<{
    sessionId: string;
    title: string;
    id: string;
    reviewUrl: string;
    publicUrl?: string;
    anonymous?: boolean;
  }>;
  errors: Array<{ sessionId: string; error: string }>;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function CommonTracesModal({
  sessionId,
  project,
  onClose,
}: {
  sessionId: string;
  project?: string;
  onClose: () => void;
}) {
  const { data: status } = useSWR<CommonTracesStatus>('/api/commontraces', fetcher);
  const [obfuscatePaths, setObfuscatePaths] = useState(true);
  const [customTerms, setCustomTerms] = useState('');
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [outcome, setOutcome] = useState<CommonTracesOutcome>('success');
  const [publish, setPublish] = useState(false);

  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletedMsg, setDeletedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadResponse | null>(null);

  useEffect(() => {
    if (!status) return;
    setObfuscatePaths(status.defaultObfuscatePaths);
  }, [status]);

  const runPreview = useCallback(async () => {
    setLoadingPreview(true);
    setError(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'preview',
          project,
          sessionId,
          obfuscatePaths,
          customTerms,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      const p = out as PreviewResponse;
      setPreview(p);
      if (!title && p.traces[0]?.title) {
        setTitle(p.traces[0].title);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPreview(false);
    }
  }, [project, sessionId, obfuscatePaths, customTerms, title]);

  useEffect(() => {
    void runPreview();
  }, [runPreview]);

  const handleUpload = async () => {
    setUploading(true);
    setError(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'upload',
          project,
          sessionId,
          obfuscatePaths,
          customTerms,
          title,
          notes,
          outcome,
          publish,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setDeletedMsg(null);
      setResult(out as UploadResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setResult(null);
      setDeletedMsg(`Deleted trace ${id} from commontraces.org.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const redactions = Object.entries(preview?.stats.redactions ?? {}).sort((a, b) => b[1] - a[1]);
  const suspicious = preview?.suspiciousFindings ?? [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Share session to CommonTraces"
    >
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] pb-3">
          <div>
            <h2 className="text-lg font-bold">Share to CommonTraces</h2>
            <p className="text-sm text-[var(--color-muted)] mt-0.5">
              Sanitized locally first. Uploaded as a private draft by default so you can inspect it on{' '}
              <code className="font-mono">commontraces.org</code> before publishing under CC0.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 text-sm rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
          >
            Close
          </button>
        </div>

        {status && !status.configured && (
          <div className="p-3 rounded border border-[var(--color-accent)] bg-[var(--color-background)] text-sm flex items-center justify-between gap-3 flex-wrap">
            <span>
              CommonTraces is not connected yet. Sign in or add an API token in Settings.
            </span>
            <Link
              href="/settings#api-keys"
              className="px-3 py-1.5 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90"
            >
              Connect in Settings
            </Link>
          </div>
        )}

        {/* Sanitization preview */}
        <div className="p-3 rounded border border-[var(--color-border)] bg-[var(--color-background)] space-y-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--color-accent)] uppercase tracking-wide text-xs">
              Local Sanitization Preview
            </span>
            <button
              type="button"
              onClick={() => void runPreview()}
              disabled={loadingPreview}
              className="px-2 py-0.5 text-xs rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
            >
              {loadingPreview ? 'Scanning…' : 'Re-scan'}
            </button>
          </div>

          {preview ? (
            <>
              <div className="grid grid-cols-3 gap-2 text-xs">
                <div>
                  <span className="text-[var(--color-muted)]">Turns / Msgs: </span>
                  <span className="font-mono font-semibold">
                    {preview.stats.turns} / {preview.stats.messages}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--color-muted)]">Size: </span>
                  <span className="font-mono font-semibold">{fmtBytes(preview.bytes)}</span>
                </div>
                <div>
                  <span className="text-[var(--color-muted)]">Redactions: </span>
                  <span className="font-mono font-semibold">{preview.stats.redactionsTotal}</span>
                </div>
              </div>

              {redactions.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {redactions.map(([kind, count]) => (
                    <span
                      key={kind}
                      className="px-2 py-0.5 text-xs font-mono rounded bg-[var(--color-surface)] border border-[var(--color-border)]"
                    >
                      {kind}: {count}
                    </span>
                  ))}
                </div>
              )}

              {suspicious.length > 0 && (
                <div className="p-2 rounded border border-[var(--color-error)]/60 bg-[var(--color-error)]/10 text-xs space-y-1">
                  <div className="font-semibold text-[var(--color-error)]">
                    {suspicious.length} high-entropy string{suspicious.length === 1 ? '' : 's'} flagged — review before publishing
                  </div>
                  {suspicious.slice(0, 3).map((s, i) => (
                    <div key={`${s.masked}-${i}`} className="font-mono truncate">
                      {s.masked} (H={s.entropy.toFixed(1)})
                    </div>
                  ))}
                </div>
              )}

              <p className="text-xs text-[var(--color-muted)]">
                Automated redaction reduces risk but does not guarantee zero sensitive data — always inspect your draft before making it public.
              </p>
            </>
          ) : (
            <div className="text-xs text-[var(--color-muted)]">Running local sanitizer…</div>
          )}
        </div>

        {/* Metadata & sanitize controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)] sm:col-span-2">
            Title
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Short description of what this session solved"
              className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
            Outcome
            <select
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as CommonTracesOutcome)}
              className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
            >
              <option value="success">Success</option>
              <option value="partial">Partial</option>
              <option value="failed">Failed</option>
              <option value="unsure">Unsure</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
            Extra terms to redact (comma-separated)
            <input
              type="text"
              value={customTerms}
              onChange={(e) => setCustomTerms(e.target.value)}
              placeholder="company-name, internal-host"
              className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)] sm:col-span-2">
            Notes (optional)
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional context for researchers"
              className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] outline-none focus:border-[var(--color-accent)]"
            />
          </label>
        </div>

        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={obfuscatePaths}
              onChange={(e) => setObfuscatePaths(e.target.checked)}
              className="accent-[var(--color-accent)]"
            />
            <span>Obfuscate filesystem paths</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={publish}
              onChange={(e) => setPublish(e.target.checked)}
              className="accent-[var(--color-accent)]"
            />
            <span>Publish immediately as CC0 (instead of private draft)</span>
          </label>
        </div>

        <p className="text-xs text-[var(--color-muted)]">
          Always uploaded under your commontraces.org account (never anonymous) so you can delete it at any time.
        </p>

        {error && (
          <div className="p-2.5 rounded border border-[var(--color-error)] text-sm text-[var(--color-error)]">
            {error}
          </div>
        )}

        {deletedMsg && (
          <div className="p-2.5 rounded border border-[var(--color-border)] text-sm text-[var(--color-muted)]">
            {deletedMsg}
          </div>
        )}

        {result && result.uploaded.length > 0 && (
          <div className="p-3 rounded border border-[var(--color-success)] bg-[var(--color-success)]/10 text-sm space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="font-semibold text-[var(--color-success)]">
                {result.uploaded[0].publicUrl ? 'Published to CommonTraces!' : 'Private draft saved on CommonTraces!'}
              </div>
              {result.uploaded[0].id && (
                <button
                  type="button"
                  onClick={() => void handleDelete(result.uploaded[0].id)}
                  disabled={deleting}
                  className="px-2.5 py-1 text-xs rounded border border-[var(--color-error)]/60 text-[var(--color-error)] hover:bg-[var(--color-error)]/10 disabled:opacity-40 cursor-pointer"
                >
                  {deleting ? 'Deleting…' : 'Delete from CommonTraces'}
                </button>
              )}
            </div>
            <a
              href={result.uploaded[0].publicUrl || result.uploaded[0].reviewUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[var(--color-accent)] underline break-all block"
            >
              {result.uploaded[0].publicUrl || result.uploaded[0].reviewUrl}
            </a>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleUpload()}
            disabled={uploading || loadingPreview || !status?.configured || !preview?.traces.length}
            className="px-4 py-1.5 text-sm font-semibold rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            {uploading
              ? 'Uploading…'
              : publish
                ? 'Sanitize & Publish (CC0)'
                : 'Sanitize & Upload Draft'}
          </button>
        </div>
      </div>
    </div>
  );
}
