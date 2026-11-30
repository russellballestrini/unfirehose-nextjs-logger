import { NextRequest, NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import { getDb } from '@unturf/unfirehose/db/schema';
import { clampInt } from '@/lib/sql-filters';

export const dynamic = 'force-dynamic';

export type SearchCategory = 'project' | 'session' | 'node' | 'todo' | 'action' | 'message';

export interface SearchItem {
  id: string;
  category: SearchCategory;
  title: string;
  subtitle?: string;
  href: string;
  timestamp?: string | null;
  meta?: string;
}

export interface SearchResponse {
  query: string;
  limit: number;
  groups: {
    projects: SearchItem[];
    sessions: SearchItem[];
    nodes: SearchItem[];
    todos: SearchItem[];
    actions: SearchItem[];
    messages: SearchItem[];
  };
}

/** Max recent rows scanned when filtering high-volume tables so searches stay fast. */
const ACTION_SCAN_WINDOW = 5_000;
const BLOCK_SCAN_WINDOW = 10_000;
const MAX_QUERY_LEN = 200;

export function escapeLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function makeSnippet(text: string, query: string, maxLen = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const idx = query ? clean.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`)
    .get(name);
  return row != null;
}

function searchProjects(db: Database.Database, pattern: string | null, limit: number): SearchItem[] {
  type Row = { id: number; name: string; display_name: string; path: string | null; last_at: string | null };
  const sql = pattern
    ? `SELECT p.id, p.name, p.display_name, p.path,
              COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.project_id = p.id), p.first_seen) AS last_at
       FROM projects p
       WHERE p.name LIKE ? ESCAPE '\\' OR p.display_name LIKE ? ESCAPE '\\' OR COALESCE(p.path, '') LIKE ? ESCAPE '\\'
       ORDER BY last_at DESC LIMIT ?`
    : `SELECT p.id, p.name, p.display_name, p.path,
              COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.project_id = p.id), p.first_seen) AS last_at
       FROM projects p
       ORDER BY last_at DESC LIMIT ?`;
  const rows = (pattern
    ? db.prepare(sql).all(pattern, pattern, pattern, limit)
    : db.prepare(sql).all(limit)) as Row[];
  return rows.map((r) => ({
    id: `project:${r.id}`,
    category: 'project',
    title: r.display_name || r.name,
    subtitle: r.path || r.name,
    href: `/projects/${encodeURIComponent(r.name)}`,
    timestamp: r.last_at,
  }));
}

function searchSessions(db: Database.Database, pattern: string | null, limit: number): SearchItem[] {
  type Row = {
    session_uuid: string;
    display_name: string | null;
    first_prompt: string | null;
    git_branch: string | null;
    harness: string | null;
    updated_at: string | null;
    created_at: string | null;
    project_name: string;
    project_display: string;
  };
  const baseSelect = `
    SELECT s.session_uuid, s.display_name, s.first_prompt, s.git_branch, s.harness,
           s.updated_at, s.created_at, p.name AS project_name, p.display_name AS project_display
    FROM sessions s
    JOIN projects p ON p.id = s.project_id`;
  const rows = (pattern
    ? db.prepare(
        `${baseSelect}
         WHERE s.session_uuid LIKE ? ESCAPE '\\'
            OR COALESCE(s.display_name, '') LIKE ? ESCAPE '\\'
            OR COALESCE(s.first_prompt, '') LIKE ? ESCAPE '\\'
            OR COALESCE(s.git_branch, '') LIKE ? ESCAPE '\\'
            OR p.display_name LIKE ? ESCAPE '\\'
         ORDER BY COALESCE(s.updated_at, s.created_at) DESC LIMIT ?`,
      ).all(pattern, pattern, pattern, pattern, pattern, limit)
    : db.prepare(
        `${baseSelect}
         ORDER BY COALESCE(s.updated_at, s.created_at) DESC LIMIT ?`,
      ).all(limit)) as Row[];

  return rows.map((r) => {
    const title = r.display_name?.trim() || makeSnippet(r.first_prompt || r.session_uuid, '', 80);
    const parts = [r.project_display || r.project_name, r.git_branch].filter(Boolean);
    return {
      id: `session:${r.session_uuid}`,
      category: 'session',
      title,
      subtitle: parts.join(' · '),
      href: `/projects/${encodeURIComponent(r.project_name)}/${encodeURIComponent(r.session_uuid)}`,
      timestamp: r.updated_at ?? r.created_at,
      meta: r.harness ?? undefined,
    };
  });
}

function searchNodes(db: Database.Database, pattern: string | null, limit: number): SearchItem[] {
  if (!tableExists(db, 'mesh_node_facts')) return [];
  type Row = { hostname: string; ssh_alias: string | null; observed_at: string | null };
  const rows = (pattern
    ? db.prepare(
        `SELECT hostname, ssh_alias, observed_at FROM mesh_node_facts
         WHERE hostname LIKE ? ESCAPE '\\' OR COALESCE(ssh_alias, '') LIKE ? ESCAPE '\\' OR facts LIKE ? ESCAPE '\\'
         ORDER BY observed_at DESC LIMIT ?`,
      ).all(pattern, pattern, pattern, limit)
    : db.prepare(
        `SELECT hostname, ssh_alias, observed_at FROM mesh_node_facts
         ORDER BY observed_at DESC LIMIT ?`,
      ).all(limit)) as Row[];

  return rows.map((r) => {
    const target = r.ssh_alias || r.hostname;
    return {
      id: `node:${r.hostname}`,
      category: 'node',
      title: r.hostname,
      subtitle: r.ssh_alias && r.ssh_alias !== r.hostname ? `ssh ${r.ssh_alias}` : 'mesh node',
      href: `/permacomputer/${encodeURIComponent(target)}`,
      timestamp: r.observed_at,
    };
  });
}

function searchTodos(db: Database.Database, pattern: string | null, limit: number): SearchItem[] {
  type Row = {
    id: number;
    content: string;
    status: string;
    updated_at: string | null;
    project_display: string | null;
  };
  const baseSelect = `
    SELECT t.id, t.content, t.status, t.updated_at, p.display_name AS project_display
    FROM todos t
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.status IN ('pending', 'in_progress', 'blocked')`;
  const rows = (pattern
    ? db.prepare(
        `${baseSelect} AND (t.content LIKE ? ESCAPE '\\' OR COALESCE(p.display_name, '') LIKE ? ESCAPE '\\')
         ORDER BY t.updated_at DESC LIMIT ?`,
      ).all(pattern, pattern, limit)
    : db.prepare(`${baseSelect} ORDER BY t.updated_at DESC LIMIT ?`).all(limit)) as Row[];

  return rows.map((r) => ({
    id: `todo:${r.id}`,
    category: 'todo',
    title: makeSnippet(r.content, '', 90),
    subtitle: r.project_display ?? undefined,
    href: `/todos/${r.id}`,
    timestamp: r.updated_at,
    meta: r.status,
  }));
}

function searchActions(db: Database.Database, pattern: string | null, limit: number): SearchItem[] {
  if (!tableExists(db, 'action_ledger')) return [];
  type Row = {
    id: number;
    timestamp: string;
    tool_name: string;
    tool_use_id: string | null;
    kind: string;
    paths: string;
    command: string | null;
    flags: string;
    project_name: string | null;
    project_display: string | null;
    session_uuid: string | null;
  };
  const baseJoin = `
    LEFT JOIN projects p ON p.id = a.project_id
    LEFT JOIN sessions s ON s.id = a.session_id`;
  const rows = (pattern
    ? db.prepare(
        `SELECT a.id, a.timestamp, a.tool_name, a.tool_use_id, a.kind, a.paths, a.command, a.flags,
                p.name AS project_name, p.display_name AS project_display, s.session_uuid
         FROM (SELECT * FROM action_ledger ORDER BY timestamp DESC LIMIT ${ACTION_SCAN_WINDOW}) a
         ${baseJoin}
         WHERE COALESCE(a.command, '') LIKE ? ESCAPE '\\'
            OR a.paths LIKE ? ESCAPE '\\'
            OR a.tool_name LIKE ? ESCAPE '\\'
            OR a.kind LIKE ? ESCAPE '\\'
            OR a.flags LIKE ? ESCAPE '\\'
         ORDER BY a.timestamp DESC LIMIT ?`,
      ).all(pattern, pattern, pattern, pattern, pattern, limit)
    : db.prepare(
        `SELECT a.id, a.timestamp, a.tool_name, a.tool_use_id, a.kind, a.paths, a.command, a.flags,
                p.name AS project_name, p.display_name AS project_display, s.session_uuid
         FROM action_ledger a
         ${baseJoin}
         ORDER BY a.timestamp DESC LIMIT ?`,
      ).all(limit)) as Row[];

  return rows.map((r) => {
    const summary = r.command?.trim() || r.paths.split('\n').filter(Boolean)[0] || r.tool_name;
    const anchor = r.tool_use_id ? `#tool-${encodeURIComponent(r.tool_use_id)}` : '';
    const href = r.project_name && r.session_uuid
      ? `/projects/${encodeURIComponent(r.project_name)}/${encodeURIComponent(r.session_uuid)}${anchor}`
      : '/actions';
    const subParts = [r.tool_name, r.project_display || r.project_name].filter(Boolean);
    return {
      id: `action:${r.id}`,
      category: 'action',
      title: makeSnippet(summary, '', 90),
      subtitle: subParts.join(' · '),
      href,
      timestamp: r.timestamp,
      meta: r.flags ? `${r.kind} · ${r.flags}` : r.kind,
    };
  });
}

function searchMessages(
  db: Database.Database,
  query: string,
  pattern: string | null,
  limit: number,
): SearchItem[] {
  if (!pattern || query.length < 2) return [];
  type Row = {
    message_id: number;
    block_type: string;
    text_content: string;
    msg_type: string;
    timestamp: string | null;
    session_uuid: string;
    project_name: string;
    project_display: string;
  };
  const rows = db.prepare(
    `SELECT cb.message_id, cb.block_type, cb.text_content, m.type AS msg_type, m.timestamp,
            s.session_uuid, p.name AS project_name, p.display_name AS project_display
     FROM (
       SELECT id, message_id, block_type, text_content
       FROM content_blocks
       ORDER BY id DESC
       LIMIT ${BLOCK_SCAN_WINDOW}
     ) cb
     JOIN messages m ON m.id = cb.message_id
     JOIN sessions s ON s.id = m.session_id
     JOIN projects p ON p.id = s.project_id
     WHERE cb.block_type IN ('text', 'thinking', 'reasoning')
       AND cb.text_content IS NOT NULL
       AND cb.text_content LIKE ? ESCAPE '\\'
     GROUP BY cb.message_id
     ORDER BY m.timestamp DESC
     LIMIT ?`,
  ).all(pattern, limit) as Row[];

  return rows.map((r) => {
    const isThinking = r.block_type === 'thinking' || r.block_type === 'reasoning';
    return {
      id: `message:${r.message_id}`,
      category: 'message',
      title: makeSnippet(r.text_content, query, 100),
      subtitle: r.project_display || r.project_name,
      href: `/projects/${encodeURIComponent(r.project_name)}/${encodeURIComponent(r.session_uuid)}`,
      timestamp: r.timestamp,
      meta: isThinking ? 'thinking' : r.msg_type,
    };
  });
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const query = (params.get('q') ?? '').trim().slice(0, MAX_QUERY_LEN);
  const limit = clampInt(params.get('limit'), 5, 1, 20);
  const pattern = query ? escapeLikePattern(query) : null;

  try {
    const db = getDb();
    const body: SearchResponse = {
      query,
      limit,
      groups: {
        projects: searchProjects(db, pattern, limit),
        sessions: searchSessions(db, pattern, limit),
        nodes: searchNodes(db, pattern, limit),
        todos: searchTodos(db, pattern, limit),
        actions: searchActions(db, pattern, limit),
        messages: searchMessages(db, query, pattern, limit),
      },
    };
    return NextResponse.json(body);
  } catch (err) {
    return NextResponse.json(
      { error: 'Search failed', detail: String(err) },
      { status: 500 },
    );
  }
}
