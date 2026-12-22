// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

let mockSwrData: unknown = undefined;
vi.mock('swr', () => ({
  default: (key: string) => ({ data: typeof mockSwrData === 'function' ? mockSwrData(key) : mockSwrData }),
}));

import { HarnessPicker } from './HarnessPicker';

afterEach(() => {
  cleanup();
  mockSwrData = undefined;
});

describe('HarnessPicker', () => {
  it('renders inline harness selector, custom command input, and local + cloud models', () => {
    let seenUrl = '';
    mockSwrData = (url: string) => {
      seenUrl = url;
      return {
        selectable: true,
        host: 'ryu.foxhop.net',
        models: [
          { id: 'lfm3-1.7b-q4km', local: true, active: true },
          { id: 'claude-sonnet', local: false, providers: ['anthropic'] },
          { id: 'gpt-5', local: false },
        ],
      };
    };

    const setHarness = vi.fn();
    const setCustomCmd = vi.fn();
    const setModel = vi.fn();
    render(
      <HarnessPicker
        harness="custom"
        setHarness={setHarness}
        customCmd="my-cmd"
        setCustomCmd={setCustomCmd}
        model=""
        setModel={setModel}
        target="ryu.foxhop.net"
      />,
    );

    expect(seenUrl).toContain('host=ryu.foxhop.net');
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
    expect(setHarness).toHaveBeenCalledWith('codex');

    fireEvent.change(screen.getByLabelText('Custom command'), { target: { value: 'new-cmd' } });
    expect(setCustomCmd).toHaveBeenCalledWith('new-cmd');

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'lfm3-1.7b-q4km' } });
    expect(setModel).toHaveBeenCalledWith('lfm3-1.7b-q4km');
    expect(screen.getByText(/harness default — lfm3-1.7b-q4km/)).toBeTruthy();
    expect(screen.getByText(/claude-sonnet\s+\[anthropic\]/)).toBeTruthy();
  });

  it('renders stacked layout and error fallback when model listing fails', () => {
    mockSwrData = { selectable: true, error: 'ssh timeout', models: [] };
    render(
      <HarnessPicker
        harness="custom"
        setHarness={vi.fn()}
        setCustomCmd={vi.fn()}
        model=""
        setModel={vi.fn()}
        probeLocally
        target="remote-box"
        layout="stacked"
      />,
    );

    expect(screen.getByText('Command')).toBeTruthy();
    expect(screen.getByText('harness default (list unavailable)')).toBeTruthy();
    expect(screen.getByLabelText('Model').getAttribute('title')).toContain('ssh timeout');
  });
});
