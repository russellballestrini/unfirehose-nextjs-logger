// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ActivityTab } from './page';

afterEach(cleanup);

describe('ActivityTab', () => {
  it('renders recent prompt-commit rows across all git statuses', () => {
    const now = new Date().toISOString();
    render(
      <ActivityTab
        project="-home-x-git-p"
        decodedProject="/home/x/git/p"
        activityData={{
          recentPrompts: [
            { sessionId: 's1', prompt: 'Fix auth', response: 'Done fixing auth.', timestamp: now, gitStatus: 'committed' },
            { sessionId: 's2', prompt: 'Add tests', response: 'Added unit tests.', timestamp: now, gitStatus: 'uncommitted' },
            { sessionId: 's3', prompt: 'Bump version', timestamp: now, gitStatus: 'unpushed' },
            { sessionId: 's4', prompt: 'Inspect logs', timestamp: now, gitStatus: 'clean' },
          ],
        }}
      />,
    );

    expect(screen.getByText('Fix auth')).toBeTruthy();
    expect(screen.getByText('Done fixing auth.')).toBeTruthy();
    expect(screen.getByText('committed')).toBeTruthy();
    expect(screen.getByText('uncommitted')).toBeTruthy();
    expect(screen.getByText('unpushed')).toBeTruthy();
    expect(screen.getByText('clean')).toBeTruthy();
  });

  it('shows empty message when there are no recent prompts', () => {
    render(<ActivityTab project="-home-x-git-p" decodedProject="/home/x/git/p" activityData={{ recentPrompts: [] }} />);
    expect(screen.getByText(/Recent Prompt-Commit Activity/)).toBeTruthy();
  });
});
