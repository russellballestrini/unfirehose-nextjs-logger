import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { getAllSettings, setSetting, deleteSetting } from '@unturf/unfirehose/db/ingest';
import {
  dryRunTrainingExport,
  trainingExportLines,
  type TrainingExportDryRun,
  type TrainingExportFilters,
} from '@unturf/unfirehose/training-export';

export const DEFAULT_COMMONTRACES_SITE = 'https://commontraces.org';
export const MAX_COMMONTRACES_BYTES = 25 * 1024 * 1024; // 25 MiB (matches commontraces.org limit)

export const COMMONTRACES_SETTING_KEYS = {
  apiToken: 'commontraces_api_token',
  site: 'commontraces_site',
  accountName: 'commontraces_account_name',
  defaultObfuscatePaths: 'commontraces_default_obfuscate_paths',
  uploads: 'commontraces_uploads',
} as const;

export type CommonTracesOutcome = 'success' | 'partial' | 'failed' | 'unsure';

export interface CommonTracesUploadRecord {
  id: string;
  sessionId: string;
  title: string;
  reviewUrl: string;
  publicUrl?: string;
  uploadedAt: string;
}

export interface CommonTracesStatus {
  configured: boolean;
  source: 'settings' | 'cli' | null;
  site: string;
  accountName: string | null;
  maskedToken: string | null;
  defaultObfuscatePaths: boolean;
  uploads: CommonTracesUploadRecord[];
}

export interface CommonTracesCredentials {
  site: string;
  token: string;
  source: 'settings' | 'cli';
  accountName: string | null;
}

export interface DeviceLoginStart {
  device_code: string;
  user_code: string;
  url: string;
  expires_in: number;
  interval: number;
}

export interface DeviceLoginPollResult {
  status: 'pending' | 'approved' | 'expired';
  accountName?: string;
}

export interface PreparedCommonTrace {
  sessionId: string;
  title: string;
  jsonl: string;
  bytes: number;
  turns: number;
  messages: number;
}

export interface CommonTracesUploadResult {
  id: string;
  reviewUrl: string;
  publicUrl?: string;
}

export interface CommonTracesDeleteResult {
  id: string;
  deleted: boolean;
  was?: string;
}

const MAX_UPLOAD_HISTORY = 200;

export function listCommonTracesUploads(
  settings: Record<string, string> = getAllSettings(),
): CommonTracesUploadRecord[] {
  const raw = settings[COMMONTRACES_SETTING_KEYS.uploads];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is CommonTracesUploadRecord =>
        Boolean(r && typeof r === 'object' && typeof r.id === 'string' && typeof r.reviewUrl === 'string'),
    );
  } catch {
    return [];
  }
}

export function recordCommonTracesUpload(record: CommonTracesUploadRecord): CommonTracesUploadRecord[] {
  const existing = listCommonTracesUploads().filter((r) => r.id !== record.id);
  const next = [record, ...existing].slice(0, MAX_UPLOAD_HISTORY);
  setSetting(COMMONTRACES_SETTING_KEYS.uploads, JSON.stringify(next));
  return next;
}

export function removeCommonTracesUpload(id: string): CommonTracesUploadRecord[] {
  const next = listCommonTracesUploads().filter((r) => r.id !== id);
  setSetting(COMMONTRACES_SETTING_KEYS.uploads, JSON.stringify(next));
  return next;
}

function maskToken(token: string): string {
  if (!token) return '';
  return token.length <= 8 ? '****' : `****${token.slice(-4)}`;
}

/** Validate and normalize a CommonTraces base URL (https:// or loopback http:// only). */
export function normalizeCommonTracesSite(raw?: string | null): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_COMMONTRACES_SITE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid CommonTraces site URL');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
  if (!isHttps && !isLocalHttp) {
    throw new Error('CommonTraces site URL must use https:// (or http://localhost for local dev)');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/** Locate the official `commontraces` CLI config file (~/.config/commontraces/config.json). */
export function commonTracesCliConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const base =
    platform === 'win32'
      ? env.APPDATA || homeDir
      : env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(base, 'commontraces', 'config.json');
}

export function readCommonTracesCliConfig(configPath = commonTracesCliConfigPath()): {
  token?: string;
  site?: string;
  name?: string;
} {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      token: typeof parsed.token === 'string' && parsed.token.trim() ? parsed.token.trim() : undefined,
      site: typeof parsed.site === 'string' && parsed.site.trim() ? parsed.site.trim() : undefined,
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined,
    };
  } catch {
    return {};
  }
}

export function resolveCommonTracesCredentials(
  settings: Record<string, string> = getAllSettings(),
  cliConfigPath = commonTracesCliConfigPath(),
): CommonTracesCredentials | null {
  const settingsToken = settings[COMMONTRACES_SETTING_KEYS.apiToken]?.trim();
  if (settingsToken) {
    const site = normalizeCommonTracesSite(settings[COMMONTRACES_SETTING_KEYS.site]);
    return {
      site,
      token: settingsToken,
      source: 'settings',
      accountName: settings[COMMONTRACES_SETTING_KEYS.accountName]?.trim() || null,
    };
  }
  const cli = readCommonTracesCliConfig(cliConfigPath);
  if (cli.token) {
    let site = DEFAULT_COMMONTRACES_SITE;
    try {
      site = normalizeCommonTracesSite(settings[COMMONTRACES_SETTING_KEYS.site] || cli.site);
    } catch {
      site = DEFAULT_COMMONTRACES_SITE;
    }
    return {
      site,
      token: cli.token,
      source: 'cli',
      accountName: cli.name || null,
    };
  }
  return null;
}

export function getCommonTracesStatus(
  settings: Record<string, string> = getAllSettings(),
  cliConfigPath = commonTracesCliConfigPath(),
): CommonTracesStatus {
  const creds = resolveCommonTracesCredentials(settings, cliConfigPath);
  let site = DEFAULT_COMMONTRACES_SITE;
  try {
    site = creds?.site ?? normalizeCommonTracesSite(settings[COMMONTRACES_SETTING_KEYS.site]);
  } catch {
    site = DEFAULT_COMMONTRACES_SITE;
  }
  return {
    configured: Boolean(creds),
    source: creds?.source ?? null,
    site,
    accountName: creds?.accountName ?? null,
    maskedToken: creds ? maskToken(creds.token) : null,
    defaultObfuscatePaths: settings[COMMONTRACES_SETTING_KEYS.defaultObfuscatePaths] !== 'false',
    uploads: listCommonTracesUploads(settings),
  };
}

export function saveCommonTracesSettings(opts: {
  apiToken?: string;
  site?: string;
  accountName?: string;
  defaultObfuscatePaths?: boolean;
}): CommonTracesStatus {
  if (opts.site !== undefined) {
    const normalized = normalizeCommonTracesSite(opts.site);
    setSetting(COMMONTRACES_SETTING_KEYS.site, normalized);
  }
  if (opts.apiToken !== undefined) {
    const trimmed = opts.apiToken.trim();
    if (trimmed && !/^\*{4,}/.test(trimmed)) {
      setSetting(COMMONTRACES_SETTING_KEYS.apiToken, trimmed);
    }
  }
  if (opts.accountName !== undefined) {
    setSetting(COMMONTRACES_SETTING_KEYS.accountName, opts.accountName.trim());
  }
  if (opts.defaultObfuscatePaths !== undefined) {
    setSetting(COMMONTRACES_SETTING_KEYS.defaultObfuscatePaths, String(opts.defaultObfuscatePaths));
  }
  return getCommonTracesStatus();
}

export function disconnectCommonTraces(): CommonTracesStatus {
  deleteSetting(COMMONTRACES_SETTING_KEYS.apiToken);
  deleteSetting(COMMONTRACES_SETTING_KEYS.accountName);
  return getCommonTracesStatus();
}

async function callCommonTracesJson(
  site: string,
  method: 'GET' | 'POST',
  apiPath: string,
  body: unknown,
  token?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'unfirehose-commontraces/1.0',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(`${site}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { error: text || res.statusText };
  }
  return { status: res.status, data };
}

/** Start OAuth-style device login on commontraces.org. */
export async function startDeviceLogin(
  rawSite?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceLoginStart> {
  const site = normalizeCommonTracesSite(rawSite);
  const host = os.hostname().replace(/[^\w.-]/g, '').slice(0, 40) || 'unfirehose';
  const { status, data } = await callCommonTracesJson(
    site,
    'POST',
    '/api/device',
    { label: `unfirehose on ${host}` },
    undefined,
    fetchImpl,
  );
  if (status < 200 || status >= 300) {
    throw new Error(String(data.error || `CommonTraces device login failed (HTTP ${status})`));
  }
  const verifyPath = String(data.verification_path_complete || '/device');
  return {
    device_code: String(data.device_code || ''),
    user_code: String(data.user_code || ''),
    url: verifyPath.startsWith('http') ? verifyPath : `${site}${verifyPath}`,
    expires_in: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 2,
  };
}

/** Poll a pending device login code; persists token in unfirehose settings on approval. */
export async function pollDeviceLogin(
  rawSite: string | undefined,
  deviceCode: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceLoginPollResult> {
  const site = normalizeCommonTracesSite(rawSite);
  const { status, data } = await callCommonTracesJson(
    site,
    'POST',
    '/api/device/token',
    { device_code: deviceCode },
    undefined,
    fetchImpl,
  );
  if (status >= 200 && status < 300 && typeof data.token === 'string' && data.token) {
    const accountName = typeof data.name === 'string' ? data.name : '';
    saveCommonTracesSettings({ site, apiToken: data.token, accountName });
    return { status: 'approved', accountName: accountName || undefined };
  }
  if (status === 403 || status === 410) {
    return { status: 'expired' };
  }
  return { status: 'pending' };
}

function deriveTitle(messages: Array<{ role?: string; content?: unknown }>, fallback: string): string {
  const firstUser = messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
  if (!firstUser || typeof firstUser.content !== 'string') return fallback;
  const line = firstUser.content.trim().split(/\r?\n/)[0]?.replace(/\s+/g, ' ') ?? '';
  return line.length > 90 ? `${line.slice(0, 87)}...` : line || fallback;
}

/**
 * Sanitize matching sessions locally via our full `redactForExport` pipeline
 * and format each session as OpenAI-messages JSONL accepted by commontraces.org.
 */
export function prepareCommonTraces(
  db: Database.Database,
  filters: TrainingExportFilters,
): { dryRun: TrainingExportDryRun; traces: PreparedCommonTrace[] } {
  const effectiveFilters: TrainingExportFilters = {
    ...filters,
    format: 'sft',
    metadata: true,
    tools: filters.tools ?? true,
  };
  const dryRun = dryRunTrainingExport(db, effectiveFilters);
  const traces: PreparedCommonTrace[] = [];

  for (const line of trainingExportLines(db, effectiveFilters)) {
    let parsed: {
      messages?: Array<{ role?: string; content?: unknown }>;
      metadata?: { session_id?: string; project?: string };
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    if (msgs.length === 0) continue;
    const sessionId = parsed.metadata?.session_id || `session-${traces.length + 1}`;
    const jsonl = `${msgs.map((m) => JSON.stringify(m)).join('\n')}\n`;
    const bytes = Buffer.byteLength(jsonl, 'utf-8');
    const turns = msgs.filter((m) => m.role === 'user').length;
    const fallbackTitle = parsed.metadata?.project
      ? `${parsed.metadata.project} (${sessionId.slice(0, 8)})`
      : `Session ${sessionId.slice(0, 8)}`;
    traces.push({
      sessionId,
      title: deriveTitle(msgs, fallbackTitle),
      jsonl,
      bytes,
      turns,
      messages: msgs.length,
    });
  }

  return { dryRun, traces };
}

/**
 * Upload one sanitized trace to commontraces.org tied to the user's account
 * (never anonymous, so the user always retains the ability to delete it).
 * Saves as a private draft by default, or publishes under CC0 if `publish: true`.
 */
export async function uploadToCommonTraces(opts: {
  site: string;
  token: string;
  content: string;
  title: string;
  notes?: string;
  outcome?: CommonTracesOutcome;
  publish?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CommonTracesUploadResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const site = normalizeCommonTracesSite(opts.site);
  const dataBuf = Buffer.from(opts.content, 'utf-8');
  if (dataBuf.byteLength === 0) {
    throw new Error('Cannot upload an empty trace');
  }
  if (dataBuf.byteLength > MAX_COMMONTRACES_BYTES) {
    throw new Error(
      `Trace is ${(dataBuf.byteLength / (1024 * 1024)).toFixed(1)} MB, which exceeds the 25 MB commontraces.org limit`,
    );
  }

  // Step 1: Request presigned bucket upload URL (falls back to inline content on 404)
  let uploadKey: string | null = null;
  const askRes = await callCommonTracesJson(
    site,
    'POST',
    '/api/upload',
    { bytes: dataBuf.byteLength },
    opts.token,
    fetchImpl,
  );
  if (askRes.status >= 200 && askRes.status < 300 && typeof askRes.data.url === 'string' && typeof askRes.data.key === 'string') {
    const putHeaders = (askRes.data.headers && typeof askRes.data.headers === 'object'
      ? (askRes.data.headers as Record<string, string>)
      : {}) as Record<string, string>;
    const putRes = await fetchImpl(askRes.data.url, {
      method: 'PUT',
      headers: putHeaders,
      body: dataBuf,
    });
    if (!putRes.ok) {
      throw new Error(`Storage upload failed (HTTP ${putRes.status})`);
    }
    uploadKey = askRes.data.key;
  } else if (askRes.status !== 404) {
    throw new Error(String(askRes.data.error || `Upload init failed (HTTP ${askRes.status})`));
  }

  // Step 2: Create private draft on commontraces.org (always account-owned, never anonymous)
  const draftBody: Record<string, unknown> = {
    title: opts.title.trim() || 'Untitled session trace',
    notes: (opts.notes ?? '').trim(),
    outcome: opts.outcome ?? 'unsure',
    kind: 'trace',
  };
  if (uploadKey) draftBody.key = uploadKey;
  else draftBody.content = opts.content;

  const draftRes = await callCommonTracesJson(site, 'POST', '/api/draft', draftBody, opts.token, fetchImpl);
  if (draftRes.status < 200 || draftRes.status >= 300) {
    throw new Error(String(draftRes.data.error || `Draft creation failed (HTTP ${draftRes.status})`));
  }
  const id = String(draftRes.data.id || '');
  const rawReview = String(draftRes.data.review_url || (id ? `/item/${id}` : ''));
  const reviewUrl = rawReview.startsWith('http') ? rawReview : `${site}${rawReview}`;

  if (!opts.publish || !id) {
    return { id, reviewUrl };
  }

  // Step 3 (optional): Publish draft publicly under CC0 (still tied to user's account so it can be deleted)
  const pubRes = await callCommonTracesJson(
    site,
    'POST',
    `/api/item/${encodeURIComponent(id)}/publish`,
    { confirm: 'public' },
    opts.token,
    fetchImpl,
  );
  if (pubRes.status < 200 || pubRes.status >= 300) {
    throw new Error(String(pubRes.data.error || `Draft saved at ${reviewUrl}, but publish failed (HTTP ${pubRes.status})`));
  }
  const rawPublic = String(pubRes.data.url || `/item/${id}`);
  const publicUrl = rawPublic.startsWith('http') ? rawPublic : `${site}${rawPublic}`;
  return {
    id,
    reviewUrl,
    publicUrl,
  };
}

/** Delete an account-owned draft or published trace from commontraces.org. */
export async function deleteFromCommonTraces(opts: {
  site: string;
  token: string;
  id: string;
  fetchImpl?: typeof fetch;
}): Promise<CommonTracesDeleteResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const site = normalizeCommonTracesSite(opts.site);
  const cleanId = opts.id.trim().replace(/^.*\/item\//, '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleanId) {
    throw new Error('Valid trace ID is required');
  }
  const res = await callCommonTracesJson(
    site,
    'POST',
    `/api/item/${encodeURIComponent(cleanId)}/delete`,
    {},
    opts.token,
    fetchImpl,
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(String(res.data.error || `Delete failed (HTTP ${res.status})`));
  }
  return {
    id: cleanId,
    deleted: true,
    was: typeof res.data.was === 'string' ? res.data.was : undefined,
  };
}
