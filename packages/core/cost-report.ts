/**
 * One month of spend, itemised for an expense claim (ticket 4009).
 *
 * Everything here is already in our database or settings; this assembles a
 * calendar month of it in the reader's own time zone and says, line by
 * line, where each number comes from — because "where does this figure come
 * from" is the question an approver asks, and the answer differs per line:
 *
 *   stated    a provider told us what it charged (observed_cost_usd, a
 *             card-charge snapshot)
 *   priced    tokens x our price ledger as of the day they were spent
 *   measured  sampled watts x hours x the node's $/kWh
 *   flat      a monthly amount someone configured (a plan, an ISP bill)
 *
 * Two things are deliberately NOT in the total, and are listed as memo
 * lines instead so the reader can see them and why:
 *
 *   - Claude Code usage while a Claude subscription is detected. The plan is
 *     the charge; pricing its tokens at API rates as well would bill the same
 *     work twice. Shown at its API-equivalent value.
 *   - Models we serve ourselves. What they cost is the electricity, which is
 *     already a measured line; their market value is shown for comparison.
 *
 * Amounts are USD throughout — every source is — and the report carries the
 * one conversion rate a renderer applies, with its date and source, so a
 * filed copy says exactly how its figures were converted.
 */
import type Database from 'better-sqlite3';
import { costForUsage } from './pricing';
import { ensurePricingHydrated } from './pricing-sync';
import { rollupTarget } from './project-rollup';
import { nodeEconKey, parseExcludedHosts, kwhRateForHost, DEFAULT_ISP_COST_MONTHLY } from './mesh-econ';
import { integrable, readEnergyAttribution, type EnergyAttribution, type EnergyHost } from './energy-attribution';
import { MEASURED_COVERAGE } from './energy-counters';
import { readPayload, storePayload } from './precomputed';

export type CostBasis = 'stated' | 'priced' | 'measured' | 'flat';
export type CostCategory = 'model-api' | 'subscription' | 'extra-usage' | 'electricity' | 'connectivity';
export type ReportEnergyGrade = 'B' | 'C' | 'D';

export const ENERGY_GRADE_LABEL: Record<ReportEnergyGrade, string> = {
  B: 'grade B (RAPL/NVML counters)',
  C: 'grade C (integrated watts samples)',
  D: 'grade D (throughput constants / unsampled)',
};

const ENERGY_GRADE_RANK: Record<ReportEnergyGrade, number> = { B: 3, C: 2, D: 1 };

/** Lowest fidelity grade present across mixed inputs (D < C < B), or undefined if none. */
export function lowestEnergyGrade(grades: Iterable<ReportEnergyGrade>): ReportEnergyGrade | undefined {
  let lowest: ReportEnergyGrade | undefined;
  for (const g of grades) {
    if (!lowest || ENERGY_GRADE_RANK[g] < ENERGY_GRADE_RANK[lowest]) lowest = g;
  }
  return lowest;
}

export const CATEGORY_LABEL: Record<CostCategory, string> = {
  'model-api': 'Model API usage',
  subscription: 'Subscriptions',
  'extra-usage': 'Extra usage',
  electricity: 'Electricity (self-hosted)',
  connectivity: 'Connectivity (ISP / hosting)',
};

export interface CostLine {
  category: CostCategory;
  item: string;
  detail: string;
  basis: CostBasis;
  usd: number;
  /** Energy measurement fidelity for electricity lines (ticket 4013). */
  energyGrade?: ReportEnergyGrade;
}

/** Shown for context, never added to the total. */
export interface MemoLine {
  item: string;
  detail: string;
  usd: number;
}

export interface ReportCurrency {
  /** The currency a renderer shows; USD when no rate could be had. */
  code: string;
  /** Units of `code` per US dollar. 1 for USD. */
  rate: number;
  /** The day the rate is for (YYYY-MM-DD), or null for USD. */
  rateDate: string | null;
  source: string | null;
  /** Set when the reader asked for another currency and we could not convert. */
  fallbackReason?: string;
}

export interface MonthlyCostReport {
  $schema: 'unfirehose-cost-report/1';
  /** YYYY-MM, in `timeZone`. */
  month: string;
  timeZone: string;
  /** UTC instants bounding the local month, [start, end). */
  periodStart: string;
  periodEnd: string;
  /** False while the month is still running: figures are month to date. */
  closed: boolean;
  generatedAt: string;
  currency: ReportCurrency;
  lines: CostLine[];
  memo: MemoLine[];
  byCategory: { category: CostCategory; label: string; usd: number }[];
  byProject: { project: string; usd: number }[];
  byModel: { model: string; usd: number; tokens: number; basis: CostBasis }[];
  /**
   * Measured electricity our own sessions on each node explain, by project
   * (ticket 4004). Already inside the electricity lines and the total; this
   * says which client it served. Absent from reports filed before it.
   */
  electricityByProject?: { project: string; usd: number }[];
  /**
   * Lowest energy grade present across this report's energy inputs (ticket 4013):
   * B from cumulative counters, C from integrated watts samples, D when self-hosted
   * usage has no sampled power. Omitted when the report carries no energy figures.
   */
  energyGrade?: ReportEnergyGrade;
  totalUSD: number;
  notes: string[];
}

export interface CostReportInputs {
  /** 'YYYY-MM'. */
  month: string;
  /** IANA zone the month is read in. */
  timeZone: string;
  /** Every settings row, as getAllSettings returns them. */
  settings: Record<string, string>;
  /**
   * A detected Claude subscription: its name and monthly price. Null when
   * none is configured; Claude Code usage is then priced like any API call.
   */
  claudePlan: { name: string; monthlyUSD: number } | null;
  /** Repo names from the folded project list, for folding scratch dirs onto repos. */
  repoNames?: Iterable<string>;
  /** Project name → the display name a reader knows it by. */
  displayNames?: Map<string, string>;
  currency?: ReportCurrency;
  now?: number;
}

const USD: ReportCurrency = { code: 'USD', rate: 1, rateDate: null, source: null };

// ── Time ──────────────────────────────────────────────────────────────────────

/** Minutes east of UTC that `tz` reads at `instant`. */
function zoneOffsetMinutes(instant: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(instant / 1000) * 1000) / 60_000);
}

/** The UTC instant of local midnight on the first of a month in `tz`. */
export function zonedMonthStart(year: number, month1: number, tz: string): number {
  const guess = Date.UTC(year, month1 - 1, 1);
  // Twice: the offset at the guess can differ from the offset at the answer
  // when a DST change falls between them.
  let t = guess - zoneOffsetMinutes(guess, tz) * 60_000;
  t = guess - zoneOffsetMinutes(t, tz) * 60_000;
  return t;
}

export function isValidMonth(month: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  return !!m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 2000 && +m[1] <= 9999;
}

export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** [start, end) of a local calendar month, as UTC epoch ms. */
export function monthBounds(month: string, tz: string): { start: number; end: number } {
  const [y, m] = month.split('-').map(Number);
  const next = m === 12 ? [y + 1, 1] : [y, m + 1];
  return { start: zonedMonthStart(y, m, tz), end: zonedMonthStart(next[0], next[1], tz) };
}

/** The month before the one `now` falls in, in `tz`: what a claim is usually for. */
export function previousMonth(tz: string, now = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(new Date(now));
  let y = Number(parts.find((p) => p.type === 'year')!.value);
  let m = Number(parts.find((p) => p.type === 'month')!.value) - 1;
  if (m === 0) { m = 12; y -= 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

const sqliteTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const parseSqliteTime = (s: string) => Date.parse(s.replace(' ', 'T') + 'Z');

// ── Model usage ───────────────────────────────────────────────────────────────

interface UsageGroup {
  day: string; model: string; provider: string | null; endpoint: string | null;
  harness: string; project: string; projectDisplay: string;
  input: number; output: number; cacheRead: number; cacheWrite: number;
  observed: number | null; messages: number;
}

function readUsage(db: Database.Database, from: string, to: string): UsageGroup[] {
  // One row per (UTC day, model, route, harness, project, stated-or-not), so
  // each day books at the price in force that day and a provider's stated
  // figure is never blended with an estimate of the same model.
  return db.prepare(`
    SELECT substr(m.timestamp, 1, 10) AS day, m.model, m.provider, m.endpoint,
           COALESCE(s.harness, 'claude-code') AS harness,
           COALESCE(p.name, '(no project)') AS project,
           COALESCE(p.display_name, p.name, '(no project)') AS projectDisplay,
           SUM(COALESCE(m.input_tokens, 0)) AS input,
           SUM(COALESCE(m.output_tokens, 0)) AS output,
           SUM(COALESCE(m.cache_read_tokens, 0)) AS cacheRead,
           SUM(COALESCE(m.cache_creation_tokens, 0)) AS cacheWrite,
           SUM(m.observed_cost_usd) AS observed,
           COUNT(*) AS messages
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      LEFT JOIN projects p ON p.id = s.project_id
     WHERE m.timestamp >= ? AND m.timestamp < ?
       AND m.model IS NOT NULL AND m.model != '<synthetic>'
     GROUP BY day, m.model, m.provider, m.endpoint, harness, project, projectDisplay, (m.observed_cost_usd IS NOT NULL)
  `).all(from, to) as UsageGroup[];
}

const isClaudeCode = (harness: string) => harness === 'claude-code';
const isAnthropicModel = (model: string, provider: string | null) =>
  provider === 'anthropic' || (!provider && /^claude/i.test(model));

// ── Electricity ───────────────────────────────────────────────────────────────

interface NodeEnergy { kwh: number; sampledHours: number }

/** kWh per host over [from, to), from both snapshot tiers. Gaps over 5 min count as unsampled. */
function readEnergy(db: Database.Database, from: number, to: number): Map<string, NodeEnergy> {
  const out = new Map<string, NodeEnergy>();
  const add = (host: string, kwh: number, hours: number) => {
    const e = out.get(host) ?? { kwh: 0, sampledHours: 0 };
    e.kwh += kwh; e.sampledHours += hours;
    out.set(host, e);
  };

  const raw = db.prepare(`
    SELECT hostname, timestamp, COALESCE(power_watts, 0) + COALESCE(gpu_power_watts, 0) AS watts
      FROM mesh_snapshots
     WHERE timestamp >= ? AND timestamp < ?
     ORDER BY hostname, timestamp
  `).all(sqliteTime(from), sqliteTime(to)) as { hostname: string; timestamp: string; watts: number }[];
  let prev: { host: string; ts: number; w: number } | null = null;
  for (const r of raw) {
    const ts = parseSqliteTime(r.timestamp);
    if (prev && prev.host === r.hostname) {
      // The gap rule our energy attribution integrates by, so its buckets
      // and this line are one integral (energy-attribution.ts).
      if (integrable(ts - prev.ts)) {
        const dtH = (ts - prev.ts) / 3_600_000;
        add(r.hostname, (prev.w / 1000) * dtH, dtH);
      }
    }
    prev = { host: r.hostname, ts, w: r.watts };
  }

  // Past 28 days the 15 s rows are folded into 15-minute means. A bucket of
  // sixty samples is a full quarter hour; fewer is that share of one.
  const cold = db.prepare(`
    SELECT hostname, COALESCE(power_watts, 0) + COALESCE(gpu_power_watts, 0) AS watts, sample_count
      FROM mesh_snapshots_15m
     WHERE timestamp >= ? AND timestamp < ?
  `).all(sqliteTime(from), sqliteTime(to)) as { hostname: string; watts: number; sample_count: number }[];
  for (const r of cold) {
    const hours = 0.25 * Math.min(1, (r.sample_count ?? 0) / 60);
    add(r.hostname, (r.watts / 1000) * hours, hours);
  }
  return out;
}

interface Econ { ispCostMonthly?: number; electricityCostKwh?: number; provider?: string; location?: string; notes?: string }

function econFor(settings: Record<string, string>, host: string): Econ | null {
  const raw = settings[nodeEconKey(host)];
  if (!raw) return null;
  try { return JSON.parse(raw) as Econ; } catch { return null; }
}

// ── Builder ───────────────────────────────────────────────────────────────────

type ProjectLabeler = (name: string, display: string) => string;

function makeProjectLabeler(inp: CostReportInputs): ProjectLabeler {
  const repoNames = inp.repoNames ? new Set(inp.repoNames) : null;
  // Folded onto its repo where the folded list knows one; otherwise kept
  // under its own name — a claim must still add up when a workspace was
  // never folded.
  return (name: string, display: string) => {
    const folded = repoNames && !repoNames.has(name) ? rollupTarget(name, repoNames) : null;
    if (folded) return inp.displayNames?.get(folded) ?? folded;
    return inp.displayNames?.get(name) ?? display;
  };
}

interface ModelUsageSummary {
  lines: CostLine[];
  memo: MemoLine[];
  byProject: Map<string, number>;
  byModel: Map<string, { usd: number; tokens: number; basis: CostBasis }>;
  selfHostedTokens: number;
}

function collectModelUsage(
  db: Database.Database,
  from: string,
  to: string,
  claudePlan: CostReportInputs['claudePlan'],
  projectLabel: ProjectLabeler,
): ModelUsageSummary {
  const lines: CostLine[] = [];
  const memo: MemoLine[] = [];
  const byProject = new Map<string, number>();
  const byModel = new Map<string, { usd: number; tokens: number; basis: CostBasis }>();
  const modelLines = new Map<string, { model: string; basis: CostBasis; usd: number; tokens: number; messages: number }>();
  let coveredUSD = 0, coveredTokens = 0;
  let selfHostedUSD = 0, selfHostedTokens = 0;

  for (const g of readUsage(db, from, to)) {
    const tokens = g.input + g.output + g.cacheRead + g.cacheWrite;
    const c = costForUsage({
      model: g.model, input: g.input, output: g.output, cacheRead: g.cacheRead, cacheWrite: g.cacheWrite,
      provider: g.provider, endpoint: g.endpoint, at: g.day, observedUSD: g.observed,
    });
    if (c.selfHosted) { selfHostedUSD += c.total; selfHostedTokens += tokens; continue; }
    if (g.observed == null && claudePlan && isClaudeCode(g.harness) && isAnthropicModel(g.model, g.provider)) {
      coveredUSD += c.total; coveredTokens += tokens;
      continue;
    }
    const basis: CostBasis = g.observed != null ? 'stated' : 'priced';
    const key = `${g.model}\0${basis}`;
    const ml = modelLines.get(key) ?? { model: g.model, basis, usd: 0, tokens: 0, messages: 0 };
    ml.usd += c.total; ml.tokens += tokens; ml.messages += g.messages;
    modelLines.set(key, ml);
    const project = projectLabel(g.project, g.projectDisplay);
    byProject.set(project, (byProject.get(project) ?? 0) + c.total);
    const bm = byModel.get(g.model) ?? { usd: 0, tokens: 0, basis };
    bm.usd += c.total; bm.tokens += tokens;
    if (basis === 'stated') bm.basis = 'stated';
    byModel.set(g.model, bm);
  }

  for (const ml of [...modelLines.values()].sort((a, b) => b.usd - a.usd)) {
    lines.push({
      category: 'model-api', item: ml.model, basis: ml.basis, usd: ml.usd,
      detail: `${(ml.tokens / 1e6).toFixed(2)}M tokens over ${ml.messages} messages${ml.basis === 'stated' ? ', as charged by the provider' : ', at the ledger price on each day'}`,
    });
  }
  if (coveredTokens > 0) {
    memo.push({
      item: `Claude Code usage covered by ${claudePlan!.name}`,
      detail: `${(coveredTokens / 1e6).toFixed(2)}M tokens; API-equivalent value, not charged — the subscription line is the charge`,
      usd: coveredUSD,
    });
  }
  if (selfHostedTokens > 0) {
    memo.push({
      item: 'Self-hosted models, market value',
      detail: `${(selfHostedTokens / 1e6).toFixed(2)}M tokens; what the same work would cost to buy. Their cost is the electricity line`,
      usd: selfHostedUSD,
    });
  }
  return { lines, memo, byProject, byModel, selfHostedTokens };
}

function collectExtraUsageLine(settings: Record<string, string>, start: number, end: number): CostLine | null {
  // Extra usage: the last card-charge snapshot, when the billing period it
  // describes ends inside this month (or, for the running month, has not ended).
  const spent = parseFloat(String(settings.extra_usage_spent ?? '').replace(/[^0-9.]/g, ''));
  const updatedAt = Date.parse(settings.extra_usage_updated_at ?? '');
  if (!Number.isFinite(spent) || spent <= 0 || !Number.isFinite(updatedAt)) return null;
  if (updatedAt < start || updatedAt >= end + 7 * 86400_000) return null;
  const reset = settings.extra_usage_reset_date ? `, period resetting ${settings.extra_usage_reset_date}` : '';
  return {
    category: 'extra-usage', item: 'Claude extra usage', basis: 'stated', usd: spent,
    detail: `card charges as last read from claude.ai on ${new Date(updatedAt).toISOString().slice(0, 10)}${reset}`,
  };
}

function gradeForHost(e: NodeEnergy, hs: EnergyHost | undefined): ReportEnergyGrade {
  if (!(e.sampledHours > 0)) return 'D';
  if (hs && hs.grade === 'B' && hs.sampledHours / e.sampledHours >= MEASURED_COVERAGE) return 'B';
  return 'C';
}

function applyHostSplit(
  host: string,
  e: NodeEnergy,
  rate: number,
  hs: EnergyHost | undefined,
  groups: EnergyAttribution['groups'],
  projectLabel: ProjectLabeler,
  electricityByProject: Map<string, number>,
): string {
  if (!hs || !(hs.totalKwh > 0)) return '';
  const share = (kwh: number) => (kwh / hs.totalKwh) * e.kwh;
  for (const g of groups) {
    if (g.hostname !== host || !(g.kwh > 0)) continue;
    const project = projectLabel(g.projectName, g.project);
    electricityByProject.set(project, (electricityByProject.get(project) ?? 0) + share(g.kwh) * rate);
  }
  return `: ${share(hs.standingKwh).toFixed(1)} standing (idle ~${Math.round(hs.idleWatts ?? 0)} W), `
    + `${share(hs.attributedKwh).toFixed(1)} serving our sessions, ${share(hs.unattributedKwh).toFixed(1)} other work`;
}

function recordHostConnection(
  host: string,
  econ: Econ,
  connections: Map<string, { label: string; usd: number; hosts: string[] }>,
): void {
  // Machines behind one connection share one bill. A connection is the
  // provider, place and ISP a node's saved economics name; nodes that
  // agree on all three and on the price are one line, not one each.
  const isp = econ.ispCostMonthly ?? DEFAULT_ISP_COST_MONTHLY;
  if (!(isp > 0)) return;
  const key = [econ.provider ?? '', econ.location ?? '', econ.notes ?? '', isp].join('\0');
  const conn = connections.get(key) ?? {
    label: [econ.provider, econ.location, econ.notes].filter(Boolean).join(' · ') || host,
    usd: isp, hosts: [],
  };
  conn.hosts.push(host);
  connections.set(key, conn);
}

interface FleetSummary {
  lines: CostLine[];
  electricityByProject: Map<string, number>;
  electricityGrades: ReportEnergyGrade[];
  unconfigured: number;
}

function collectFleetLines(
  db: Database.Database,
  start: number,
  until: number,
  settings: Record<string, string>,
  projectLabel: ProjectLabeler,
): FleetSummary {
  const excluded = parseExcludedHosts(settings);
  const hoursInPeriod = (until - start) / 3_600_000;
  const energy = readEnergy(db, start, until);
  // How each node's measured kWh divides (ticket 4004): its standing draw,
  // what our own messages on it explain, and other work. Shares of what the
  // attribution tables saw, applied to this line's own integral, so the
  // line and the total are what they were before the split existed.
  const split = readEnergyAttribution(db, { from: start, to: until, settings });
  const splitByHost = new Map(split.hosts.map((h) => [h.hostname, h]));
  const lines: CostLine[] = [];
  const electricityByProject = new Map<string, number>();
  const electricityGrades: ReportEnergyGrade[] = [];
  const connections = new Map<string, { label: string; usd: number; hosts: string[] }>();
  let unconfigured = 0;

  for (const [host, e] of [...energy].sort(([a], [b]) => a.localeCompare(b))) {
    if (excluded.has(host)) continue;
    const econ = econFor(settings, host);
    const rate = kwhRateForHost(settings, host);
    const cover = hoursInPeriod > 0 ? Math.min(100, (e.sampledHours / hoursInPeriod) * 100) : 0;
    const hs = splitByHost.get(host);
    const energyGrade = gradeForHost(e, hs);
    electricityGrades.push(energyGrade);
    const splitDetail = applyHostSplit(host, e, rate, hs, split.groups, projectLabel, electricityByProject);
    lines.push({
      category: 'electricity', item: host, basis: 'measured', usd: e.kwh * rate, energyGrade,
      detail: `${e.kwh.toFixed(1)} kWh at $${rate.toFixed(3)}/kWh${splitDetail}; sampled ${cover.toFixed(0)}% of the period; grade ${energyGrade}`,
    });
    if (!econ) { unconfigured++; continue; }
    recordHostConnection(host, econ, connections);
  }
  for (const c of connections.values()) {
    lines.push({
      category: 'connectivity', item: c.label, basis: 'flat', usd: c.usd,
      detail: `monthly bill shared by ${c.hosts.join(', ')}`,
    });
  }
  return { lines, electricityByProject, electricityGrades, unconfigured };
}

function summarizeCategories(lines: CostLine[]): { category: CostCategory; label: string; usd: number }[] {
  return (Object.keys(CATEGORY_LABEL) as CostCategory[])
    .map((category) => ({
      category,
      label: CATEGORY_LABEL[category],
      usd: round2Exact(lines.filter((l) => l.category === category).reduce((a, l) => a + l.usd, 0)),
    }))
    .filter((c) => c.usd > 0);
}

export function buildMonthlyCostReport(db: Database.Database, inp: CostReportInputs): MonthlyCostReport {
  if (!isValidMonth(inp.month)) throw new Error(`not a month: ${inp.month}`);
  if (!isValidTimeZone(inp.timeZone)) throw new Error(`not a time zone: ${inp.timeZone}`);
  ensurePricingHydrated(db);

  const now = inp.now ?? Date.now();
  const { start, end } = monthBounds(inp.month, inp.timeZone);
  const closed = now >= end;
  const until = Math.min(end, now);
  const from = new Date(start).toISOString();
  const to = new Date(end).toISOString();
  const projectLabel = makeProjectLabeler(inp);

  const usage = collectModelUsage(db, from, to, inp.claudePlan, projectLabel);
  const lines: CostLine[] = [...usage.lines];
  if (inp.claudePlan) {
    lines.push({
      category: 'subscription', item: inp.claudePlan.name, basis: 'flat', usd: inp.claudePlan.monthlyUSD,
      detail: 'monthly plan price for the detected subscription tier',
    });
  }
  const extra = collectExtraUsageLine(inp.settings, start, end);
  if (extra) lines.push(extra);

  const fleet = collectFleetLines(db, start, until, inp.settings, projectLabel);
  lines.push(...fleet.lines);

  const energyGrade = fleet.electricityGrades.length > 0
    ? lowestEnergyGrade(fleet.electricityGrades)
    : usage.selfHostedTokens > 0 ? 'D' : undefined;

  const notes: string[] = [];
  if (fleet.unconfigured > 0) {
    notes.push(`${fleet.unconfigured} node(s) have no economics configured: their electricity is at the default rate and they add no connectivity line.`);
  }
  if (!closed) notes.push(`Month to date: figures run to ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
  notes.push('Model API lines are booked at the price in force on the day the tokens were spent; a later price change does not move them.');
  if (energyGrade) notes.push(`Energy inputs carry ${ENERGY_GRADE_LABEL[energyGrade]}.`);

  const report: MonthlyCostReport = {
    $schema: 'unfirehose-cost-report/1',
    month: inp.month,
    timeZone: inp.timeZone,
    periodStart: from,
    periodEnd: to,
    closed,
    generatedAt: new Date(now).toISOString(),
    currency: inp.currency ?? USD,
    lines: lines.map((l) => ({ ...l, usd: round2Exact(l.usd) })),
    memo: usage.memo.map((m) => ({ ...m, usd: round2Exact(m.usd) })),
    byCategory: summarizeCategories(lines),
    byProject: [...usage.byProject].map(([project, v]) => ({ project, usd: round2Exact(v) })).filter((p) => p.usd > 0).sort((a, b) => b.usd - a.usd),
    byModel: [...usage.byModel].map(([model, v]) => ({ model, usd: round2Exact(v.usd), tokens: v.tokens, basis: v.basis })).sort((a, b) => b.usd - a.usd),
    electricityByProject: [...fleet.electricityByProject].map(([project, v]) => ({ project, usd: round2Exact(v) })).filter((p) => p.usd > 0).sort((a, b) => b.usd - a.usd),
    totalUSD: round2Exact(lines.reduce((a, l) => a + l.usd, 0)),
    notes,
  };
  if (energyGrade) report.energyGrade = energyGrade;
  return report;
}

/** Cents, carried to four places so sub-cent lines still sum to the total. */
const round2Exact = (n: number) => Math.round(n * 10_000) / 10_000;

// ── Renderers ────────────────────────────────────────────────────────────────

/** Worth more per unit than any fiat, so two decimals would round most of it away. */
const CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'XMR', 'LTC', 'DOGE', 'XRP', 'ADA', 'DOT', 'AVAX', 'MATIC', 'LINK', 'UNI', 'ZEC']);
export const isCryptoCurrency = (code: string) => CRYPTO.has(code);

/** A USD amount in the report's currency, as a plain number string. */
export function inReportCurrency(r: MonthlyCostReport, amountUSD: number): string {
  const v = amountUSD * r.currency.rate;
  return CRYPTO.has(r.currency.code) ? v.toFixed(8) : v.toFixed(2);
}

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** RFC 4180: one row per line, then memo rows, then the total. */
export function costReportCsv(r: MonthlyCostReport): string {
  const cur = r.currency.code;
  const head = ['month', 'category', 'item', 'detail', 'basis', 'energy_grade', `amount_${cur.toLowerCase()}`, 'amount_usd', 'counted'];
  const rows: (string | number)[][] = [head];
  for (const l of r.lines) {
    rows.push([r.month, CATEGORY_LABEL[l.category], l.item, l.detail, l.basis, l.energyGrade ?? '', inReportCurrency(r, l.usd), l.usd.toFixed(2), 'yes']);
  }
  for (const m of r.memo) {
    rows.push([r.month, 'Memo', m.item, m.detail, '', '', inReportCurrency(r, m.usd), m.usd.toFixed(2), 'no']);
  }
  rows.push([r.month, 'Total', '', r.closed ? 'closed month' : 'month to date', '', r.energyGrade ?? '', inReportCurrency(r, r.totalUSD), r.totalUSD.toFixed(2), 'yes']);
  if (r.currency.code !== 'USD') {
    rows.push([r.month, 'Rate', `1 USD = ${r.currency.rate} ${cur}`, `${r.currency.source ?? ''} rate for ${r.currency.rateDate ?? ''}`, '', '', '', '', 'no']);
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Printable Markdown report carrying each line's basis and energy grade. */
export function costReportMarkdown(r: MonthlyCostReport): string {
  const cur = r.currency.code;
  const out: string[] = [
    `# Monthly Cost Report — ${r.month}`,
    '',
    `- **Period:** ${r.periodStart} to ${r.periodEnd} (${r.timeZone}, ${r.closed ? 'closed month' : 'month to date'})`,
    `- **Currency:** ${cur}${cur !== 'USD' ? ` (1 USD = ${r.currency.rate} ${cur})` : ''}`,
  ];
  if (r.energyGrade) out.push(`- **Energy grade:** ${ENERGY_GRADE_LABEL[r.energyGrade]}`);
  out.push('', `| Category | Item | Detail | Basis | Grade | Amount (${cur}) |`, '| --- | --- | --- | --- | --- | ---: |');
  for (const l of r.lines) {
    out.push(`| ${mdCell(CATEGORY_LABEL[l.category])} | ${mdCell(l.item)} | ${mdCell(l.detail)} | ${l.basis} | ${l.energyGrade ?? '—'} | ${inReportCurrency(r, l.usd)} |`);
  }
  out.push(`| **Total** | | ${r.closed ? 'closed month' : 'month to date'} | | ${r.energyGrade ?? '—'} | **${inReportCurrency(r, r.totalUSD)}** |`);
  if (r.memo.length > 0) {
    out.push('', '## Memo (not in total)', '', `| Item | Detail | Value (${cur}) |`, '| --- | --- | ---: |');
    for (const m of r.memo) out.push(`| ${mdCell(m.item)} | ${mdCell(m.detail)} | ${inReportCurrency(r, m.usd)} |`);
  }
  if (r.notes.length > 0) {
    out.push('', '## Notes', '');
    for (const n of r.notes) out.push(`- ${n}`);
  }
  return out.join('\n') + '\n';
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Self-contained printable HTML document for the monthly cost report. */
export function costReportHtml(r: MonthlyCostReport): string {
  const cur = r.currency.code;
  const lineRows = r.lines.map((l) =>
    `<tr><td>${escapeHtml(CATEGORY_LABEL[l.category])}</td><td>${escapeHtml(l.item)}</td><td>${escapeHtml(l.detail)}</td><td>${l.basis}</td><td>${l.energyGrade ?? '—'}</td><td class="num">${inReportCurrency(r, l.usd)}</td></tr>`,
  ).join('');
  const memoSection = r.memo.length === 0 ? '' : `<h2>Memo (not in total)</h2><table><thead><tr><th>Item</th><th>Detail</th><th class="num">Value (${escapeHtml(cur)})</th></tr></thead><tbody>${r.memo.map((m) => `<tr><td>${escapeHtml(m.item)}</td><td>${escapeHtml(m.detail)}</td><td class="num">${inReportCurrency(r, m.usd)}</td></tr>`).join('')}</tbody></table>`;
  const gradeMeta = r.energyGrade ? `<p><strong>Energy grade:</strong> ${escapeHtml(ENERGY_GRADE_LABEL[r.energyGrade])}</p>` : '';
  const notesHtml = r.notes.length === 0 ? '' : `<h2>Notes</h2><ul>${r.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Monthly Cost Report — ${escapeHtml(r.month)}</title><style>body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;color:#111}table{width:100%;border-collapse:collapse;margin:1rem 0}th,td{border-bottom:1px solid #ddd;padding:.4rem .5rem;text-align:left}th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}@media print{body{margin:0}}</style></head><body><h1>Monthly Cost Report — ${escapeHtml(r.month)}</h1><p>${escapeHtml(r.timeZone)} · ${r.closed ? 'closed month' : 'month to date'} · ${escapeHtml(cur)}</p>${gradeMeta}<table><thead><tr><th>Category</th><th>Item</th><th>Detail</th><th>Basis</th><th>Grade</th><th class="num">Amount (${escapeHtml(cur)})</th></tr></thead><tbody>${lineRows}</tbody><tfoot><tr><th colspan="4">Total</th><th>${r.energyGrade ?? '—'}</th><th class="num">${inReportCurrency(r, r.totalUSD)}</th></tr></tfoot></table>${memoSection}${notesHtml}</body></html>`;
}

// ── Filing ───────────────────────────────────────────────────────────────────

/**
 * Where a closed month is kept once built, per zone and currency: a month
 * read in Tokyo is a different nine hours, and a figure in euros was
 * converted at a rate that must not move. A claim re-downloaded next year
 * is the one that was filed, not a rebuild against a newer price ledger.
 */
export function costReportKey(month: string, timeZone: string, currency: string): string {
  return `cost_report_${month}_${timeZone.replace(/[^A-Za-z0-9]/g, '_')}_${currency}`;
}

export function readFiledReport(key: string): MonthlyCostReport | null {
  return readPayload<MonthlyCostReport>(key, Infinity)?.payload ?? null;
}

export function fileReport(key: string, report: MonthlyCostReport): void {
  storePayload(key, report, report.month);
}
