// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { FleetResponse } from '@/lib/fleet';

let swrData: FleetResponse | undefined;
let swrError: Error | undefined;
let swrLoading = false;
const requestedKeys: string[] = [];

vi.mock('swr', () => ({
  default: (key: string) => {
    requestedKeys.push(key);
    return { data: swrData, error: swrError, isLoading: swrLoading, mutate: vi.fn() };
  },
}));

const FleetPage = (await import('./page')).default;

const SAMPLE_FLEET: FleetResponse = {
  range: '7d',
  localHost: 'workstation',
  filters: { host: null, seat: null },
  summary: {
    activeHosts: 2,
    activeSeats: 3,
    fleetSeats: 2,
    sessions: 5,
    messages: 42,
    totalTokens: 125_000,
    inputTokens: 90_000,
    outputTokens: 35_000,
    costUSD: 1.45,
    measuredCostUSD: 0.45,
    energyCostUSD: 0.02,
  },
  availableHosts: ['cammy', 'workstation'],
  availableSeats: ['local', 'worker_001', 'worker_002'],
  hosts: [
    {
      host: 'cammy',
      seatCount: 1,
      replicated: true,
      sessions: 2,
      messages: 20,
      totalTokens: 80_000,
      costUSD: 0.95,
      measuredCostUSD: 0.45,
      energyCostUSD: 0,
      lastActive: '2026-11-30T15:00:00Z',
    },
    {
      host: 'workstation',
      seatCount: 2,
      replicated: false,
      sessions: 3,
      messages: 22,
      totalTokens: 45_000,
      costUSD: 0.5,
      measuredCostUSD: 0,
      energyCostUSD: 0.02,
      lastActive: '2026-11-30T14:00:00Z',
    },
  ],
  seats: [
    {
      host: 'cammy',
      seat: 'worker_002',
      origin: 'replicated',
      sessions: 2,
      messages: 20,
      inputTokens: 60_000,
      outputTokens: 20_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 80_000,
      costUSD: 0.95,
      measuredCostUSD: 0.45,
      energyCostUSD: 0,
      harnesses: ['uncloseai'],
      models: ['claude-sonnet-4-6'],
      missions: ['software_factory'],
      lastActive: '2026-11-30T15:00:00Z',
    },
    {
      host: 'workstation',
      seat: 'worker_001',
      origin: 'fleet-worker',
      sessions: 1,
      messages: 10,
      inputTokens: 15_000,
      outputTokens: 5_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 20_000,
      costUSD: 0.2,
      measuredCostUSD: 0,
      energyCostUSD: 0.02,
      harnesses: ['uncloseai'],
      models: ['qwen3-27b'],
      missions: ['software_factory'],
      lastActive: '2026-11-30T14:00:00Z',
    },
  ],
  recentSessions: [
    {
      sessionUuid: 'sess-cammy-1',
      displayName: 'Fix fleet telemetry replication',
      projectName: 'uncloseai:home-user-proj',
      projectDisplayName: 'proj',
      host: 'cammy',
      seat: 'worker_002',
      origin: 'replicated',
      mission: 'software_factory',
      run: '2026-11-30_a',
      harness: 'uncloseai',
      models: ['claude-sonnet-4-6'],
      messages: 20,
      inputTokens: 60_000,
      outputTokens: 20_000,
      totalTokens: 80_000,
      costUSD: 0.95,
      measuredCostUSD: 0.45,
      energyCostUSD: 0,
      lastActive: '2026-11-30T15:00:00Z',
    },
  ],
  truncated: false,
};

beforeEach(() => {
  swrData = SAMPLE_FLEET;
  swrError = undefined;
  swrLoading = false;
  requestedKeys.length = 0;
  localStorage.clear();
});

afterEach(cleanup);

describe('FleetPage', () => {
  it('renders summary cards, host/seat breakdown, and recent session links', () => {
    render(<FleetPage />);

    expect(screen.getByRole('heading', { name: 'Fleet' })).toBeInTheDocument();
    expect(screen.getByText('Active Hosts')).toBeInTheDocument();
    expect(screen.getByText('Active Seats')).toBeInTheDocument();
    expect(screen.getByText('$1.45')).toBeInTheDocument();
    expect(screen.getByText('125.0K')).toBeInTheDocument();

    expect(screen.getByRole('table', { name: 'Fleet hosts and seats breakdown' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Recent fleet sessions' })).toBeInTheDocument();

    const sessionLink = screen.getByRole('link', { name: 'Fix fleet telemetry replication' });
    expect(sessionLink).toHaveAttribute('href', '/projects/uncloseai%3Ahome-user-proj/sess-cammy-1');
  });

  it('updates API query when clicking host, seat, and range filters', () => {
    render(<FleetPage />);

    const hostGroup = screen.getByRole('group', { name: 'Hosts' });
    const cammyChip = [...hostGroup.querySelectorAll('button')].find((b) => b.textContent === 'cammy')!;
    fireEvent.click(cammyChip);
    expect(requestedKeys[requestedKeys.length - 1]).toContain('host=cammy');

    const seatGroup = screen.getByRole('group', { name: 'Seats' });
    const workerChip = [...seatGroup.querySelectorAll('button')].find((b) => b.textContent === 'worker_002')!;
    fireEvent.click(workerChip);
    expect(requestedKeys[requestedKeys.length - 1]).toContain('seat=worker_002');

    // Clear filters
    fireEvent.click(screen.getByRole('button', { name: 'Clear host & seat filters' }));
    expect(requestedKeys[requestedKeys.length - 1]).not.toContain('host=');
    expect(requestedKeys[requestedKeys.length - 1]).not.toContain('seat=');
  });

  it('shows empty state when no seats are active and error state on failure', () => {
    swrData = {
      ...SAMPLE_FLEET,
      seats: [],
      hosts: [],
      recentSessions: [],
      availableHosts: [],
      availableSeats: [],
      summary: {
        activeHosts: 0,
        activeSeats: 0,
        fleetSeats: 0,
        sessions: 0,
        messages: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUSD: 0,
        measuredCostUSD: 0,
        energyCostUSD: 0,
      },
    };
    const { rerender } = render(<FleetPage />);
    expect(screen.getByText('No fleet activity recorded in this window.')).toBeInTheDocument();

    swrData = undefined;
    swrError = new Error('boom');
    rerender(<FleetPage />);
    expect(screen.getByText('Fleet activity could not be loaded.')).toBeInTheDocument();
  });
});
