import { NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import { getDb } from '@unturf/unfirehose/db/schema';
import { sanitizePII, redactSecretsAndPII, type PIIReplacement } from '@unturf/unfirehose/pii';
import {
  blockTextSql,
  blockToolInputSql,
  compressText,
  decompressText,
  rewriteBlockText,
} from '@unturf/unfirehose/db/block-cold';

interface BackfillOptions {
  includeSecrets: boolean;
  obfuscatePaths: boolean;
  customTerms: string[];
  dryRun: boolean;
}

interface BackfillCounters {
  blocksModified: number;
  toolInputsModified: number;
  sessionsModified: number;
  totalReplacements: number;
  replacementsByType: Record<string, number>;
}

interface BlockRow {
  id: number;
  message_id: number;
  text_content: string | null;
  tool_input: string | null;
}

type ScrubFn = (text: string) => { sanitized: string; replacements: PIIReplacement[] };

const DEFAULT_OPTIONS: BackfillOptions = {
  includeSecrets: false,
  obfuscatePaths: false,
  customTerms: [],
  dryRun: false,
};

async function parseOptions(req?: Request): Promise<{ opts?: BackfillOptions; error?: string }> {
  if (!req) return { opts: DEFAULT_OPTIONS };
  const raw = await req.text();
  if (!raw.trim()) return { opts: DEFAULT_OPTIONS };

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { error: 'Invalid JSON request body' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object' };
  }

  const obj = body as Record<string, unknown>;
  const customTerms = Array.isArray(obj.customTerms)
    ? obj.customTerms.filter((t): t is string => typeof t === 'string')
    : [];

  return {
    opts: {
      includeSecrets: obj.includeSecrets === true,
      obfuscatePaths: obj.obfuscatePaths === true,
      customTerms,
      dryRun: obj.dryRun === true,
    },
  };
}

function rewriteBlockToolInput(db: Database.Database, blockId: number, toolInput: string): void {
  const row = db.prepare('SELECT cold FROM content_blocks WHERE id = ?').get(blockId) as { cold: number } | undefined;
  if (!row) return;
  if (!row.cold) {
    db.prepare('UPDATE content_blocks SET tool_input = ? WHERE id = ?').run(toolInput, blockId);
    return;
  }
  const c = db.prepare('SELECT text_z, tool_input_z FROM content_blocks_cold WHERE block_id = ?').get(blockId) as
    | { text_z: Buffer | null; tool_input_z: Buffer | null }
    | undefined;
  if (!c) return;
  const raw = Buffer.byteLength(decompressText(c.text_z) ?? '', 'utf8') + Buffer.byteLength(toolInput, 'utf8');
  db.prepare('UPDATE content_blocks_cold SET tool_input_z = ?, raw_bytes = ? WHERE block_id = ?')
    .run(compressText(toolInput), raw, blockId);
}

function recordReplacements(
  replacements: PIIReplacement[],
  messageId: number | null,
  counters: BackfillCounters,
  insertPII: Database.Statement,
  dryRun: boolean,
): void {
  for (const r of replacements) {
    counters.replacementsByType[r.piiType] = (counters.replacementsByType[r.piiType] ?? 0) + 1;
    counters.totalReplacements++;
    if (!dryRun && messageId !== null) {
      insertPII.run(r.originalHash, r.token, r.piiType, messageId);
    }
  }
}

function scrubBlockField(
  value: string | null,
  scrub: ScrubFn,
  messageId: number,
  counters: BackfillCounters,
  insertPII: Database.Statement,
  dryRun: boolean,
  onRewrite: (sanitized: string) => void,
): boolean {
  if (!value) return false;
  const { sanitized, replacements } = scrub(value);
  if (replacements.length === 0) return false;
  if (!dryRun) onRewrite(sanitized);
  recordReplacements(replacements, messageId, counters, insertPII, dryRun);
  return true;
}

function processBlockRow(
  db: Database.Database,
  row: BlockRow,
  scrub: ScrubFn,
  extendedMode: boolean,
  dryRun: boolean,
  counters: BackfillCounters,
  insertPII: Database.Statement,
): void {
  if (scrubBlockField(row.text_content, scrub, row.message_id, counters, insertPII, dryRun, (s) => rewriteBlockText(db, row.id, s))) {
    counters.blocksModified++;
  }
  if (extendedMode && scrubBlockField(row.tool_input, scrub, row.message_id, counters, insertPII, dryRun, (s) => rewriteBlockToolInput(db, row.id, s))) {
    counters.toolInputsModified++;
  }
}

function scanContentBlocks(
  db: Database.Database,
  scrub: ScrubFn,
  extendedMode: boolean,
  dryRun: boolean,
  counters: BackfillCounters,
  insertPII: Database.Statement,
): number {
  const BATCH = 1000;
  const toolSelect = extendedMode ? `, ${blockToolInputSql('cb')} AS tool_input` : ', NULL AS tool_input';
  const toolFilter = extendedMode ? " OR (cb.tool_input IS NOT NULL AND cb.tool_input <> '')" : '';
  const selectBatch = db.prepare(
    `SELECT cb.id, cb.message_id, ${blockTextSql('cb')} AS text_content${toolSelect}
     FROM content_blocks cb
     WHERE cb.id > ? AND (cb.cold = 1 OR (cb.text_content IS NOT NULL AND cb.text_content <> '')${toolFilter})
     ORDER BY cb.id LIMIT ?`,
  );

  let lastId = 0;
  while (true) {
    const rows = selectBatch.all(lastId, BATCH) as BlockRow[];
    if (rows.length === 0) break;

    const runBatch = () => {
      for (const row of rows) {
        processBlockRow(db, row, scrub, extendedMode, dryRun, counters, insertPII);
      }
    };
    if (dryRun) {
      runBatch();
    } else {
      db.transaction(runBatch)();
    }
    lastId = rows[rows.length - 1].id;
  }
  return lastId;
}

function scanSessions(
  db: Database.Database,
  scrub: ScrubFn,
  dryRun: boolean,
  counters: BackfillCounters,
  insertPII: Database.Statement,
): void {
  const sessions = db.prepare(
    "SELECT id, first_prompt FROM sessions WHERE first_prompt IS NOT NULL AND first_prompt <> ''",
  ).all() as Array<{ id: number; first_prompt: string }>;

  const updateSession = db.prepare('UPDATE sessions SET first_prompt = ? WHERE id = ?');
  const runSessions = () => {
    for (const sess of sessions) {
      const { sanitized, replacements } = scrub(sess.first_prompt);
      if (replacements.length > 0) {
        if (!dryRun) updateSession.run(sanitized, sess.id);
        recordReplacements(replacements, null, counters, insertPII, dryRun);
        counters.sessionsModified++;
      }
    }
  };
  if (dryRun) {
    runSessions();
  } else {
    db.transaction(runSessions)();
  }
}

/**
 * POST /api/pii-backfill
 *
 * Retroactive PII and optional secrets/path/custom-term sanitization of
 * content_blocks (text_content and tool_input) and sessions.first_prompt.
 * Zero-body calls preserve default PII-only behavior; pass `{ dryRun: true }`
 * to inspect counts without mutating the database.
 */
export async function POST(req?: Request) {
  try {
    const parsed = await parseOptions(req);
    if (parsed.error || !parsed.opts) {
      return NextResponse.json({ error: parsed.error ?? 'Invalid options' }, { status: 400 });
    }
    const opts = parsed.opts;
    const extendedMode = opts.includeSecrets || opts.obfuscatePaths || opts.customTerms.length > 0;
    const scrub: ScrubFn = extendedMode
      ? (text: string) => redactSecretsAndPII(text, { customTerms: opts.customTerms, obfuscatePaths: opts.obfuscatePaths })
      : sanitizePII;

    const db = getDb();
    const insertPII = db.prepare(
      'INSERT INTO pii_replacements (original_hash, token, pii_type, message_id) VALUES (?, ?, ?, ?)',
    );
    const counters: BackfillCounters = {
      blocksModified: 0,
      toolInputsModified: 0,
      sessionsModified: 0,
      totalReplacements: 0,
      replacementsByType: {},
    };

    const lastId = scanContentBlocks(db, scrub, extendedMode, opts.dryRun, counters, insertPII);
    scanSessions(db, scrub, opts.dryRun, counters, insertPII);

    return NextResponse.json({
      ok: true,
      dryRun: opts.dryRun,
      blocksScanned: lastId,
      blocksModified: counters.blocksModified,
      toolInputsModified: counters.toolInputsModified,
      sessionsModified: counters.sessionsModified,
      piiReplacementsAdded: opts.dryRun ? 0 : counters.totalReplacements,
      totalReplacements: counters.totalReplacements,
      replacementsByType: counters.replacementsByType,
    });
  } catch (err) {
    return NextResponse.json(
      { error: 'PII backfill failed', detail: String(err) },
      { status: 500 },
    );
  }
}
