// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('swr', () => ({
  default: () => ({ data: { harnesses: ['agnt', 'claude-code'], models: ['demo-model'] }, error: undefined, isLoading: false, mutate: vi.fn() }),
}));

const { TrainingExport, trainingExportQuery, EMPTY_TRAINING_FORM } = await import('./TrainingExport');

const DRY = {
  stats: {
    sessionsScanned: 9, examples: 7, turns: 14, messages: 84, toolCalls: 28, turnsDroppedForToolErrors: 1,
    skipped: { toolErrors: 1, tooFewTurns: 1, tooManyTurns: 0, empty: 0 },
    redactions: { home_path: 12, api_key: 2 }, redactionsTotal: 14,
  },
  bytes: 20480,
  redactionPreviews: [
    { kind: 'api_key', token: '__API_KEY_1__', snippet: 'key is __API_KEY_1__ here' },
  ],
  suspiciousFindings: [
    { masked: 'zQ9#…*cF7', entropy: 4.82, snippet: 'leftover zQ9#…*cF7 in config' },
  ],
};

const CANDIDATES = {
  candidates: [
    {
      sessionUuid: 'sess-aaa-1111',
      harness: 'claude-code',
      model: 'demo-model',
      turns: 5,
      recoveredErrors: 2,
      secretAlerts: 0,
      score: 45,
      recommended: true,
    },
    {
      sessionUuid: 'sess-bbb-2222',
      harness: 'agnt',
      model: 'demo-model',
      turns: 2,
      calibrationBucket: 'sycophancy_risk',
      recoveredErrors: 0,
      secretAlerts: 1,
      score: -35,
      recommended: false,
    },
    {
      sessionUuid: 'sess-ccc-3333',
      harness: 'agnt',
      model: 'demo-model',
      turns: 2,
      calibrationBucket: 'prose_only',
      recoveredErrors: 0,
      secretAlerts: 0,
      score: -4,
      recommended: false,
    },
  ],
};

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => { cleanup(); fetchMock.mockReset(); });

describe('trainingExportQuery', () => {
  it('leaves defaults out and names every filter set', () => {
    expect(trainingExportQuery('-home-x-git-p', EMPTY_TRAINING_FORM)).toBe('project=-home-x-git-p');
    expect(trainingExportQuery('p', {
      ...EMPTY_TRAINING_FORM,
      model: 'm',
      harness: 'agnt',
      from: '2026-10-01',
      to: '2026-10-23',
      toolErrors: 'session',
      minTurns: '2',
      maxTurns: '40',
      reasoning: true,
      tools: false,
      metadata: true,
    }, true))
      .toBe('project=p&model=m&harness=agnt&from=2026-10-01&to=2026-10-23&toolErrors=session&minTurns=2&maxTurns=40&reasoning=1&tools=0&metadata=1&dryRun=1');
  });

  it('encodes agent-traces format, path obfuscation, sealed thinking, custom terms, and sessionIds', () => {
    const q = trainingExportQuery('p', {
      ...EMPTY_TRAINING_FORM,
      format: 'agent-traces',
      license: 'apache-2.0',
      obfuscatePaths: true,
      includeSealedThinking: true,
      customTerms: 'AcmeCorp, internal-host ',
      sessionIds: ['s1', 's2'],
    });
    const params = new URLSearchParams(q);
    expect(params.get('format')).toBe('agent-traces');
    expect(params.get('license')).toBe('apache-2.0');
    expect(params.get('obfuscatePaths')).toBe('1');
    expect(params.get('includeSealedThinking')).toBe('1');
    expect(params.get('customTerms')).toBe('AcmeCorp,internal-host');
    expect(params.get('sessionIds')).toBe('s1,s2');
  });
});

describe('TrainingExport', () => {
  it('previews counts, masked redactions, suspicious findings, and offers download', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => DRY });
    render(<TrainingExport project="-home-x-git-p" />);
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull();
    expect(screen.getByRole('option', { name: 'demo-model' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByTestId('training-preview')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/training-export?project=-home-x-git-p&dryRun=1');
    const preview = screen.getByTestId('training-preview').textContent!;
    expect(preview).toContain('7 of 9 sessions');
    expect(preview).toContain('home_path12');
    expect(preview).toContain('api_key2');
    expect(preview).toContain('20.0 KB');
    expect(screen.getByTestId('redaction-previews').textContent).toContain('__API_KEY_1__');
    expect(screen.getByTestId('suspicious-findings').textContent).toContain('zQ9#…*cF7');
    expect(screen.getByTestId('suspicious-findings').textContent).toContain('4.82 bits');
    expect(screen.queryByTestId('hf-command-snippet')).toBeNull();
    expect(screen.getByRole('link', { name: /Download/ }).getAttribute('href')).toBe('/api/training-export?project=-home-x-git-p');

    // A changed filter is a different file: the preview no longer describes it.
    fireEvent.click(screen.getByRole('checkbox', { name: 'reasoning' }));
    expect(screen.queryByTestId('training-preview')).toBeNull();
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull();
  });

  it('supports format switch to agent-traces, custom terms, obfuscatePaths, and local HF snippet', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => DRY });
    render(<TrainingExport project="proj-1" />);

    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'agent-traces' } });
    fireEvent.change(screen.getByLabelText('License'), { target: { value: 'mit' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Obfuscate paths' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Preserve sealed thinking' }));
    fireEvent.change(screen.getByLabelText('Custom redaction terms'), { target: { value: 'Falcon, SecretCo' } });

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByTestId('hf-command-snippet')).toBeTruthy());

    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toContain('format=agent-traces');
    expect(calledUrl).toContain('license=mit');
    expect(calledUrl).toContain('obfuscatePaths=1');
    expect(calledUrl).toContain('includeSealedThinking=1');
    expect(calledUrl).toContain('customTerms=Falcon%2CSecretCo');
    expect(screen.getByTestId('hf-command-snippet').textContent).toContain('hf upload');
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  });

  it('loads triage candidates, displays badges, and passes selected sessionIds to preview', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => CANDIDATES })
      .mockResolvedValueOnce({ ok: true, json: async () => DRY });

    render(<TrainingExport project="proj-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Triage sessions' }));

    await waitFor(() => expect(screen.getByLabelText('Select session sess-aaa-1111')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/training-export?candidates=1&project=proj-1');
    expect(screen.getByText('2 recovered')).toBeTruthy();
    expect(screen.getByText('1 secret alert')).toBeTruthy();
    expect(screen.getByText('sycophancy risk')).toBeTruthy();
    expect(screen.getByText('prose-only')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Select session sess-aaa-1111'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

    await waitFor(() => expect(screen.getByTestId('training-preview')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith('/api/training-export?project=proj-1&sessionIds=sess-aaa-1111&dryRun=1');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByTestId('training-preview')).toBeNull();
  });

  it('says what went wrong', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: 'from is not a date' }) });
    render(<TrainingExport project="p" />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByText('from is not a date')).toBeTruthy());
  });
});
