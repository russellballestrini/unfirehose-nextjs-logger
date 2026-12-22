// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { PrivacyScrubber } from './PrivacyScrubber';

const DRY_RES = {
  ok: true,
  dryRun: true,
  blocksScanned: 120,
  blocksModified: 4,
  toolInputsModified: 2,
  sessionsModified: 1,
  piiReplacementsAdded: 0,
  totalReplacements: 9,
  replacementsByType: { api_key: 3, email: 4, custom: 2 },
};

const LIVE_RES = {
  ...DRY_RES,
  dryRun: false,
  piiReplacementsAdded: 9,
};

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe('PrivacyScrubber', () => {
  it('runs a dry-run scan with default options and custom terms', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => DRY_RES });
    render(<PrivacyScrubber />);

    const secretsBox = screen.getByRole('checkbox', { name: /API keys, tokens & secrets/ }) as HTMLInputElement;
    const pathsBox = screen.getByRole('checkbox', { name: /Obfuscate home paths/ }) as HTMLInputElement;
    expect(secretsBox.checked).toBe(true);
    expect(pathsBox.checked).toBe(false);

    fireEvent.click(pathsBox);
    fireEvent.change(screen.getByLabelText(/Custom terms/), { target: { value: 'AcmeCorp, SecretHost ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dry Run Scan' }));

    await waitFor(() => expect(screen.getByTestId('scrub-result')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/pii-backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includeSecrets: true,
        obfuscatePaths: true,
        customTerms: ['AcmeCorp', 'SecretHost'],
        dryRun: true,
      }),
    });

    const summary = screen.getByTestId('scrub-result').textContent!;
    expect(summary).toContain('Dry Run Scan complete (database unchanged)');
    expect(summary).toContain('api_key: 3');
    expect(summary).toContain('email: 4');
    expect(summary).toContain('custom: 2');
  });

  it('requires inline confirmation before scrubbing the database in place', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => LIVE_RES });
    render(<PrivacyScrubber />);

    fireEvent.click(screen.getByRole('button', { name: 'Scrub Database' }));
    expect(screen.getByTestId('scrub-confirm')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    // Cancel hides confirmation without calling API
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('scrub-confirm')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Confirm triggers live scrub
    fireEvent.click(screen.getByRole('button', { name: 'Scrub Database' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Scrub' }));

    await waitFor(() => expect(screen.getByTestId('scrub-result')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/pii-backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        includeSecrets: true,
        obfuscatePaths: false,
        customTerms: [],
        dryRun: false,
      }),
    });
    expect(screen.getByTestId('scrub-result').textContent).toContain('Database scrub complete');
  });

  it('displays API error messages', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'PII backfill failed' }) });
    render(<PrivacyScrubber />);

    fireEvent.click(screen.getByRole('button', { name: 'Dry Run Scan' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('PII backfill failed'));
  });
});
