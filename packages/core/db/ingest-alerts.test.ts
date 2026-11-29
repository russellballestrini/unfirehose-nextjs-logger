import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, seedProject } from '../test/db-helper';
import { checkThresholds } from './ingest-alerts';

let db: Database.Database;

beforeEach(() => {
  db = createTestDb();
  // Clear default seeded rules so each test controls its own rows.
  db.prepare('DELETE FROM alert_thresholds').run();
});

describe('checkThresholds', () => {
  it('evaluates allowlisted metrics and skips unknown or malicious metric names safely', () => {
    const projectId = seedProject(db, '-home-fox-git-demo', 'demo');
    const minute = new Date().toISOString().slice(0, 16);
    db.prepare(
      `INSERT INTO usage_minutes
         (minute, project_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, message_count)
       VALUES (?, ?, 500, 200, 1000, 300, 12)`,
    ).run(minute, projectId);

    const insRule = db.prepare(
      `INSERT INTO alert_thresholds (window_minutes, metric, threshold_value, enabled) VALUES (?, ?, ?, 1)`,
    );
    insRule.run(15, 'cache_read_tokens', 500);
    insRule.run(15, 'message_count', 5);
    insRule.run(15, 'total_tokens', 1500);
    // Unknown / SQL-injection shaped metrics must be skipped without error.
    insRule.run(15, 'input_tokens); DROP TABLE alerts; --', 1);
    insRule.run(15, 'constructor', 1);
    insRule.run(15, 'unknown_metric', 1);

    const triggered = checkThresholds(db);
    expect(triggered).toBe(3);

    const alerts = db.prepare('SELECT metric, actual_value FROM alerts ORDER BY metric').all() as Array<{
      metric: string; actual_value: number;
    }>;
    expect(alerts).toEqual([
      { metric: 'cache_read_tokens', actual_value: 1000 },
      { metric: 'message_count', actual_value: 12 },
      { metric: 'total_tokens', actual_value: 2000 },
    ]);
  });
});
