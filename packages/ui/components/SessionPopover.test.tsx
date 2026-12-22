// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { SessionPopover } from './SessionPopover';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe('SessionPopover', () => {
  it('opens dialog, resumes and starts new sessions, handles errors, and closes on Escape / outside click', async () => {
    fetchMock
      .mockResolvedValueOnce({ json: async () => ({ success: true, command: 'tmux attach -t s1' }) })
      .mockResolvedValueOnce({ json: async () => ({ success: false, error: 'no tmux' }) })
      .mockRejectedValueOnce(new Error('network down'));

    render(
      <div>
        <button type="button">Outside</button>
        <SessionPopover
          sessionId="abcdef1234567890"
          project="-home-x-git-p"
          projectPath="/home/x/git/p"
          firstPrompt="Fix the build"
          messageCount={12}
          gitBranch="main"
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'abcdef12' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('"Fix the build"')).toBeTruthy();
    expect(screen.getByText('12 msgs')).toBeTruthy();
    expect(screen.getByText('main')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Yolo'));
    fireEvent.click(screen.getByRole('button', { name: 'Resume in tmux' }));
    await waitFor(() => expect(screen.getByText('tmux attach -t s1')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(screen.getByText('Error: no tmux')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Resume in tmux' }));
    await waitFor(() => expect(screen.getByText(/Error: Error: network down/)).toBeTruthy());

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'abcdef12' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders fallback label when sessionId is empty and omits boot buttons without projectPath', () => {
    render(<SessionPopover sessionId="" project="p" />);
    fireEvent.click(screen.getByRole('button', { name: 'Session' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume in tmux' })).toBeNull();
  });
});
