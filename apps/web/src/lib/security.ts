/**
 * Shared input-validation and shell-quoting primitives.
 *
 * Edge-compatible (no Node built-ins) so Next.js middleware and server routes
 * can share the exact same checks.
 */

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TMUX_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_LITERAL_RE = /^[0-9a-fA-F:]+$/;
const SINGLE_LABEL_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const LAN_FQDN_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.(?:local|lan|home|internal|arpa|ts\.net)$/i;
const REPO_URL_SCHEME_RE = /^(?:https?:\/\/|ssh:\/\/|git@[A-Za-z0-9._-]+:)/;
const REPO_URL_UNSAFE_RE = /[\s'"`$\\;|&<>!\r\n\0]/;

/** Validate an SSH/mesh hostname (rejects leading `-`, whitespace, quotes, metachars). */
export function isValidHost(host: unknown): host is string {
  return typeof host === 'string' && HOST_RE.test(host);
}

/** POSIX single-quote escaping for safe interpolation into sh/bash commands. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** PowerShell single-quote escaping for safe interpolation into PowerShell commands. */
export function psSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Validate an identifier such as a sessionId or serviceId. */
export function isSafeId(s: unknown): s is string {
  return typeof s === 'string' && SAFE_ID_RE.test(s);
}

/** Validate a tmux session or window name (rejects leading `-` and metachars). */
export function isSafeTmuxName(s: unknown): s is string {
  return typeof s === 'string' && !s.startsWith('-') && TMUX_NAME_RE.test(s);
}

/** Validate a model identifier passed to a harness CLI. */
export function isValidModelName(model: unknown): model is string {
  return typeof model === 'string' && MODEL_NAME_RE.test(model);
}

/** Validate a git repository URL (https, http, ssh, or scp-style git@host:path). */
export function isSafeRepoUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return false;
  if (REPO_URL_UNSAFE_RE.test(url)) return false;
  return REPO_URL_SCHEME_RE.test(url);
}

/** Parse and clamp a finite integer value into [min, max], falling back on invalid input. */
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    n = Number(raw.trim());
  } else {
    return fallback;
  }
  if (!Number.isFinite(n)) return fallback;
  const intVal = Math.trunc(n);
  return Math.min(max, Math.max(min, intVal));
}

function isValidIpv4(host: string): boolean {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  return m.slice(1).every((oct) => Number(oct) <= 255);
}

function isValidPort(portStr: string | undefined): boolean {
  if (portStr === undefined) return true;
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number(portStr);
  return port >= 1 && port <= 65535;
}

/** Parse an HTTP Host header into normalized hostname and optional port. */
export function parseHostHeader(raw: string | null | undefined): { hostname: string; port?: string } | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260 || /[\s/@?#\\]/.test(trimmed)) return null;

  if (trimmed.startsWith('[')) {
    const m = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(trimmed);
    if (!m || !m[1].includes(':') || !isValidPort(m[2])) return null;
    return { hostname: m[1].toLowerCase(), port: m[2] };
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1 && trimmed.indexOf(':', colonIdx + 1) !== -1) {
    // Unbracketed IPv6 without port is invalid in Host header with multiple colons
    return null;
  }

  const hostname = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).toLowerCase();
  const port = colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1);
  if (!hostname || !isValidPort(port)) return null;
  return { hostname, port };
}

/**
 * Whether an HTTP Host header names loopback, an IPv4/IPv6 literal, a LAN
 * hostname, or a configured bind host — blocking DNS rebinding from public domains.
 */
export function isAllowedHostHeader(
  raw: string | null | undefined,
  extraAllowedHosts: string[] = [],
): boolean {
  const parsed = parseHostHeader(raw);
  if (!parsed) return false;
  const { hostname } = parsed;

  if (hostname === 'localhost' || hostname === '::1') return true;
  if (isValidIpv4(hostname)) return true;
  if (hostname.includes(':') && IPV6_LITERAL_RE.test(hostname)) return true;
  if (SINGLE_LABEL_HOST_RE.test(hostname) || LAN_FQDN_RE.test(hostname)) return true;

  for (const extra of extraAllowedHosts) {
    if (extra && extra.trim().toLowerCase() === hostname) return true;
  }
  return false;
}
