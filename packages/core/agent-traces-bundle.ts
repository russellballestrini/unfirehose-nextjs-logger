/**
 * CC0 dataset bundle helpers for Hugging Face `agent-traces` and CommonTraces.
 *
 * Produces:
 *   - `index.jsonl` manifest entries (`buildTraceIndexEntry`)
 *   - Hugging Face Dataset Card `README.md` (`buildCc0DatasetCard`)
 */
import type { SftMessage, TrainingExportFormat, TrainingExportStats } from './training-export';

export {
  reconcileTraceBundle,
  type ReconcileVerdict,
  type ExpectedTraceRosterItem,
  type TraceDiscrepancy,
  type TraceReconcileReport,
} from './trace-reconcile';

export interface AgentTraceMetadata {
  project: string;
  git_branch: string | null;
  repo_url?: string | null;
  base_commit_sha?: string | null;
  head_commit_sha?: string | null;
  turns: number;
  tool_calls?: number;
  evidence_ratio?: number;
  tool_error_count: number;
  recovered_errors: number;
  sealed_thinking_blocks: number;
  sealed_thinking_bytes: number;
}

export interface AgentTraceExample {
  trace_id: string;
  schema: 'agent-traces/v1';
  license: string;
  source: string;
  model: string | null;
  created_at: string | null;
  messages: SftMessage[];
  metadata: AgentTraceMetadata;
}

export interface TraceIndexEntry {
  trace_id: string;
  source: string;
  model: string | null;
  turns: number;
  bytes: number;
  created_at: string | null;
  license: string;
}

export interface DatasetCardOptions {
  title?: string;
  description?: string;
  license?: string;
  format?: TrainingExportFormat;
  harnesses?: string[];
  models?: string[];
  obfuscatePaths?: boolean;
  customTermsCount?: number;
  createdAt?: string;
  tags?: string[];
}

const LICENSE_LABELS: Record<string, { summary: string; footer: string }> = {
  'cc0-1.0': {
    summary: 'CC0 1.0 Universal (Public Domain Dedication)',
    footer: 'Dedicated to the public domain under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).',
  },
  'apache-2.0': {
    summary: 'Apache License 2.0',
    footer: 'Licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).',
  },
  mit: {
    summary: 'MIT License',
    footer: 'Licensed under the [MIT License](https://opensource.org/licenses/MIT).',
  },
  'cc-by-4.0': {
    summary: 'Creative Commons Attribution 4.0 International',
    footer: 'Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).',
  },
};

/**
 * Produce a CommonTraces `index.jsonl` manifest entry for one exported trace.
 * `bytes` matches the exact UTF-8 byte length of the serialized JSONL line
 * including its trailing newline.
 */
export function buildTraceIndexEntry(trace: AgentTraceExample): TraceIndexEntry {
  const bytes = Buffer.byteLength(`${JSON.stringify(trace)}\n`, 'utf8');
  return {
    trace_id: trace.trace_id,
    source: trace.source,
    model: trace.model,
    turns: trace.metadata.turns,
    bytes,
    created_at: trace.created_at,
    license: trace.license || 'cc0-1.0',
  };
}

function formatRedactionLines(stats: TrainingExportStats): string[] {
  const entries = Object.entries(stats.redactions).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return ['- No redaction matches triggered across exported strings.'];
  return entries.map(([kind, count]) => `- \`${kind}\`: ${count}`);
}

function buildFrontmatterTags(extra?: string[]): string[] {
  const base = ['agent-traces', 'unfirehose'];
  if (!extra?.length) return base;
  const seen = new Set(base);
  for (const raw of extra) {
    const t = raw.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      base.push(t);
    }
  }
  return base;
}

/**
 * Produce a Hugging Face Dataset Card `README.md` with YAML frontmatter
 * (default `license: cc0-1.0`), dataset counts, and a redaction summary.
 */
export function buildCc0DatasetCard(
  stats: TrainingExportStats,
  opts: DatasetCardOptions = {},
): string {
  const tags = buildFrontmatterTags(opts.tags);
  const title = opts.title?.trim() || 'Agent Traces Dataset';
  const license = opts.license?.trim() || 'cc0-1.0';
  const licenseInfo = LICENSE_LABELS[license.toLowerCase()] ?? {
    summary: license,
    footer: `Licensed under \`${license}\`.`,
  };
  const description = opts.description?.trim()
    || (license === 'cc0-1.0'
      ? 'Public-domain coding agent session traces exported with unfirehose.'
      : `Coding agent session traces exported with unfirehose (${license}).`);
  const format = opts.format ?? 'agent-traces';

  const lines: string[] = [
    '---',
    `license: ${license}`,
    'task_categories:',
    '  - text-generation',
    'tags:',
    ...tags.map((t) => `  - ${t}`),
    '---',
    '',
    `# ${title}`,
    '',
    description,
    '',
    '## Dataset Summary',
    '',
    `- **Format**: \`${format}\``,
    `- **License**: ${licenseInfo.summary}`,
    `- **Traces / Examples**: ${stats.examples}`,
    `- **Sessions Scanned**: ${stats.sessionsScanned}`,
    `- **Turns**: ${stats.turns}`,
    `- **Messages**: ${stats.messages}`,
    `- **Tool Calls**: ${stats.toolCalls}`,
    `- **Tool Results**: ${stats.toolResults}`,
  ];

  if (opts.harnesses?.length) lines.push(`- **Harnesses**: ${opts.harnesses.join(', ')}`);
  if (opts.models?.length) lines.push(`- **Models**: ${opts.models.join(', ')}`);
  if (opts.createdAt) lines.push(`- **Exported At**: ${opts.createdAt}`);

  lines.push(
    '',
    '## Redaction & Privacy',
    '',
    `All exported strings passed through local secret, credential, home-path, and PII redaction before bundling (**${stats.redactionsTotal}** total replacements).`,
    '',
    ...formatRedactionLines(stats),
  );

  if (opts.obfuscatePaths) {
    lines.push('- Repository and filesystem path obfuscation: enabled');
  }
  if (opts.customTermsCount && opts.customTermsCount > 0) {
    lines.push(`- Custom blocklist terms applied: ${opts.customTermsCount}`);
  }

  lines.push(
    '',
    '## License',
    '',
    licenseInfo.footer,
    '',
  );

  return lines.join('\n');
}
