import { homedir } from 'os';
import path from 'path';

const CLAUDE_DIR = path.join(homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

function assertSafeSegment(value: string, label: string): void {
  if (!value || value === '.' || value === '..' || /[/\\\0]/.test(value)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
}

function assertInsideRoot(baseRoot: string, targetPath: string): string {
  const base = path.resolve(baseRoot);
  const resolved = path.resolve(targetPath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path escapes base root: ${targetPath}`);
  }
  return resolved;
}

export const claudePaths = {
  root: CLAUDE_DIR,
  projects: PROJECTS_DIR,
  statsCache: path.join(CLAUDE_DIR, 'stats-cache.json'),
  history: path.join(CLAUDE_DIR, 'history.jsonl'),
  debug: path.join(CLAUDE_DIR, 'debug'),
  todos: path.join(CLAUDE_DIR, 'todos'),
  tasks: path.join(CLAUDE_DIR, 'tasks'),
  plans: path.join(CLAUDE_DIR, 'plans'),

  projectDir(projectName: string) {
    assertSafeSegment(projectName, 'projectName');
    return assertInsideRoot(PROJECTS_DIR, path.join(PROJECTS_DIR, projectName));
  },

  sessionsIndex(projectName: string) {
    return assertInsideRoot(PROJECTS_DIR, path.join(this.projectDir(projectName), 'sessions-index.json'));
  },

  sessionFile(projectName: string, sessionId: string) {
    const projDir = this.projectDir(projectName);
    const parts = sessionId.split('/');
    for (const part of parts) assertSafeSegment(part, 'sessionId segment');
    if (parts.length > 1) {
      const parent = parts.shift()!;
      const agent = parts.pop()!;
      return assertInsideRoot(
        PROJECTS_DIR,
        path.join(projDir, parent, 'subagents', ...parts, `agent-${agent}.jsonl`),
      );
    }
    return assertInsideRoot(PROJECTS_DIR, path.join(projDir, `${parts[0]}.jsonl`));
  },

  subagentsDir(projectName: string, sessionId: string) {
    assertSafeSegment(sessionId, 'sessionId');
    return assertInsideRoot(PROJECTS_DIR, path.join(this.projectDir(projectName), sessionId, 'subagents'));
  },

  // Large tool outputs Claude Code spills to disk. The transcript keeps only a
  // path, so these die with the 30-day cleanupPeriodDays sweep and leave the
  // archived message pointing at nothing. We copy them into our blob store.
  toolResultsDir(projectName: string, sessionId: string) {
    assertSafeSegment(sessionId, 'sessionId');
    return assertInsideRoot(PROJECTS_DIR, path.join(this.projectDir(projectName), sessionId, 'tool-results'));
  },

  memory(projectName: string) {
    return assertInsideRoot(PROJECTS_DIR, path.join(this.projectDir(projectName), 'memory', 'MEMORY.md'));
  },
};

// Re-export from canonical location
export { decodeProjectName, encodeProjectName, resolveProjectPath } from './project-name';
