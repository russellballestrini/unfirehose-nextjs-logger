'use client';

import { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { fetcher } from '@unturf/unfirehose-ui/fetcher';
import type { CommonTracesStatus, DeviceLoginStart } from '@/lib/commontraces';

const CARD = 'bg-[var(--color-surface)] rounded border border-[var(--color-border)] p-4 space-y-4';
const INPUT =
  'w-full px-3 py-1.5 text-sm rounded border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-foreground)] placeholder:text-[var(--color-muted)] outline-none focus:border-[var(--color-accent)]';
const BTN =
  'px-3 py-1.5 text-sm font-medium rounded border border-[var(--color-border)] bg-[var(--color-background)] hover:border-[var(--color-accent)] disabled:opacity-50 cursor-pointer';

/**
 * First-party commontraces.org connection & sanitization defaults card.
 * Mounted in Settings → API Keys so users can sign in via device login,
 * paste an API token, or automatically reuse `~/.config/commontraces/config.json`.
 */
export function CommonTracesSettings() {
  const { data: status, mutate } = useSWR<CommonTracesStatus>('/api/commontraces', fetcher);
  const [site, setSite] = useState('https://commontraces.org');
  const [tokenInput, setTokenInput] = useState('');
  const [defaultObfuscatePaths, setDefaultObfuscatePaths] = useState(true);
  const [deviceFlow, setDeviceFlow] = useState<DeviceLoginStart | null>(null);
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!status) return;
    setSite(status.site);
    setDefaultObfuscatePaths(status.defaultObfuscatePaths);
  }, [status]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const handleStartDeviceLogin = async () => {
    setBusy(true);
    setMsg(null);
    stopPolling();
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'device-start', site }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setDeviceFlow(out as DeviceLoginStart);
      const intervalMs = Math.max(2000, (Number(out.interval) || 2) * 1000);
      pollTimerRef.current = setInterval(async () => {
        try {
          const pollRes = await fetch('/api/commontraces', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'device-poll', site, device_code: out.device_code }),
          });
          const pollData = await pollRes.json();
          if (pollData.status === 'approved') {
            stopPolling();
            setDeviceFlow(null);
            setMsg({
              text: `Connected to ${site}${pollData.accountName ? ` as ${pollData.accountName}` : ''}`,
              tone: 'info',
            });
            await mutate();
          } else if (pollData.status === 'expired') {
            stopPolling();
            setDeviceFlow(null);
            setMsg({ text: 'Login code expired or cancelled. Try again.', tone: 'error' });
          }
        } catch {
          // keep polling until timeout or user cancels
        }
      }, intervalMs);
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save-settings',
          site,
          apiToken: tokenInput.trim() || undefined,
          defaultObfuscatePaths,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setTokenInput('');
      setMsg({ text: 'Saved CommonTraces settings', tone: 'info' });
      await mutate();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setMsg(null);
    stopPolling();
    setDeviceFlow(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect' }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setMsg({ text: 'Disconnected CommonTraces token from unfirehose settings', tone: 'info' });
      await mutate();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTrace = async (id: string) => {
    setDeletingId(id);
    setMsg(null);
    try {
      const res = await fetch('/api/commontraces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      setMsg({ text: `Deleted trace ${id} from commontraces.org`, tone: 'info' });
      await mutate();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section className={CARD} data-testid="commontraces-settings">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-base font-bold text-[var(--color-accent)] uppercase tracking-wide">
            CommonTraces (commontraces.org)
          </h3>
          <p className="text-sm text-[var(--color-muted)] mt-1">
            Sanitize sessions locally and upload private drafts (or CC0 public traces) directly to{' '}
            <a
              href="https://commontraces.org"
              target="_blank"
              rel="noreferrer"
              className="text-[var(--color-accent)] hover:underline"
            >
              commontraces.org
            </a>{' '}
            from any Session or Project page.
          </p>
        </div>
        <span
          className={`px-2.5 py-1 text-xs font-mono rounded border shrink-0 ${
            status?.configured
              ? 'border-[var(--color-success)] text-[var(--color-success)] bg-[var(--color-success)]/10'
              : 'border-[var(--color-border)] text-[var(--color-muted)]'
          }`}
        >
          {status?.configured
            ? status.source === 'cli'
              ? `CLI token${status.accountName ? ` (${status.accountName})` : ''}`
              : `Connected${status.accountName ? ` (${status.accountName})` : ''}`
            : 'Not connected'}
        </span>
      </div>

      {/* Device login */}
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => void handleStartDeviceLogin()}
          disabled={busy}
          className="px-4 py-1.5 text-sm font-medium rounded bg-[var(--color-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
        >
          Sign in with commontraces.org
        </button>
        {status?.source === 'settings' && (
          <button
            type="button"
            onClick={() => void handleDisconnect()}
            disabled={busy}
            className={BTN}
          >
            Disconnect
          </button>
        )}
        {status?.source === 'cli' && (
          <span className="text-xs text-[var(--color-muted)]">
            Automatically using token from <code>~/.config/commontraces/config.json</code> ({status.maskedToken})
          </span>
        )}
      </div>

      {deviceFlow && (
        <div className="p-3 rounded border border-[var(--color-accent)] bg-[var(--color-background)] space-y-2 text-sm">
          <div>
            Open{' '}
            <a
              href={deviceFlow.url}
              target="_blank"
              rel="noreferrer"
              className="text-[var(--color-accent)] font-medium underline"
            >
              {deviceFlow.url}
            </a>{' '}
            and approve code{' '}
            <code className="px-2 py-0.5 rounded bg-[var(--color-surface)] border border-[var(--color-border)] font-bold">
              {deviceFlow.user_code}
            </code>
          </div>
          <div className="flex items-center justify-between text-xs text-[var(--color-muted)]">
            <span>Waiting for approval…</span>
            <button
              type="button"
              onClick={() => {
                stopPolling();
                setDeviceFlow(null);
              }}
              className="underline cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Manual API token + site + defaults */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
          API Token (optional if using device login or CLI)
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={status?.maskedToken ? `Stored: ${status.maskedToken}` : 'Paste commontraces.org token'}
            className={INPUT}
            autoComplete="off"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
          Site URL
          <input
            type="url"
            value={site}
            onChange={(e) => setSite(e.target.value)}
            placeholder="https://commontraces.org"
            className={INPUT}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 text-sm">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={defaultObfuscatePaths}
            onChange={(e) => setDefaultObfuscatePaths(e.target.checked)}
            className="accent-[var(--color-accent)]"
          />
          <span>Obfuscate filesystem paths by default</span>
        </label>
        <span className="text-xs text-[var(--color-muted)]">
          Uploads are always tied to your account (never anonymous) so you can always delete them.
        </span>
      </div>

      {msg && (
        <div
          role="status"
          className={`text-sm ${msg.tone === 'error' ? 'text-[var(--color-error)]' : 'text-[var(--color-success)]'}`}
        >
          {msg.text}
        </div>
      )}

      <div className="flex justify-end">
        <button type="button" onClick={() => void handleSave()} disabled={busy} className={BTN}>
          Save CommonTraces Settings
        </button>
      </div>

      {status?.uploads && status.uploads.length > 0 && (
        <div className="border-t border-[var(--color-border)] pt-3 space-y-2">
          <div className="text-xs font-bold uppercase tracking-wide text-[var(--color-muted)]">
            Your Uploaded Traces ({status.uploads.length})
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto">
            {status.uploads.map((u) => (
              <div
                key={u.id}
                className="flex items-center justify-between gap-2 p-2 rounded border border-[var(--color-border)] bg-[var(--color-background)] text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium truncate">{u.title}</div>
                  <a
                    href={u.publicUrl || u.reviewUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[var(--color-accent)] underline truncate block"
                  >
                    {u.publicUrl || u.reviewUrl}
                  </a>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDeleteTrace(u.id)}
                  disabled={deletingId === u.id}
                  className="px-2.5 py-1 text-xs rounded border border-[var(--color-error)]/60 text-[var(--color-error)] hover:bg-[var(--color-error)]/10 disabled:opacity-40 cursor-pointer shrink-0"
                >
                  {deletingId === u.id ? 'Deleting…' : 'Delete'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
