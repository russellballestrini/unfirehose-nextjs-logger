/**
 * CC0 dataset bundle helpers for Hugging Face `agent-traces` and CommonTraces.
 *
 * Produces:
 *   - `index.jsonl` manifest entries (`buildTraceIndexEntry`)
 *   - Hugging Face Dataset Card `README.md` (`buildCc0DatasetCard`)
 */
import type { SftMessage, TrainingExportFormat, TrainingExportStats } from './training-export';

export interface AgentTraceMetadata {
  project: string;
  git_branch: string | null;
  turns: number;
  tool_error_count: number;
  recovered_errors: number;
  sealed_thinking_blocks: number;
  sealed_thinking_bytes: number;
}

export interface AgentTraceExample {
  trace_id: string;
  schema: 'agent-traces/v1';
  license: 'cc0-1.0';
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
  license: 'cc0-1.0';
}

export interface DatasetCardOptions {
  title?: string;
  description?: string;
  format?: TrainingExportFormat;
  harnesses?: string[];
  models?: string[];
  obfuscatePaths?: boolean;
  customTermsCount?: number;
  createdAt?: string;
  tags?: string[];
}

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
    license: 'cc0-1.0',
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
 * (`license: cc0-1.0`), dataset counts, and a redaction summary.
 */
export function buildCc0DatasetCard(
  stats: TrainingExportStats,
  opts: DatasetCardOptions = {},
): string {
  const tags = buildFrontmatterTags(opts.tags);
  const title = opts.title?.trim() || 'Agent Traces Dataset';
  const description = opts.description?.trim()
    || 'Public-domain coding agent session traces exported with unfirehose.';
  const format = opts.format ?? 'agent-traces';

  const lines: string[] = [
    '---',
    'license: cc0-1.0',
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
    `- **License**: CC0 1.0 Universal (Public Domain Dedication)`,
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
    'Dedicated to the public domain under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).',
    '',
  );

  return lines.join('\n');
}
