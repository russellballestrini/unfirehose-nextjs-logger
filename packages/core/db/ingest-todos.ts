// Todo extraction from harness JSONL entries (TodoWrite, TaskCreate,
// TaskUpdate and task-list tool results). Extracted from ingest.ts.
import type { getDb } from './schema';
import { uuidv7 } from '../uuidv7';
import { isTriaged } from './triage';

/* eslint-disable @typescript-eslint/no-explicit-any */

// --- Todo extraction from JSONL entries ---

// Terminal statuses are sticky — ingest can never reopen a closed todo.
// This prevents re-ingestion from overwriting manual triage decisions.
const TERMINAL_STATUSES = ['completed', 'obsolete', 'deleted'];

interface TodoInput {
  content: string;
  status: string;
  activeForm?: string;
  externalId?: string;
  source?: string;
  sourceSessionUuid?: string;
  blockedBy?: string[];
}

function findExistingTodo(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  todo: TodoInput,
  source: string,
): { id: number; status: string } | undefined {
  if (todo.externalId) {
    return db.prepare(
      'SELECT id, status FROM todos WHERE project_id = ? AND external_id = ? AND source = ?',
    ).get(projectId, todo.externalId, source) as { id: number; status: string } | undefined;
  }
  return db.prepare(
    'SELECT id, status FROM todos WHERE project_id = ? AND session_id = ? AND content = ? AND source = ?',
  ).get(projectId, sessionId, todo.content, source) as { id: number; status: string } | undefined;
}

function recordTodoEvent(
  db: ReturnType<typeof getDb>,
  todoId: number | bigint,
  oldStatus: string | null,
  newStatus: string,
  now: string,
): void {
  db.prepare(
    'INSERT INTO todo_events (todo_id, old_status, new_status, event_at) VALUES (?, ?, ?, ?)',
  ).run(todoId, oldStatus, newStatus, now);
}

function upsertTodo(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  todo: TodoInput,
) {
  const now = new Date().toISOString();
  const source = todo.source ?? 'claude';

  // Check triage file — if this todo was previously closed, skip re-creation
  const projectRow = db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) as { name: string } | undefined;
  const projectName = projectRow?.name ?? '';
  if (projectName && isTriaged(projectName, todo.content)) {
    return; // Already triaged in a previous DB lifecycle — don't recreate
  }

  const existing = findExistingTodo(db, projectId, sessionId, todo, source);
  const blockedByJson = todo.blockedBy ? JSON.stringify(todo.blockedBy) : null;

  if (existing) {
    if (existing.status === todo.status || TERMINAL_STATUSES.includes(existing.status)) return;
    if (todo.externalId) {
      db.prepare(
        "UPDATE todos SET status = ?, active_form = ?, blocked_by = ?, updated_at = ?, completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END WHERE id = ?",
      ).run(todo.status, todo.activeForm ?? null, blockedByJson, now, todo.status, now, existing.id);
    } else {
      db.prepare(
        "UPDATE todos SET status = ?, active_form = ?, updated_at = ?, completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END WHERE id = ?",
      ).run(todo.status, todo.activeForm ?? null, now, todo.status, now, existing.id);
    }
    recordTodoEvent(db, existing.id, existing.status, todo.status, now);
    return;
  }

  const todoUuid = uuidv7();
  const r = db.prepare(
    `INSERT INTO todos (project_id, session_id, external_id, content, status, active_form, source, source_session_uuid, blocked_by, uuid, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    projectId, sessionId, todo.externalId ?? null, todo.content, todo.status,
    todo.activeForm ?? null, source, todo.sourceSessionUuid ?? null,
    todo.externalId ? blockedByJson : null, todoUuid, now, now,
  );
  recordTodoEvent(db, r.lastInsertRowid, null, todo.status, now);
}

function isSessionClosed(
  db: ReturnType<typeof getDb>,
  sessionId: number
): boolean {
  const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string | null } | undefined;
  return row?.status === 'closed';
}

function upsertTodoList(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  todos: unknown,
  sessionUuid: string,
): void {
  if (!Array.isArray(todos)) return;
  for (const todo of todos) {
    if (!todo?.content) continue;
    upsertTodo(db, projectId, sessionId, {
      content: todo.content,
      status: todo.status ?? 'pending',
      activeForm: todo.activeForm,
      source: 'claude',
      sourceSessionUuid: sessionUuid,
    });
  }
}

function applyTaskUpdate(
  db: ReturnType<typeof getDb>,
  projectId: number,
  input: any,
): void {
  if (!input?.taskId || !input.status) return;
  const taskId = String(input.taskId);
  const existing = db.prepare(
    'SELECT id, status FROM todos WHERE project_id = ? AND external_id = ? AND source = ?',
  ).get(projectId, taskId, 'claude') as { id: number; status: string } | undefined;
  if (!existing || existing.status === input.status) return;
  const now = new Date().toISOString();
  const newStatus = input.status === 'deleted' ? 'completed' : input.status;
  db.prepare(
    `UPDATE todos SET status = ?, updated_at = ?, completed_at = CASE WHEN ? IN ('completed', 'deleted') THEN ? ELSE completed_at END WHERE id = ?`,
  ).run(newStatus, now, input.status, now, existing.id);
  recordTodoEvent(db, existing.id, existing.status, newStatus, now);
}

function applyToolUseBlock(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  block: any,
  sessionUuid: string,
): void {
  if (block.name === 'TaskCreate' && block.input) {
    upsertTodo(db, projectId, sessionId, {
      content: block.input.subject ?? block.input.description ?? '',
      status: 'pending',
      activeForm: block.input.activeForm,
      source: 'claude',
      sourceSessionUuid: sessionUuid,
    });
  } else if (block.name === 'TaskUpdate') {
    applyTaskUpdate(db, projectId, block.input);
  } else if (block.name === 'TodoWrite') {
    upsertTodoList(db, projectId, sessionId, block.input?.todos, sessionUuid);
  }
}

/**
 * Parse tool_result: "Task #N created successfully: <subject>".
 *
 * A TaskCreate call carries no id — the harness assigns one and reports
 * it back here, and every later TaskUpdate names a todo by it. Match on
 * subject first; when absent, take the oldest unnumbered todo in FIFO order.
 */
function linkCreatedTaskResult(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  content: string,
): void {
  const taskMatch = content.match(/^Task #(\d+) created(?:[^:]*:\s*(.*))?$/);
  if (!taskMatch) return;
  const externalId = taskMatch[1];
  const subject = (taskMatch[2] ?? '').trim();
  const bySubject = subject
    ? db.prepare(`
        SELECT id FROM todos
        WHERE project_id = ? AND session_id = ? AND external_id IS NULL
          AND source = 'claude' AND content = ?
        ORDER BY id ASC LIMIT 1
      `).get(projectId, sessionId, subject) as { id: number } | undefined
    : undefined;

  if (bySubject) {
    db.prepare('UPDATE todos SET external_id = ? WHERE id = ?').run(externalId, bySubject.id);
    return;
  }
  db.prepare(`
    UPDATE todos SET external_id = ?
    WHERE id = (
      SELECT id FROM todos
      WHERE project_id = ? AND session_id = ? AND external_id IS NULL AND source = 'claude'
      ORDER BY id ASC LIMIT 1
    )
  `).run(externalId, projectId, sessionId);
}

function extractTaskListResult(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  blockContent: unknown,
  sessionUuid: string,
): void {
  let resultData: any;
  try {
    resultData = typeof blockContent === 'string' ? JSON.parse(blockContent) : blockContent;
  } catch {
    return; // not JSON, skip
  }
  if (!Array.isArray(resultData?.tasks)) return;
  for (const task of resultData.tasks) {
    if (!task.subject && !task.id) continue;
    upsertTodo(db, projectId, sessionId, {
      externalId: task.id ? String(task.id) : undefined,
      content: task.subject ?? '',
      status: task.status ?? 'pending',
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.map(String) : undefined,
      source: 'claude',
      sourceSessionUuid: sessionUuid,
    });
  }
}

export function extractTodosFromEntry(
  db: ReturnType<typeof getDb>,
  projectId: number,
  sessionId: number,
  entry: any,
  sessionUuid: string
) {
  // Skip todo extraction for closed sessions — their todos are already triaged
  if (isSessionClosed(db, sessionId)) return;
  // 1. UserEntry.todos snapshot (legacy TodoWrite format)
  upsertTodoList(db, projectId, sessionId, entry.todos, sessionUuid);

  // 2. Tool calls and results: TaskCreate, TaskUpdate, TodoWrite
  const content = entry.message?.content;
  if (!Array.isArray(content)) return;

  for (const block of content) {
    if (block.type === 'tool_use') {
      applyToolUseBlock(db, projectId, sessionId, block, sessionUuid);
    } else if (block.type === 'tool_result' && typeof block.content === 'string') {
      linkCreatedTaskResult(db, projectId, sessionId, block.content);
    }
  }

  // 3. Tool results with task lists (toolUseResult.tasks)
  for (const block of content) {
    if (block.type === 'tool_result') {
      extractTaskListResult(db, projectId, sessionId, block.content, sessionUuid);
    }
  }
}
