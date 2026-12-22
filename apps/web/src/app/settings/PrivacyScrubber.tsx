'use client';

import { useState } from 'react';

interface ScrubResponse {
  ok: boolean;
  dryRun: boolean;
  blocksScanned: number;
  blocksModified: number;
  toolInputsModified: number;
  sessionsModified: number;
  piiReplacementsAdded: number;
  totalReplacements: number;
  replacementsByType: Record<string, number>;
}

const CARD = 'bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-3';
const BUTTON = 'px-3 py-1.5 text-sm rounded border border-[var(--color-border)] hover:border-[var(--color-accent)] cursor-pointer disabled:opacity-50 disabled:cursor-default';

function parseTerms(raw: string): string[] {
  return raw.split(',').map((t) => t.trim()).filter(Boolean);
}

function ScrubResultSummary({ result }: { result: ScrubResponse }) {
  const byType = Object.entries(result.replacementsByType).sort((a, b) => b[1] - a[1]);

  return (
    <div
      className="text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] p-3 space-y-2"
      data-testid="scrub-result"
    >
      <div className="font-semibold">
        {result.dryRun
          ? 'Dry Run Scan complete (database unchanged)'
          : 'Database scrub complete'}
      </div>
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
        <div>
          <dt className="text-[var(--color-muted)]">Blocks modified</dt>
          <dd className="font-mono font-bold">{result.blocksModified.toLocaleString()}</dd>
        </div>
        <div>
          <dt className="text-[var(--color-muted)]">Tool inputs modified</dt>
          <dd className="font-mono font-bold">{result.toolInputsModified.toLocaleString()}</dd>
        </div>
        <div>
          <dt className="text-[var(--color-muted)]">Sessions modified</dt>
          <dd className="font-mono font-bold">{result.sessionsModified.toLocaleString()}</dd>
        </div>
        <div>
          <dt className="text-[var(--color-muted)]">Total replacements</dt>
          <dd className="font-mono font-bold">{result.totalReplacements.toLocaleString()}</dd>
        </div>
      </dl>
      {byType.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-1">
          {byType.map(([kind, count]) => (
            <span
              key={kind}
              className="px-2 py-0.5 text-xs font-mono rounded bg-[var(--color-surface-hover)] border border-[var(--color-border)]"
            >
              {kind}: {count}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Settings → Database: In-Place Privacy & Secret Scrubber.
 * Calls POST /api/pii-backfill with dryRun or live in-place rewriting.
 */
export function PrivacyScrubber() {
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [obfuscatePaths, setObfuscatePaths] = useState(false);
  const [customTermsInput, setCustomTermsInput] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<'dry' | 'scrub' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScrubResponse | null>(null);

  const runBackfill = async (dryRun: boolean) => {
    setBusy(dryRun ? 'dry' : 'scrub');
    setError(null);
    setConfirming(false);
    try {
      const res = await fetch('/api/pii-backfill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          includeSecrets,
          obfuscatePaths,
          customTerms: parseTerms(customTermsInput),
          dryRun,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error ?? `HTTP ${res.status}`);
        return;
      }
      setResult(body as ScrubResponse);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={CARD} data-testid="privacy-scrubber">
      <div>
        <h3 className="text-base font-bold text-[var(--color-muted)]">In-Place Privacy &amp; Secret Scrubber</h3>
        <p className="text-sm text-[var(--color-muted)] mt-1">
          Scan stored conversation blocks, tool inputs, and session prompts for PII, credentials, home paths, or custom terms.
          Run a dry scan first to inspect exact counts before rewriting our local database.
        </p>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={includeSecrets}
            disabled={busy !== null}
            onChange={(e) => setIncludeSecrets(e.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          API keys, tokens &amp; secrets
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={obfuscatePaths}
            disabled={busy !== null}
            onChange={(e) => setObfuscatePaths(e.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          Obfuscate home paths
        </label>
      </div>

      <div>
        <label htmlFor="privacy-custom-terms" className="block text-xs text-[var(--color-muted)] mb-1">
          Custom terms (comma-separated)
        </label>
        <input
          id="privacy-custom-terms"
          type="text"
          value={customTermsInput}
          disabled={busy !== null}
          onChange={(e) => setCustomTermsInput(e.target.value)}
          placeholder="e.g. ProjectFalcon, internal.example.local"
          className="w-full max-w-md bg-[var(--color-background)] border border-[var(--color-border)] rounded px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--color-accent)]"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={BUTTON}
          disabled={busy !== null}
          onClick={() => runBackfill(true)}
        >
          {busy === 'dry' ? 'Scanning…' : 'Dry Run Scan'}
        </button>

        {!confirming ? (
          <button
            type="button"
            className="px-3 py-1.5 text-sm font-bold rounded bg-[var(--color-accent)] text-[var(--color-background)] hover:opacity-90 cursor-pointer disabled:opacity-50 disabled:cursor-default"
            disabled={busy !== null}
            onClick={() => setConfirming(true)}
          >
            {busy === 'scrub' ? 'Scrubbing…' : 'Scrub Database'}
          </button>
        ) : (
          <div className="flex items-center gap-2" data-testid="scrub-confirm">
            <span className="text-xs text-[var(--color-error)] font-semibold">
              Rewrite stored rows in place?
            </span>
            <button
              type="button"
              className="px-3 py-1.5 text-sm font-bold rounded bg-[var(--color-error)] text-white hover:opacity-90 cursor-pointer"
              onClick={() => runBackfill(false)}
            >
              Confirm Scrub
            </button>
            <button
              type="button"
              className={BUTTON}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </div>
        )}
      </div>

      {error && <p className="text-sm text-[var(--color-error)]" role="alert">{error}</p>}
      {result && <ScrubResultSummary result={result} />}
    </div>
  );
}
