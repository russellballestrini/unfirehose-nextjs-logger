// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import {
  ENERGY_PROVIDER_NODES_KEY,
  parseProviderNodes,
  validateProviderNodeRows,
} from './EnergyProviderNodes';

let swrSettings: Record<string, string> | undefined;
let swrMeshHostnames: string[] = [];
const mutateMock = vi.fn();

vi.mock('swr', () => ({
  default: (key: string | null) => {
    if (key === '/api/settings') {
      return { data: swrSettings, error: undefined, mutate: mutateMock };
    }
    if (key?.startsWith('/api/mesh/history')) {
      return { data: { hostnames: swrMeshHostnames }, error: undefined, mutate: vi.fn() };
    }
    return { data: undefined, error: undefined, mutate: vi.fn() };
  },
}));

const { EnergyProviderNodes } = await import('./EnergyProviderNodes');

beforeEach(() => {
  swrSettings = {};
  swrMeshHostnames = ['cammy', 'ryu.local', 'gpu-4090'];
  mutateMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('parseProviderNodes', () => {
  it('parses valid JSON object and sorts providers alphabetically', () => {
    const raw = JSON.stringify({ ollama: 'ryu.local', qwen: 'gpu-4090' });
    expect(parseProviderNodes(raw)).toEqual([
      { provider: 'ollama', node: 'ryu.local' },
      { provider: 'qwen', node: 'gpu-4090' },
    ]);
  });

  it('returns empty list for missing, malformed, or non-object JSON', () => {
    expect(parseProviderNodes(undefined)).toEqual([]);
    expect(parseProviderNodes('')).toEqual([]);
    expect(parseProviderNodes('not-json')).toEqual([]);
    expect(parseProviderNodes('["a","b"]')).toEqual([]);
    expect(parseProviderNodes('null')).toEqual([]);
  });

  it('skips entries with empty keys or non-string values', () => {
    const raw = JSON.stringify({ qwen: ' gpu-4090 ', bad: 123, empty: '   ', '  ': 'cammy' });
    expect(parseProviderNodes(raw)).toEqual([{ provider: 'qwen', node: 'gpu-4090' }]);
  });
});

describe('validateProviderNodeRows', () => {
  it('accepts valid rows and trims whitespace', () => {
    const res = validateProviderNodeRows([
      { provider: ' qwen ', node: ' gpu-4090.local ' },
      { provider: 'vllm:local', node: 'cammy' },
    ]);
    expect(res).toEqual({
      ok: true,
      map: { qwen: 'gpu-4090.local', 'vllm:local': 'cammy' },
    });
  });

  it('rejects empty provider or node', () => {
    expect(validateProviderNodeRows([{ provider: '', node: 'cammy' }])).toEqual({
      ok: false,
      error: 'Row 1: provider name is required.',
    });
    expect(validateProviderNodeRows([{ provider: 'qwen', node: '   ' }])).toEqual({
      ok: false,
      error: 'Row 1: mesh node hostname is required.',
    });
  });

  it('rejects unsafe provider names and invalid hostnames', () => {
    const badProvider = validateProviderNodeRows([{ provider: '-bad;rm', node: 'cammy' }]);
    expect(badProvider.ok).toBe(false);

    const badHost = validateProviderNodeRows([{ provider: 'qwen', node: '-evil;host' }]);
    expect(badHost.ok).toBe(false);

    const spaceHost = validateProviderNodeRows([{ provider: 'qwen', node: 'bad host' }]);
    expect(spaceHost.ok).toBe(false);
  });

  it('rejects case-insensitive duplicate providers', () => {
    const res = validateProviderNodeRows([
      { provider: 'Qwen', node: 'gpu-4090' },
      { provider: 'qwen', node: 'ryu' },
    ]);
    expect(res).toEqual({
      ok: false,
      error: 'Row 2: duplicate provider "qwen".',
    });
  });
});

describe('EnergyProviderNodes component', () => {
  it('renders existing mappings and populates datalist from known mesh nodes', () => {
    const settings = {
      [ENERGY_PROVIDER_NODES_KEY]: JSON.stringify({ qwen: 'gpu-4090' }),
    };
    const { container } = render(<EnergyProviderNodes settings={settings} onSave={vi.fn()} />);

    expect(screen.getByDisplayValue('qwen')).toBeInTheDocument();
    expect(screen.getByDisplayValue('gpu-4090')).toBeInTheDocument();

    const options = [...container.querySelectorAll('datalist option')].map((o) => o.getAttribute('value'));
    expect(options).toEqual(['cammy', 'gpu-4090', 'ryu.local']);
    expect(screen.getByRole('button', { name: 'Save Mappings' })).toBeDisabled();
  });

  it('adds a row, validates bad input, and saves valid mappings via onSave', async () => {
    const onSave = vi.fn(async () => {});
    render(<EnergyProviderNodes settings={{}} onSave={onSave} />);

    expect(screen.getByText(/No provider-to-node mappings configured yet/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '+ Add Row' }));
    const providerInput = screen.getByLabelText('Provider for row 1');
    const nodeInput = screen.getByLabelText('Mesh node for row 1');

    // Attempt save with empty fields
    fireEvent.click(screen.getByRole('button', { name: 'Save Mappings' }));
    expect(screen.getByRole('alert')).toHaveTextContent('provider name is required');
    expect(onSave).not.toHaveBeenCalled();

    // Fill invalid hostname
    fireEvent.change(providerInput, { target: { value: 'qwen' } });
    fireEvent.change(nodeInput, { target: { value: 'bad host!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Mappings' }));
    expect(screen.getByRole('alert')).toHaveTextContent('not a valid hostname');
    expect(onSave).not.toHaveBeenCalled();

    // Fill valid hostname and save
    fireEvent.change(nodeInput, { target: { value: 'gpu-4090' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Mappings' }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        ENERGY_PROVIDER_NODES_KEY,
        JSON.stringify({ qwen: 'gpu-4090' }),
      );
    });
    expect(screen.getByRole('status')).toHaveTextContent('Saved provider node mapping');
  });

  it('removes a row and saves empty map via /api/settings when standalone', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    swrSettings = {
      [ENERGY_PROVIDER_NODES_KEY]: JSON.stringify({ ollama: 'ryu.local' }),
    };

    render(<EnergyProviderNodes />);
    expect(screen.getByDisplayValue('ollama')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Remove row 1'));
    expect(screen.queryByDisplayValue('ollama')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save Mappings' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/settings');
    expect(JSON.parse(String(init.body))).toEqual({
      action: 'set',
      key: ENERGY_PROVIDER_NODES_KEY,
      value: '{}',
    });
  });

  it('surfaces save errors without losing edited rows', async () => {
    const onSave = vi.fn(async () => {
      throw new Error('network down');
    });
    render(<EnergyProviderNodes settings={{}} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Row' }));
    fireEvent.change(screen.getByLabelText('Provider for row 1'), { target: { value: 'qwen' } });
    fireEvent.change(screen.getByLabelText('Mesh node for row 1'), { target: { value: 'cammy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Mappings' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to save provider node mapping.');
    });
    expect(screen.getByDisplayValue('qwen')).toBeInTheDocument();
  });
});
