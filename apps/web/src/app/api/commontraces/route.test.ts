import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStatus = vi.fn();
const mockResolveCreds = vi.fn();
const mockPrepare = vi.fn();
const mockUpload = vi.fn();
const mockDelete = vi.fn();
const mockRecord = vi.fn();
const mockRemove = vi.fn();
const mockSave = vi.fn();
const mockDisconnect = vi.fn();

vi.mock('@unturf/unfirehose/db/schema', () => ({
  getDb: () => ({}),
}));

vi.mock('@/lib/commontraces', () => ({
  getCommonTracesStatus: (...a: unknown[]) => mockStatus(...a),
  resolveCommonTracesCredentials: (...a: unknown[]) => mockResolveCreds(...a),
  prepareCommonTraces: (...a: unknown[]) => mockPrepare(...a),
  uploadToCommonTraces: (...a: unknown[]) => mockUpload(...a),
  deleteFromCommonTraces: (...a: unknown[]) => mockDelete(...a),
  recordCommonTracesUpload: (...a: unknown[]) => mockRecord(...a),
  removeCommonTracesUpload: (...a: unknown[]) => mockRemove(...a),
  saveCommonTracesSettings: (...a: unknown[]) => mockSave(...a),
  disconnectCommonTraces: (...a: unknown[]) => mockDisconnect(...a),
  startDeviceLogin: vi.fn(async () => ({ device_code: 'd1', user_code: 'WXYZ', url: 'https://commontraces.org/device', expires_in: 600, interval: 2 })),
  pollDeviceLogin: vi.fn(async () => ({ status: 'approved', accountName: 'fox' })),
}));

const { GET, POST } = await import('./route');

function makeReq(body: Record<string, unknown>) {
  return {
    json: async () => body,
  } as never;
}

describe('/api/commontraces', () => {
  beforeEach(() => {
    mockStatus.mockReturnValue({
      configured: true,
      source: 'settings',
      site: 'https://commontraces.org',
      accountName: 'fox',
      maskedToken: '****1234',
      defaultObfuscatePaths: true,
      uploads: [],
    });
    mockResolveCreds.mockReturnValue({
      site: 'https://commontraces.org',
      token: 'ct_live_1234',
      source: 'settings',
      accountName: 'fox',
    });
    mockPrepare.mockReturnValue({
      dryRun: {
        stats: { sessionsScanned: 1, examples: 1, turns: 2, messages: 4, toolCalls: 1, turnsDroppedForToolErrors: 0, skipped: {}, redactions: { api_key: 1 }, redactionsTotal: 1 },
        redactionPreviews: [{ kind: 'api_key', token: '[REDACTED_API_KEY]', snippet: 'key=[REDACTED_API_KEY]' }],
        suspiciousFindings: [],
      },
      traces: [{ sessionId: 'sess-1', title: 'Fix tests', jsonl: '{"role":"user","content":"hi"}\n', bytes: 31, turns: 1, messages: 1 }],
    });
    mockUpload.mockResolvedValue({ id: 'tr99', reviewUrl: 'https://commontraces.org/item/tr99' });
    mockDelete.mockResolvedValue({ id: 'tr99', deleted: true, was: 'draft' });
    mockRemove.mockReturnValue([]);
  });

  it('GET returns masked connection status', async () => {
    const res = await GET();
    const data = await res.json();
    expect(data.configured).toBe(true);
    expect(data.maskedToken).toBe('****1234');
  });

  it('POST preview sanitizes locally without calling upload', async () => {
    mockUpload.mockClear();
    const res = await POST(makeReq({ action: 'preview', sessionId: 'sess-1' }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.traces).toHaveLength(1);
    expect(data.stats.redactionsTotal).toBe(1);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('POST upload returns 401 when not connected', async () => {
    mockResolveCreds.mockReturnValueOnce(null);
    const res = await POST(makeReq({ action: 'upload', sessionId: 'sess-1' }));
    expect(res.status).toBe(401);
  });

  it('POST upload sanitizes and uploads draft to commontraces.org and records history', async () => {
    const res = await POST(makeReq({ action: 'upload', sessionId: 'sess-1', title: 'Custom title', outcome: 'success' }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.uploaded[0].reviewUrl).toBe('https://commontraces.org/item/tr99');
    expect(mockRecord).toHaveBeenCalled();
  });

  it('POST delete removes trace from commontraces.org and local history', async () => {
    const res = await POST(makeReq({ action: 'delete', id: 'tr99' }));
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.deleted).toBe(true);
    expect(mockDelete).toHaveBeenCalledWith({ site: 'https://commontraces.org', token: 'ct_live_1234', id: 'tr99' });
    expect(mockRemove).toHaveBeenCalledWith('tr99');
  });
});
