import { describe, it, expect, beforeEach } from 'vitest';
import { createTestDb, seedProject, seedSession } from '../test/db-helper';
import { extractTodosFromEntry } from './ingest-todos';

const db = createTestDb();

let projectId: number;
let sessionId: number;

function listTodos() {
  return db.prepare(
    'SELECT id, external_id, content, status, active_form, blocked_by FROM todos ORDER BY id ASC',
  ).all() as Array<{
    id: number;
    external_id: string | null;
    content: string;
    status: string;
    active_form: string | null;
    blocked_by: string | null;
  }>;
}

function listEvents() {
  return db.prepare(
    'SELECT todo_id, old_status, new_status FROM todo_events ORDER BY id ASC',
  ).all() as Array<{ todo_id: number; old_status: string | null; new_status: string }>;
}

beforeEach(() => {
  for (const t of ['todo_events', 'todos', 'sessions', 'projects']) db.prepare(`DELETE FROM ${t}`).run();
  projectId = seedProject(db, '-home-fox-git-todo-test', 'todo-test');
  sessionId = seedSession(db, projectId, 'sess-1');
});

describe('extractTodosFromEntry', () => {
  it('extracts legacy entry.todos, updates status, and keeps terminal statuses sticky', () => {
    extractTodosFromEntry(db, projectId, sessionId, {
      todos: [
        { content: 'Write tests', status: 'pending', activeForm: 'Writing tests' },
        { content: '' },
      ],
    }, 'sess-1');
    expect(listTodos()).toHaveLength(1);
    expect(listTodos()[0]).toMatchObject({ content: 'Write tests', status: 'pending', active_form: 'Writing tests' });

    extractTodosFromEntry(db, projectId, sessionId, {
      todos: [{ content: 'Write tests', status: 'completed' }],
    }, 'sess-1');
    expect(listTodos()[0].status).toBe('completed');

    // Re-ingesting an older pending snapshot must not reopen a completed todo.
    extractTodosFromEntry(db, projectId, sessionId, {
      todos: [{ content: 'Write tests', status: 'pending' }],
    }, 'sess-1');
    expect(listTodos()[0].status).toBe('completed');
    expect(listEvents().map((e) => [e.old_status, e.new_status])).toEqual([
      [null, 'pending'],
      ['pending', 'completed'],
    ]);
  });

  it('links TaskCreate results by subject and FIFO fallback, and applies TaskUpdate including deleted', () => {
    extractTodosFromEntry(db, projectId, sessionId, {
      message: {
        content: [
          { type: 'tool_use', name: 'TaskCreate', input: { subject: 'First task', activeForm: 'Doing first' } },
          { type: 'tool_use', name: 'TaskCreate', input: { description: 'Second task' } },
          { type: 'tool_result', content: 'Task #12 created successfully: Second task' },
          { type: 'tool_result', content: 'Task #11 created' },
        ],
      },
    }, 'sess-1');

    const rows = listTodos();
    expect(rows.map((r) => [r.content, r.external_id])).toEqual([
      ['First task', '11'],
      ['Second task', '12'],
    ]);

    extractTodosFromEntry(db, projectId, sessionId, {
      message: {
        content: [
          { type: 'tool_use', name: 'TaskUpdate', input: { taskId: 11, status: 'in_progress' } },
          { type: 'tool_use', name: 'TaskUpdate', input: { taskId: '12', status: 'deleted' } },
        ],
      },
    }, 'sess-1');

    expect(listTodos().map((r) => [r.external_id, r.status])).toEqual([
      ['11', 'in_progress'],
      ['12', 'completed'],
    ]);
  });

  it('extracts TodoWrite blocks and JSON task-list tool_results while ignoring non-JSON results', () => {
    extractTodosFromEntry(db, projectId, sessionId, {
      message: {
        content: [
          { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'Refactor ledger', status: 'in_progress' }] } },
          { type: 'tool_result', content: 'plain text not json' },
          {
            type: 'tool_result',
            content: JSON.stringify({
              tasks: [
                { id: '7', subject: 'Ship backup', status: 'pending', blockedBy: ['6'] },
                { status: 'pending' },
              ],
            }),
          },
        ],
      },
    }, 'sess-1');

    expect(listTodos().map((r) => ({ content: r.content, external_id: r.external_id, status: r.status, blocked_by: r.blocked_by }))).toEqual([
      { content: 'Refactor ledger', external_id: null, status: 'in_progress', blocked_by: null },
      { content: 'Ship backup', external_id: '7', status: 'pending', blocked_by: '["6"]' },
    ]);

    // Update existing external_id todo via task list result.
    extractTodosFromEntry(db, projectId, sessionId, {
      message: {
        content: [
          { type: 'tool_result', content: { tasks: [{ id: '7', subject: 'Ship backup', status: 'completed', blockedBy: [] }] } },
        ],
      },
    }, 'sess-1');
    expect(listTodos().find((r) => r.external_id === '7')?.status).toBe('completed');
  });

  it('skips closed sessions completely', () => {
    db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sessionId);
    extractTodosFromEntry(db, projectId, sessionId, {
      todos: [{ content: 'Should not appear', status: 'pending' }],
      message: { content: [{ type: 'tool_use', name: 'TaskCreate', input: { subject: 'Nope' } }] },
    }, 'sess-1');
    expect(listTodos()).toEqual([]);
  });
});
