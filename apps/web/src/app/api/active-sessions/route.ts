import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@unturf/unfirehose/db/schema';
import { hasAny } from '@/lib/ever';
import { clampInt } from '@/lib/sql-filters';
import { blockTextSql } from '@unturf/unfirehose/db/block-cold';

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function GET(request: NextRequest) {
  try {
    const db = getDb();
    const minutes = clampInt(request.nextUrl.searchParams.get('minutes'), 10, 1, 60 * 24 * 365);
    // sidechain: 'all' (default — top-level + subagents), 'true' (subagents only),
    // 'false' (top-level only). Subagents = Task-tool spawned sessions where the
    // sessions row carries is_sidechain=1.
    const sidechainParam = (request.nextUrl.searchParams.get('sidechain') ?? 'all').toLowerCase();
    const sidechainFilter =
      sidechainParam === 'true' || sidechainParam === '1' ? 'AND s.is_sidechain = 1'
      : sidechainParam === 'false' || sidechainParam === '0' ? 'AND (s.is_sidechain IS NULL OR s.is_sidechain = 0)'
      : '';
    // Generate cutoff as ISO string to match DB timestamp format
    const cutoff = new Date(Date.now() - minutes * 60_000).toISOString();

    const sessions = db.prepare(`
      SELECT
        s.id,
        s.session_uuid,
        s.display_name,
        s.first_prompt,
        s.git_branch,
        s.is_sidechain,
        s.delegated_from,
        s.harness,
        (SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id) as updated_at,
        s.created_at,
        p.name as project_name,
        p.display_name as project_display,
        p.path as project_path,
        (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) as message_count,
        -- Recent tokens counted every type, not just input+output. Cache read
        -- is ~90% of what a coding agent moves; a "recent tokens" figure that
        -- drops it reports a tenth of the traffic and calls it the total.
        (SELECT SUM(m.input_tokens + m.output_tokens + m.cache_read_tokens + m.cache_creation_tokens)
           FROM messages m WHERE m.session_id = s.id AND m.timestamp >= ?) as recent_tokens,
        (SELECT SUM(m.input_tokens) FROM messages m WHERE m.session_id = s.id AND m.timestamp >= ?) as recent_input,
        (SELECT SUM(m.output_tokens) FROM messages m WHERE m.session_id = s.id AND m.timestamp >= ?) as recent_output,
        (SELECT SUM(m.cache_read_tokens) FROM messages m WHERE m.session_id = s.id AND m.timestamp >= ?) as recent_cache_read,
        (SELECT SUM(m.cache_creation_tokens) FROM messages m WHERE m.session_id = s.id AND m.timestamp >= ?) as recent_cache_write,
        (SELECT m.model FROM messages m WHERE m.session_id = s.id AND m.model IS NOT NULL ORDER BY m.timestamp DESC LIMIT 1) as last_model,
        -- Total reasoning blocks (includes opus-4-7 sealed thinking that has only
        -- a signature and no readable text).
        (SELECT COUNT(*) FROM content_blocks cb JOIN messages m ON cb.message_id = m.id
         WHERE m.session_id = s.id AND cb.block_type IN ('thinking', 'reasoning')
           AND m.timestamp >= ?) as reasoning_count,
        -- Subset whose text is locally readable (not sealed by Anthropic).
        (SELECT COUNT(*) FROM content_blocks cb JOIN messages m ON cb.message_id = m.id
         WHERE m.session_id = s.id AND cb.block_type IN ('thinking', 'reasoning')
           AND COALESCE(${blockTextSql('cb')}, '') != ''
           AND m.timestamp >= ?) as readable_reasoning_count
      FROM sessions s
      JOIN projects p ON s.project_id = p.id
      WHERE (SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id) >= ?
        AND (s.status IS NULL OR s.status = 'active')
        ${sidechainFilter}
      ORDER BY updated_at DESC
    `).all(cutoff, cutoff, cutoff, cutoff, cutoff, cutoff, cutoff, cutoff) as any[];

    return NextResponse.json({
      sessions: sessions.map(s => ({
        id: s.id,
        sessionUuid: s.session_uuid,
        displayName: s.display_name ?? s.first_prompt ?? s.session_uuid?.slice(0, 8),
        gitBranch: s.git_branch,
        isSidechain: !!s.is_sidechain,
        delegatedFrom: s.delegated_from ?? null,
        harness: s.harness ?? null,
        updatedAt: s.updated_at,
        createdAt: s.created_at,
        projectName: s.project_name,
        projectDisplay: s.project_display,
        projectPath: s.project_path,
        messageCount: s.message_count ?? 0,
        recentTokens: s.recent_tokens ?? 0,
        recentInput: s.recent_input ?? 0,
        recentOutput: s.recent_output ?? 0,
        recentCacheRead: s.recent_cache_read ?? 0,
        recentCacheWrite: s.recent_cache_write ?? 0,
        lastModel: s.last_model,
        reasoningCount: s.reasoning_count ?? 0,
        readableReasoningCount: s.readable_reasoning_count ?? 0,
      })),
      count: sessions.length,
      // Zero in range is a quiet hour unless nothing has ever landed; the
      // page's empty state says which. One LIMIT 1 probe.
      hasAnySessions: sessions.length > 0 || hasAny(db, 'sessions'),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
