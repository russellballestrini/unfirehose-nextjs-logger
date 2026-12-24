// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { MemoryCollectionSummary, MemoryFile } from '@/lib/memories';

interface MockIndex {
  claudeProjects: MemoryCollectionSummary[];
  otherHarnesses: MemoryCollectionSummary[];
  houses: MemoryCollectionSummary[];
  backupDir: string;
}

let indexData: MockIndex | undefined;
let detailFiles: MemoryFile[] = [];
const mutateIndex = vi.fn(async () => undefined);
const mutateDetail = vi.fn(async () => undefined);

vi.mock('swr', () => ({
  default: (key: string | null) => {
    if (!key) return { data: undefined, isLoading: false, mutate: mutateDetail };
    if (key === '/api/memories') {
      return { data: indexData, isLoading: false, mutate: mutateIndex };
    }
    return { data: { files: detailFiles }, isLoading: false, mutate: mutateDetail };
  },
}));

vi.mock('@unturf/unfirehose-ui/PageContext', () => ({
  PageContext: () => null,
}));

const MemoriesPage = (await import('./page')).default;

const sampleIndex = (): MockIndex => ({
  backupDir: '/home/demo/.unfirehose/memories',
  houses: [
    {
      scope: 'house',
      name: 'demo-house',
      label: 'demo-house',
      originalPath: '/home/demo/.unfirehose/memories/demo-house',
      fileCount: 2,
      totalBytes: 86,
      updatedAt: '2026-12-24T10:00:00Z',
      backedUp: true,
    },
  ],
  claudeProjects: [
    {
      scope: 'claude',
      name: '-home-demo-git-alpha',
      label: 'alpha',
      originalPath: '/home/demo/git/alpha',
      fileCount: 3,
      totalBytes: 120,
      updatedAt: '2026-12-24T09:00:00Z',
      backedUp: false,
      houseName: 'alpha',
    },
  ],
  otherHarnesses: [
    {
      scope: 'uncloseai',
      name: 'beta',
      label: 'beta',
      originalPath: '/home/demo/.uncloseai/memory/beta/memory.jsonl',
      fileCount: 1,
      totalBytes: 64,
      updatedAt: '2026-12-24T08:00:00Z',
      backedUp: false,
      houseName: 'uncloseai-beta',
    },
  ],
});

const sampleFiles = (): MemoryFile[] => [
  {
    file: 'MEMORY.md',
    content: '# Project Memory\n\nKeep tests deterministic and fast.\n',
    bytes: 51,
    updatedAt: '2026-12-24T10:00:00Z',
  },
  {
    file: 'notes.md',
    content: '## Notes\n\n- Check dark mode tokens\n',
    bytes: 35,
    updatedAt: '2026-12-24T09:30:00Z',
  },
];

describe('MemoriesPage', () => {
  beforeEach(() => {
    indexData = sampleIndex();
    detailFiles = sampleFiles();
    mutateIndex.mockClear();
    mutateDetail.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, filesCopied: 2, projectsBackedUp: 2, destination: '/home/demo/.unfirehose/memories' }),
      })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders stat cards, Markdown preview, and switches to edit + save', async () => {
    const { getByText, getByRole, getByLabelText, queryByText } = render(<MemoriesPage />);

    expect(getByRole('heading', { level: 1, name: 'Memories' })).toBeTruthy();
    expect(getByText('Backed-up Houses')).toBeTruthy();
    expect(getByText('Needs Backup')).toBeTruthy();
    // Markdown preview renders heading from MEMORY.md
    expect(getByText('Project Memory')).toBeTruthy();
    expect(getByText('Keep tests deterministic and fast.')).toBeTruthy();

    // Switch to Edit mode and modify content
    fireEvent.click(getByRole('tab', { name: 'Edit' }));
    const editor = getByLabelText('Edit MEMORY.md') as HTMLTextAreaElement;
    expect(editor.value).toContain('Keep tests deterministic');
    fireEvent.change(editor, { target: { value: '# Updated\n\nSaved content.\n' } });
    expect(getByText(/Unsaved edits/)).toBeTruthy();

    fireEvent.click(getByRole('button', { name: 'Save MEMORY.md' }));
    await waitFor(() => {
      expect(getByText('Saved MEMORY.md')).toBeTruthy();
    });
    expect(queryByText(/Unsaved edits/)).toBeNull();
  });

  it('filters collections by scope tab and search query', () => {
    const { getByRole, getByLabelText, queryByText, getByText } = render(<MemoriesPage />);

    fireEvent.click(getByRole('tab', { name: /Claude/ }));
    expect(getByText('alpha')).toBeTruthy();
    expect(queryByText('beta')).toBeNull();

    fireEvent.click(getByRole('tab', { name: /All/ }));
    const search = getByLabelText('Filter memory collections');
    fireEvent.change(search, { target: { value: 'beta' } });
    expect(getByText('beta')).toBeTruthy();
    expect(queryByText('alpha')).toBeNull();
  });

  it('shows EmptyState when no memory collections exist', () => {
    indexData = {
      backupDir: '/home/demo/.unfirehose/memories',
      houses: [],
      claudeProjects: [],
      otherHarnesses: [],
    };
    detailFiles = [];

    const { getByText } = render(<MemoriesPage />);
    expect(getByText('No agent memories found yet.')).toBeTruthy();
  });
});
