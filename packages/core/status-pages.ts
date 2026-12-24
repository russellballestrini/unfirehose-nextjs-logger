/**
 * Vendor status pages, polled.
 *
 * Our refusals page says what WE hit; this says what the vendor admits to.
 * Side by side they answer "is it me or them" without six browser tabs.
 *
 * Scope is language-model vendors only — unfirehose measures model usage,
 * and a person's git host or CDN belongs to a different tool.
 *
 * Source of truth is the incident feed (`/history.atom`), not the Statuspage
 * JSON API: Atlassian's default robots.txt disallows `/api/` on several hosts
 * (status.claude.com among them) and our rule is that a disallow means we do
 * not fetch. The feed carries every incident with its update trail; what it
 * lacks is per-component state, so the indicator here is inferred from the
 * open incidents' titles rather than read from the vendor's own light.
 * Datadog Status Pages publish no feed at all; there the page's own
 * `config.json` is the source, and it does carry the component lights.
 *
 * robots.txt is fetched per host, cached for a day, and honoured for every
 * path we touch. A target whose path becomes disallowed reads
 * `blocked_by_robots` on the page instead of being fetched.
 */

import type Database from 'better-sqlite3';

export type StatusIndicator =
  | 'none'        // no open incident
  | 'minor'       // open incident: degraded / elevated errors
  | 'major'       // open incident: outage / unavailable
  | 'unknown'     // fetched, could not parse
  | 'unreachable' // network error, timeout, non-2xx
  | 'blocked_by_robots';

export const INDICATOR_RANK: Record<StatusIndicator, number> = {
  none: 0, unknown: 1, blocked_by_robots: 1, unreachable: 2, minor: 2, major: 3,
};

export interface StatusTarget {
  /** Stable id, also the refusals `provider` / `upstream` name it maps to. */
  id: string;
  name: string;
  /** Human page. */
  url: string;
  /**
   * `statuspage-feed`: an incident feed (Atlassian Statuspage / incident.io
   * Atom, or RSS). `datadog-config`: a Datadog Status Page, which publishes
   * no feed — its `/config.json` carries the incidents with their update
   * trails and, unlike a feed, every component's own light. `http-probe`:
   * the vendor publishes no status page, so we ask its API directly — a
   * cheap unauthenticated GET (a model list) once a minute, judged on
   * status code and latency. That is the network edge (CDN, gateway,
   * catalog), not inference; whether a model answers is a paid,
   * authenticated question and belongs to a harness canary, whose failures
   * arrive on the refusals tab as throttle records.
   */
  kind: 'statuspage-feed' | 'datadog-config' | 'google-cloud-incidents' | 'http-probe';
  /** Feed URL for `statuspage-feed`; config.json for `datadog-config`; the probe URL for `http-probe`. */
  feed: string;
  /** Status codes that mean "serving" for a probe. Default [200]. */
  expect?: number[];
  note?: string;
}

export interface StatusIncident {
  title: string;
  status: string;      // Investigating | Identified | Monitoring | Update | Resolved | ACTIVE | …
  updatedAt: string;
  link: string | null;
  open: boolean;
  /** The vendor's own severity word when the feed carries one (xAI: outage | degraded). */
  severity?: string;
}

export interface StatusPoll {
  targetId: string;
  timestamp: string;
  indicator: StatusIndicator;
  description: string;
  incidents: StatusIncident[];
  httpStatus: number | null;
  latencyMs: number | null;
}

/**
 * Feeds verified 2026-09-03 against live captures (see the tests).
 */
export const DEFAULT_STATUS_TARGETS: StatusTarget[] = [
  { id: 'anthropic',  name: 'Anthropic',  url: 'https://status.claude.com',      kind: 'statuspage-feed', feed: 'https://status.claude.com/history.atom' },
  { id: 'openai',     name: 'OpenAI',     url: 'https://status.openai.com',      kind: 'statuspage-feed', feed: 'https://status.openai.com/history.atom' },
  // Google Cloud Service Health JSON feed (robots.txt allows all). Filtered to
  // Gemini / Vertex AI / Generative Language products so unrelated cloud
  // incidents (e.g. BigQuery, Cloud SQL) do not light up Gemini.
  { id: 'google',     name: 'Google Gemini', url: 'https://status.cloud.google.com', kind: 'google-cloud-incidents',
    feed: 'https://status.cloud.google.com/incidents.json',
    note: 'Google Cloud Service Health filtered to Gemini / Vertex AI incidents.' },
  // Custom Next.js site; the root is Cloudflare-walled but the RSS the page
  // advertises in its <head> is open. One item per affected component.
  { id: 'x-ai',       name: 'xAI / Grok', url: 'https://status.x.ai',            kind: 'statuspage-feed', feed: 'https://status.x.ai/feed.xml' },
  // Moved from Atlassian Statuspage to Datadog Status Pages on 2026-09-11
  // (every migrated incident carries that lastModifiedAt). The old
  // /incidents.rss is now an S3 AccessDenied 403, as is every path but the
  // SPA shell and the config.json it boots from. robots.txt is a 403 too,
  // which reads as "no robots file" — nothing is disallowed.
  { id: 'openrouter', name: 'OpenRouter', url: 'https://status.openrouter.ai',   kind: 'datadog-config', feed: 'https://status.openrouter.ai/config.json' },
  // Nous Portal publishes no status page (confirmed 2026-09-03: outages go to
  // their Discord and X). Their inference gateway lists models to anyone,
  // so we ask it directly — the same host our calls go to.
  { id: 'nous',       name: 'Nous Portal', url: 'https://portal.nousresearch.com', kind: 'http-probe',
    feed: 'https://inference-api.nousresearch.com/v1/models',
    note: 'No public status page. Edge only: we GET their inference gateway\'s model list once a minute, which proves the gateway answers, not that a model will.' },
];

/** A probe slower than this is answering, but not well. */
export const PROBE_SLOW_MS = 5000;

export const STATUS_TARGETS_SETTING = 'status_targets';

interface TargetOverrides { added?: StatusTarget[]; removed?: string[] }

/** A kind off the wire, or the default for anything that is not one. */
export function targetKind(k: unknown): StatusTarget['kind'] {
  return k === 'http-probe' || k === 'datadog-config' || k === 'google-cloud-incidents' ? k : 'statuspage-feed';
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
]);

function ipv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => n > 255)) return null;
  return nums as [number, number, number, number];
}

const BLOCKED_V4_FIRST = new Set([0, 10, 127]);
const BLOCKED_V4_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  [169, 254, 254], // link-local / IMDS
  [172, 16, 31],   // RFC 1918
  [192, 168, 168], // RFC 1918
  [100, 64, 127],  // CGNAT (RFC 6598)
];

function isBlockedIpv4(a: number, b: number): boolean {
  if (BLOCKED_V4_FIRST.has(a) || a >= 224) return true;
  return BLOCKED_V4_RANGES.some(([first, lo, hi]) => a === first && b >= lo && b <= hi);
}

function ipv4FromMappedV6(ip: string): [number, number, number, number] | null {
  const mapped = /^::ffff:(.+)$/.exec(ip);
  if (!mapped) return null;
  const dotted = ipv4Octets(mapped[1]);
  if (dotted) return dotted;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped[1]);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBlockedIpv6(ip: string): boolean {
  if (ip === '::' || ip === '::1') return true;
  const mapped = ipv4FromMappedV6(ip);
  if (mapped) return isBlockedIpv4(mapped[0], mapped[1]);
  if (/^(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}|ff[0-9a-f]{2}):/.test(ip)) return true;
  return /^(?:0+:){7}0*1?$/.test(ip);
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.+$/, '');
  if (!h || BLOCKED_HOSTNAMES.has(h) || h.endsWith('.localhost')) return true;
  const v4 = ipv4Octets(h);
  if (v4) return isBlockedIpv4(v4[0], v4[1]);
  return h.includes(':') ? isBlockedIpv6(h) : false;
}

/** Validate a status-page target URL: http/https only, no private/loopback/link-local/metadata targets. */
export function validateStatusTargetUrl(raw: string): { url: URL; error: null } | { url: null; error: string } {
  let u: URL;
  try { u = new URL(raw); } catch { return { url: null, error: 'Invalid target URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { url: null, error: `Disallowed protocol: ${u.protocol}` };
  }
  if (isBlockedHost(u.hostname)) {
    return { url: null, error: 'Blocked target host' };
  }
  return { url: u, error: null };
}

/** Defaults plus the human's additions, minus their removals. */
export function resolveStatusTargets(overridesJson: string | null): StatusTarget[] {
  let o: TargetOverrides = {};
  try { o = overridesJson ? JSON.parse(overridesJson) : {}; } catch { o = {}; }
  const removed = new Set(o.removed ?? []);
  const byId = new Map<string, StatusTarget>();
  for (const t of DEFAULT_STATUS_TARGETS) if (!removed.has(t.id)) byId.set(t.id, t);
  for (const t of o.added ?? []) {
    if (!t || typeof t.id !== 'string' || typeof t.feed !== 'string') continue;
    if (removed.has(t.id)) continue;
    if (!validateStatusTargetUrl(t.feed).url) continue;
    const url = typeof t.url === 'string' && validateStatusTargetUrl(t.url).url ? t.url : t.feed;
    byId.set(t.id, { id: t.id, feed: t.feed, kind: targetKind(t.kind), url, name: t.name ?? t.id, note: t.note, expect: Array.isArray(t.expect) ? t.expect.map(Number) : undefined });
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------- robots.txt

/**
 * Is `path` allowed for `User-agent: *`? Longest-match between Allow and
 * Disallow, per the de-facto rule; an empty Disallow allows everything. We
 * carry no agent name of our own, so the wildcard group is the one that
 * applies.
 */
export function robotsAllows(robotsTxt: string, path: string): boolean {
  let inStar = false;
  let best: { allow: boolean; len: number } | null = null;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') { inStar = val === '*'; continue; }
    if (!inStar) continue;
    if (key !== 'allow' && key !== 'disallow') continue;
    if (val === '') continue;
    const prefix = val.replace(/\$$/, '');
    const matches = val.endsWith('$') ? path === prefix : path.startsWith(prefix);
    if (!matches) continue;
    if (!best || prefix.length > best.len) best = { allow: key === 'allow', len: prefix.length };
  }
  return best ? best.allow : true;
}

type FetchResponse = {
  status: number;
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | {
    getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
    cancel?: () => Promise<unknown>;
  } | null;
};

type Fetcher = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: 'follow' | 'error' | 'manual' },
) => Promise<FetchResponse>;

const MAX_BODY_BYTES = 512 * 1024;
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
const robotsCache = new Map<string, { at: number; txt: string | null }>();

async function readCappedText(res: FetchResponse, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total = maxBytes;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock?.();
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
    return new TextDecoder().decode(buf);
  }
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

async function robotsFor(origin: string, host: string, fetchImpl: Fetcher, timeoutMs: number): Promise<string | null> {
  const hit = robotsCache.get(host);
  if (hit && Date.now() - hit.at < ROBOTS_TTL_MS) return hit.txt;
  let txt: string | null = null;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${origin}/robots.txt`, { signal: ctl.signal, headers: UA, redirect: 'manual' });
    if (res.status >= 200 && res.status < 300) {
      txt = await readCappedText(res);
    } else {
      await res.body?.cancel?.().catch(() => {});
    }
  } catch {
    txt = null;
  } finally {
    clearTimeout(t);
  }
  robotsCache.set(host, { at: Date.now(), txt });
  return txt;
}

/** Test hook. */
export function _resetRobotsCache() { robotsCache.clear(); }

const UA = { 'user-agent': 'unfirehose-status-poller (+https://unfirehose.com)' };

// ------------------------------------------------------------- feed parsing

const RESOLVED = /^(resolved|completed|postmortem)$/i;
const MAJOR_WORDS = /\b(outage|down|unavailable|offline|not available|major)\b/i;

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function stripCdata(s: string): string {
  return s.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? stripCdata(m[1]).trim() : null;
}

/**
 * Parse an incident-history Atom feed. Two generators seen in the wild:
 *
 * - Atlassian Statuspage (status.claude.com): `<content>` is HTML listing
 *   updates newest first as `<strong>Status</strong> - text`; the first
 *   strong is the incident's current state.
 * - incident.io (status.openai.com): CDATA everywhere, `<b>Status:
 *   Investigating</b>` at the top of `<summary>`/`<content>`, and an
 *   "Affected components" list. Resolved incidents stay in the feed with
 *   `Status: Resolved`.
 */
export function parseStatuspageFeed(xml: string): StatusIncident[] {
  const out: StatusIncident[] = [];
  const entries = xml.match(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi) ?? [];
  for (const e of entries) {
    const title = decodeEntities(tag(e, 'title') ?? '').replace(/<[^>]+>/g, '').trim();
    const updatedAt = tag(e, 'updated') ?? tag(e, 'published') ?? '';
    const link = /<link[^>]*href="([^"]+)"/i.exec(e)?.[1]?.replace(/(?<!:)\/\//g, '/') ?? null;
    const content = decodeEntities(tag(e, 'content') ?? tag(e, 'summary') ?? '');
    const status =
      /<strong>\s*([^<]{1,40}?)\s*<\/strong>/i.exec(content)?.[1]?.trim()
      ?? /<b>\s*Status:\s*([^<]{1,40}?)\s*<\/b>/i.exec(content)?.[1]?.trim()
      ?? 'Unknown';
    out.push({ title, status, updatedAt, link, open: !RESOLVED.test(status) });
  }
  // RSS 2.0, two shapes: status.x.ai (custom site — one <item> per affected
  // component, `<h3>Status: ACTIVE</h3>`, `<p>Severity: outage</p>`, state
  // repeated as <category> tags) and Statuspage's own RSS
  // (status.openrouter.ai/incidents.rss — `<strong>RESOLVED</strong>` at the
  // top of the description like its Atom, scheme-less links).
  const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) ?? [];
  for (const it of items) {
    const title = decodeEntities(tag(it, 'title') ?? '').replace(/<[^>]+>/g, '').trim();
    const pub = tag(it, 'pubDate') ?? '';
    const ms = Date.parse(pub);
    const updatedAt = Number.isNaN(ms) ? pub : new Date(ms).toISOString();
    const rawLink = tag(it, 'link');
    const link = rawLink ? (/^https?:\/\//i.test(rawLink) ? rawLink : `https://${rawLink}`) : null;
    const desc = decodeEntities(tag(it, 'description') ?? '');
    const status =
      /Status:\s*([A-Za-z_ -]{1,40}?)\s*</i.exec(desc)?.[1]?.trim()
      ?? /<strong>\s*([^<]{1,40}?)\s*<\/strong>/i.exec(desc)?.[1]?.trim()
      ?? 'Unknown';
    const severity = /Severity:\s*([A-Za-z_ -]{1,40}?)\s*</i.exec(desc)?.[1]?.trim().toLowerCase();
    const cats = [...it.matchAll(/<category>([^<]+)<\/category>/gi)].map((m) => m[1].trim().toLowerCase());
    const open = cats.includes('resolved') ? false : cats.includes('active') ? true : !RESOLVED.test(status);
    out.push({ title, status: status.charAt(0).toUpperCase() + status.slice(1).toLowerCase(), updatedAt, link, open, severity });
  }
  return out;
}

/**
 * Parse a Datadog Status Page's `config.json` (status.openrouter.ai,
 * captured 2026-09-13). Incidents newest first, each with a `timeline` of
 * updates newest first; every update names the components it touched and
 * the state it left them in, so severity comes from the vendor's own
 * component light rather than from words in the title.
 *
 * `base` is the human page — incident links are `${base}/incidents/${id}`
 * on the custom domain, which the config does not know about (its
 * `pageUrl` is the datadoghq.com one).
 */
export function parseDatadogConfig(json: string, base: string): StatusIncident[] {
  let cfg: any;
  try { cfg = JSON.parse(json); } catch { return []; }
  const list: any[] = Array.isArray(cfg?.incidents) ? cfg.incidents : [];
  const root = base.replace(/\/+$/, '');
  return list.map((i) => {
    const latest = Array.isArray(i.timeline) && i.timeline.length > 0 ? i.timeline[0] : null;
    const rawStatus = String(latest?.status ?? i.currentStatus ?? 'unknown');
    const status = rawStatus.charAt(0).toUpperCase() + rawStatus.slice(1).toLowerCase();
    const open = i.resolved === false || (i.resolved == null && !RESOLVED.test(rawStatus));
    const affected: any[] = Array.isArray(latest?.componentsAffected) ? latest.componentsAffected : Array.isArray(i.componentsAffected) ? i.componentsAffected : [];
    const severity = worstComponentSeverity(affected.map((c) => String(c?.status ?? '')));
    return {
      title: String(i.title ?? '').trim(),
      status,
      updatedAt: String(i.lastModifiedAt ?? latest?.createdAt ?? i.publishedDate ?? ''),
      link: i.id ? `${root}/incidents/${i.id}` : null,
      open,
      ...(severity ? { severity } : {}),
    };
  });
}

/**
 * Datadog component states, worst first. `operational` and
 * `under_maintenance` are not incidents; anything else is a light we pass
 * through as the incident's severity word for `inferIndicator`.
 */
const DD_COMPONENT_RANK = ['major_outage', 'partial_outage', 'degraded'];

function worstComponentSeverity(states: string[]): string | undefined {
  for (const s of DD_COMPONENT_RANK) if (states.includes(s)) return s === 'degraded' ? 'degraded' : 'outage';
  return undefined;
}

/** Every leaf component in a Datadog config, groups flattened. */
export function datadogComponents(json: string): { name: string; status: string }[] {
  let cfg: any;
  try { cfg = JSON.parse(json); } catch { return []; }
  const out: { name: string; status: string }[] = [];
  const walk = (list: any[]) => {
    for (const c of list) {
      if (Array.isArray(c?.components)) walk(c.components);
      else if (c?.name) out.push({ name: String(c.name), status: String(c.status ?? 'unknown') });
    }
  };
  walk(Array.isArray(cfg?.components) ? cfg.components : []);
  return out;
}

const GEMINI_PRODUCT_RE = /\b(?:gemini|vertex\s*ai|generative\s*language|ai\s*studio)\b/i;

function isGeminiIncident(i: any): boolean {
  const products: any[] = Array.isArray(i?.affected_products) ? i.affected_products : [];
  if (products.some((p) => GEMINI_PRODUCT_RE.test(String(p?.title ?? '')))) return true;
  return GEMINI_PRODUCT_RE.test(String(i?.external_desc ?? ''));
}

function googleIncidentSeverity(i: any): string | undefined {
  const impact = String(i?.status_impact ?? '').toUpperCase();
  const sev = String(i?.severity ?? '').toLowerCase();
  if (impact === 'SERVICE_OUTAGE' || sev === 'high') return 'outage';
  if (impact === 'SERVICE_DISRUPTION' || sev === 'medium') return 'degraded';
  return undefined;
}

/**
 * Parse Google Cloud Service Health's `/incidents.json`, keeping only
 * incidents touching Gemini / Vertex AI / Generative Language.
 */
export function parseGoogleCloudIncidents(json: string, base: string): StatusIncident[] {
  let list: unknown;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const root = base.replace(/\/+$/, '');
  const out: StatusIncident[] = [];
  for (const i of list) {
    if (!i || typeof i !== 'object' || !isGeminiIncident(i)) continue;
    const rawStatus = String(i.most_recent_update?.status ?? (i.end ? 'AVAILABLE' : 'SERVICE_DISRUPTION'));
    const open = !i.end && !/^(?:AVAILABLE|RESOLVED)$/i.test(rawStatus);
    const status = open ? rawStatus.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : 'Resolved';
    const severity = googleIncidentSeverity(i);
    const uri = typeof i.uri === 'string' && i.uri ? i.uri.replace(/^\/+/, '') : null;
    out.push({
      title: String(i.external_desc ?? '').trim(),
      status,
      updatedAt: String(i.modified ?? i.most_recent_update?.when ?? i.begin ?? ''),
      link: uri ? `${root}/${uri}` : null,
      open,
      ...(severity ? { severity } : {}),
    });
  }
  return out;
}

/** Roll open incidents up to one light. Titles decide minor vs major. */
export function inferIndicator(incidents: StatusIncident[]): { indicator: StatusIndicator; description: string } {
  const open = incidents.filter((i) => i.open);
  if (open.length === 0) return { indicator: 'none', description: 'No open incidents' };
  const major = open.some((i) => i.severity ? /outage|major|critical/.test(i.severity) : MAJOR_WORDS.test(i.title));
  const lead = open[0];
  const more = open.length > 1 ? ` (+${open.length - 1} more)` : '';
  return { indicator: major ? 'major' : 'minor', description: `${lead.status}: ${lead.title}${more}` };
}

// ------------------------------------------------------------------ polling

type PollBase = { targetId: string; timestamp: string; incidents: StatusIncident[] };

function countProbeModels(body: string): number | null {
  try {
    const j = JSON.parse(body);
    const list = Array.isArray(j?.data)
      ? j.data
      : Array.isArray(j?.models)
        ? j.models
        : Array.isArray(j)
          ? j
          : null;
    return list ? list.length : null;
  } catch {
    return null;
  }
}

function formatProbeDetail(status: number, latencyMs: number, models: number | null, slow: boolean): string {
  return [
    `HTTP ${status} in ${latencyMs}ms`,
    models !== null ? `${models} model${models === 1 ? '' : 's'} listed` : null,
    slow ? 'slow' : null,
  ].filter(Boolean).join(' · ');
}

async function evaluateHttpProbe(
  base: PollBase,
  target: StatusTarget,
  pathname: string,
  res: FetchResponse,
  latencyMs: number,
): Promise<StatusPoll> {
  const ok = (target.expect ?? [200]).includes(res.status);
  if (!ok) {
    await res.body?.cancel?.().catch(() => {});
    const indicator: StatusIndicator = res.status === 429 ? 'minor' : 'major';
    return { ...base, indicator, description: `GET ${pathname} → HTTP ${res.status} in ${latencyMs}ms`, httpStatus: res.status, latencyMs };
  }
  // A model list with nothing in it is a gateway with nothing behind it.
  const models = countProbeModels(await readCappedText(res));
  const slow = latencyMs > PROBE_SLOW_MS;
  const indicator: StatusIndicator = models === 0 ? 'major' : slow ? 'minor' : 'none';
  const detail = formatProbeDetail(res.status, latencyMs, models, slow);
  return { ...base, indicator, description: `GET ${pathname} → ${detail}`, httpStatus: res.status, latencyMs };
}

function inferDatadogComponentAlert(body: string): { indicator: StatusIndicator; description: string } | null {
  const lit = datadogComponents(body).filter((c) => c.status !== 'operational' && c.status !== 'under_maintenance');
  if (lit.length === 0) return null;
  const sev = worstComponentSeverity(lit.map((c) => c.status));
  const more = lit.length > 1 ? ` (+${lit.length - 1} more)` : '';
  return {
    indicator: sev === 'outage' ? 'major' : 'minor',
    description: `${lit[0].status.replace(/_/g, ' ')}: ${lit[0].name}${more}`,
  };
}

function evaluateDatadogResponse(
  base: PollBase,
  target: StatusTarget,
  body: string,
  httpStatus: number,
  latencyMs: number,
): StatusPoll {
  if (!/^\s*\{/.test(body)) {
    return { ...base, indicator: 'unknown', description: 'Response is not a Datadog status config', httpStatus, latencyMs };
  }
  const incidents = parseDatadogConfig(body, target.url).slice(0, 20);
  const inferred = inferIndicator(incidents);
  // A component the vendor has marked down with no incident written up
  // yet is still a light worth showing.
  const resolved = inferred.indicator === 'none'
    ? (inferDatadogComponentAlert(body) ?? inferred)
    : inferred;
  return { ...base, ...resolved, incidents, httpStatus, latencyMs };
}

function evaluateFeedResponse(
  base: PollBase,
  body: string,
  httpStatus: number,
  latencyMs: number,
): StatusPoll {
  if (!/<(?:feed|rss)[\s>]/i.test(body)) {
    return { ...base, indicator: 'unknown', description: 'Response is not an Atom or RSS feed', httpStatus, latencyMs };
  }
  const incidents = parseStatuspageFeed(body).slice(0, 20);
  const { indicator, description } = inferIndicator(incidents);
  return { ...base, indicator, description, incidents, httpStatus, latencyMs };
}

function evaluateGoogleCloudResponse(
  base: PollBase,
  target: StatusTarget,
  body: string,
  httpStatus: number,
  latencyMs: number,
): StatusPoll {
  if (!/^\s*\[/.test(body)) {
    return { ...base, indicator: 'unknown', description: 'Response is not a Google Cloud incidents list', httpStatus, latencyMs };
  }
  const incidents = parseGoogleCloudIncidents(body, target.url).slice(0, 20);
  const { indicator, description } = inferIndicator(incidents);
  return { ...base, indicator, description, incidents, httpStatus, latencyMs };
}

async function evaluatePollResponse(
  base: PollBase,
  target: StatusTarget,
  pathname: string,
  res: FetchResponse,
  latencyMs: number,
): Promise<StatusPoll> {
  if (target.kind === 'http-probe') {
    return evaluateHttpProbe(base, target, pathname, res, latencyMs);
  }
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel?.().catch(() => {});
    return { ...base, indicator: 'unreachable', description: `HTTP ${res.status}`, httpStatus: res.status, latencyMs };
  }
  const body = await readCappedText(res);
  if (target.kind === 'datadog-config') {
    return evaluateDatadogResponse(base, target, body, res.status, latencyMs);
  }
  if (target.kind === 'google-cloud-incidents') {
    return evaluateGoogleCloudResponse(base, target, body, res.status, latencyMs);
  }
  return evaluateFeedResponse(base, body, res.status, latencyMs);
}

function describePollError(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === 'AbortError') {
    return `timeout after ${timeoutMs}ms`;
  }
  return String(err instanceof Error ? err.message : err).slice(0, 200);
}

export async function pollStatusTarget(
  target: StatusTarget,
  opts: { fetchImpl?: Fetcher; timeoutMs?: number; now?: Date } = {},
): Promise<StatusPoll> {
  const fetchImpl: Fetcher = opts.fetchImpl ?? (globalThis.fetch as unknown as Fetcher);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const timestamp = (opts.now ?? new Date()).toISOString();
  const base: PollBase = { targetId: target.id, timestamp, incidents: [] };

  const validated = validateStatusTargetUrl(target.feed);
  if (!validated.url) {
    return { ...base, indicator: 'unreachable', description: validated.error, httpStatus: null, latencyMs: null };
  }
  const u = validated.url;

  const robots = await robotsFor(u.origin, u.host, fetchImpl, timeoutMs);
  if (robots !== null && !robotsAllows(robots, u.pathname)) {
    return { ...base, indicator: 'blocked_by_robots', description: `robots.txt disallows ${u.pathname}`, httpStatus: null, latencyMs: null };
  }

  const t0 = Date.now();
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(target.feed, { signal: ctl.signal, headers: UA, redirect: 'manual' });
    return await evaluatePollResponse(base, target, u.pathname, res, Date.now() - t0);
  } catch (err) {
    return { ...base, indicator: 'unreachable', description: describePollError(err, timeoutMs), httpStatus: null, latencyMs: Date.now() - t0 };
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------- storage

export function recordStatusPoll(db: Database.Database, p: StatusPoll): void {
  db.prepare(`
    INSERT INTO status_polls (timestamp, target_id, indicator, description, http_status, latency_ms, incidents_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(p.timestamp, p.targetId, p.indicator, p.description, p.httpStatus, p.latencyMs, JSON.stringify(p.incidents));
}

export interface StatusCurrent extends StatusTarget {
  poll: StatusPoll | null;
  /** When the current indicator began — the oldest consecutive poll with it. */
  since: string | null;
}

export function getStatusTargets(db: Database.Database): StatusTarget[] {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(STATUS_TARGETS_SETTING) as { value: string } | undefined;
  return resolveStatusTargets(row?.value ?? null);
}

export function getStatusCurrent(db: Database.Database): StatusCurrent[] {
  const latest = db.prepare(`
    SELECT timestamp, target_id, indicator, description, http_status, latency_ms, incidents_json
      FROM status_polls WHERE target_id = ? ORDER BY timestamp DESC LIMIT 1
  `);
  // First poll of the current run of this indicator.
  const since = db.prepare(`
    SELECT MIN(timestamp) AS since FROM status_polls
     WHERE target_id = ? AND timestamp > COALESCE(
       (SELECT MAX(timestamp) FROM status_polls WHERE target_id = ? AND indicator != ?), '')
  `);
  return getStatusTargets(db).map((t) => {
    const r = latest.get(t.id) as any;
    if (!r) return { ...t, poll: null, since: null };
    const poll: StatusPoll = {
      targetId: t.id, timestamp: r.timestamp, indicator: r.indicator, description: r.description,
      httpStatus: r.http_status, latencyMs: r.latency_ms,
      incidents: (() => { try { return JSON.parse(r.incidents_json ?? '[]'); } catch { return []; } })(),
    };
    const s = since.get(t.id, t.id, r.indicator) as { since: string | null };
    return { ...t, poll, since: s?.since ?? r.timestamp };
  }).sort((a, b) => INDICATOR_RANK[b.poll?.indicator ?? 'unknown'] - INDICATOR_RANK[a.poll?.indicator ?? 'unknown']);
}

export function getStatusHistory(db: Database.Database, targetId: string, hours: number) {
  const clamped = Math.max(1, Math.min(hours, 24 * 28));
  const cutoff = new Date(Date.now() - clamped * 3_600_000).toISOString();
  return db.prepare(`
    SELECT timestamp, indicator, description, http_status, latency_ms
      FROM status_polls
     WHERE target_id = ? AND timestamp >= ?
     ORDER BY timestamp
  `).all(targetId, cutoff);
}

/** Raw polls older than 28 days fold into one row per hour: the worst light. */
export function rollupStatusPolls(db: Database.Database, keepDays = 28): number {
  const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
  return db.transaction(() => {
    db.prepare(`
      INSERT OR REPLACE INTO status_polls_hourly (hour, target_id, worst_indicator, polls, unreachable)
      SELECT substr(timestamp, 1, 13) AS hour, target_id,
             CASE MAX(CASE indicator WHEN 'major' THEN 3 WHEN 'minor' THEN 2 WHEN 'unreachable' THEN 2 WHEN 'none' THEN 0 ELSE 1 END)
               WHEN 3 THEN 'major' WHEN 2 THEN 'minor' WHEN 0 THEN 'none' ELSE 'unknown' END,
             COUNT(*),
             SUM(CASE WHEN indicator = 'unreachable' THEN 1 ELSE 0 END)
        FROM status_polls WHERE timestamp < ? GROUP BY hour, target_id
    `).run(cutoff);
    return db.prepare('DELETE FROM status_polls WHERE timestamp < ?').run(cutoff).changes;
  })();
}

/** One worker tick: poll every target, record each. Never throws. */
export async function pollAllStatusTargets(db: Database.Database, opts: { fetchImpl?: Fetcher } = {}): Promise<StatusPoll[]> {
  const targets = getStatusTargets(db);
  const settled = await Promise.allSettled(targets.map((t) => pollStatusTarget(t, opts)));
  const polls: StatusPoll[] = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    polls.push(r.value);
    try { recordStatusPoll(db, r.value); } catch { /* one bad row must not stop the tick */ }
  }
  return polls;
}
