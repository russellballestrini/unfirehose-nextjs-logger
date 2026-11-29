// @vitest-environment jsdom
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

/**
 * Settings, which is a page of writes.
 *
 * Nothing here reports; every control changes something the rest of the
 * dashboard reads. The save is optimistic — it merges into the SWR cache
 * without revalidating, deliberately, so a text input does not reset out
 * from under someone mid-type — which means a save that never reached the
 * server looks exactly like one that did.
 *
 * The vault is mocked as unlocked. No key material is real.
 */

let settings: Record<string, string>;
vi.mock('swr', () => {
  const useSWR = (key: string) => ({
    data: key?.startsWith('/api/settings') ? settings
      : key?.startsWith('/api/llm/providers') ? { providers: [
          { id: 'claude-max', name: 'Claude Max', source: 'filesystem', ready: true },
          { id: 'qwen-mesh', name: 'Qwen on our mesh', source: 'mesh', ready: true },
        ] }
      : undefined,
    error: undefined, isLoading: false, mutate: vi.fn(),
  });
  return { default: useSWR, useSWRConfig: () => ({ mutate: vi.fn() }), mutate: vi.fn() };
});

const vaultKeys: Record<string, string> = {};
const preferred: string[] = [];
const vaultState = {
  ready: true,
  unlocked: true,
  exists: true,
  create: vi.fn<(pw: string) => Promise<void>>(async () => {}),
  unlock: vi.fn<(pw: string) => Promise<boolean>>(async () => true),
  lock: vi.fn(),
};
vi.mock('@unturf/unfirehose-ui/VaultProvider', () => ({
  useVault: () => ({
    ready: vaultState.ready,
    unlocked: vaultState.unlocked,
    exists: vaultState.exists,
    data: {},
    getKey: (id: string) => vaultKeys[id] ?? '',
    setKey: (id: string, v: string) => { vaultKeys[id] = v; },
    removeKey: (id: string) => { delete vaultKeys[id]; },
    setPreferred: (id: string) => { preferred.push(id); },
    lock: () => vaultState.lock(),
    unlock: (pw: string) => vaultState.unlock(pw),
    create: (pw: string) => vaultState.create(pw),
  }),
  VaultProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings', useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/UPlotTimeChart', () => ({ UPlotTimeChart: () => null, default: () => null }));

const SettingsPage = (await import('./page')).default;

/** Every setting written, as [key, value] in order. */
const saved = () => (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
  .filter(([url]) => String(url) === '/api/settings')
  .map(([, init]) => JSON.parse((init as { body: string }).body))
  .filter(b => b.action === 'set')
  .map(b => [b.key, b.value] as [string, string]);

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, addEventListener() {}, removeEventListener() {},
  })) as never;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 1024 });
});

beforeEach(() => {
  vaultState.ready = true;
  vaultState.unlocked = true;
  vaultState.exists = true;
  vaultState.create = vi.fn<(pw: string) => Promise<void>>(async () => {});
  vaultState.unlock = vi.fn<(pw: string) => Promise<boolean>>(async () => true);
  vaultState.lock = vi.fn();
  settings = {
    unfirehose_display_name: 'fox', theme_accent_color: '#d40000',
    llm_commit_endpoint: '', llm_commit_model: '', display_currency: 'USD',
  };
  vaultKeys.openai = ''; preferred.length = 0;
  global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' })) as never;
});
afterEach(cleanup);

const show = async () => {
  const view = render(<SettingsPage />);
  await act(async () => { await Promise.resolve(); });
  return view;
};

const tab = async (name: string) => {
  const el = [...document.querySelectorAll('button')].find(b => b.textContent?.trim().endsWith(name));
  await act(async () => { el!.click(); });
};

const byText = (s: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === s);

describe('settings', () => {
  it('opens on General with the values it was given', async () => {
    await show();
    expect(screen.getByDisplayValue('fox')).toBeInTheDocument();
  });

  it('writes a setting through the same action for every control', async () => {
    // One action name, one route. A second shape here is a second thing to
    // keep in step with the reader.
    await show();
    const input = screen.getByDisplayValue('fox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'russell' } });
    fireEvent.blur(input);
    await waitFor(() => expect(saved()).toContainEqual(['unfirehose_display_name', 'russell']));
  });

  it('confirms a save, since the page shows no other sign of one', async () => {
    await show();
    const input = screen.getByDisplayValue('fox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'russell' } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument());
  });

  it('moves between tabs', async () => {
    await show();
    await tab('Appearance');
    await tab('Mesh');
    await tab('API Keys');
    expect(screen.getByText('LLM Providers')).toBeInTheDocument();
  });
});

describe('LLM providers', () => {
  const openTab = async () => { await show(); await tab('API Keys'); };

  it('lists providers found on this machine, and does not ask for a key for them', async () => {
    // A Claude Max token already on disk needs nothing typed in. Showing a
    // key field for it invites someone to paste one that is never used.
    await openTab();
    expect(screen.getByText('Auto-detected')).toBeInTheDocument();
    expect(screen.getByText('Claude Max')).toBeInTheDocument();
  });

  it('fills in the endpoint when a preset is chosen', async () => {
    // Typing an endpoint by hand is where a wrong path gets in, and a
    // wrong path fails as an auth error.
    await openTab();
    await act(async () => { byText('OpenAI')!.click(); });
    await waitFor(() => expect(saved()).toContainEqual(
      ['llm_commit_endpoint', 'https://api.openai.com/v1/chat/completions'],
    ));
  });

  it('sets a default model with the endpoint, so the pair is never half-configured', async () => {
    await openTab();
    await act(async () => { byText('OpenAI')!.click(); });
    await waitFor(() => expect(saved()).toContainEqual(['llm_commit_model', 'gpt-4o-mini']));
  });

  it('remembers which provider was chosen', async () => {
    await openTab();
    await act(async () => { byText('Groq')!.click(); });
    expect(preferred).toContain('groq');
  });

  it('leaves the endpoint blank for a custom provider rather than inventing one', async () => {
    await openTab();
    await act(async () => { byText('Custom endpoint')!.click(); });
    expect(saved().some(([k]) => k === 'llm_commit_endpoint')).toBe(false);
  });

  it('clearing a provider removes its endpoint, model and key together', async () => {
    // Leaving any one of the three behind is a half-configured provider
    // that fails at call time rather than here.
    settings.llm_commit_endpoint = 'https://api.openai.com/v1/chat/completions';
    settings.llm_commit_model = 'gpt-4o-mini';
    vaultKeys.openai = 'sk-fake-for-tests';
    await openTab();
    await act(async () => { byText('Clear')!.click(); });
    expect(saved()).toEqual(expect.arrayContaining([
      ['llm_commit_endpoint', ''], ['llm_commit_model', ''],
    ]));
    expect(vaultKeys.openai).toBeUndefined();
  });

  it('recognises a configured endpoint as its preset rather than as custom', async () => {
    // A key is stored in the vault under the preset's id. Opening as
    // Custom would look for it under the wrong name and silently ask for
    // one that is already there.
    settings.llm_commit_endpoint = 'https://api.deepseek.com/v1/chat/completions';
    await openTab();
    // The chosen preset's panel names it and offers to clear it.
    expect(byText('Clear')).toBeTruthy();
  });
});

/**
 * The Connection tab, where what we ingest is turned on and off.
 *
 * Each toggle decides whether a whole class of record is read at all, so
 * an off switch here is a source of data that silently stops appearing —
 * the same shape of failure as a dead worker, and the reason those
 * switches are worth a test.
 */
describe('the connection tab', () => {
  /**
   * The hoses only appear once the firehose is enabled and keyed, which
   * is right — there is nothing to receive without a connection — and is
   * itself worth asserting.
   */
  const connected = {
    unfirehose_enabled: 'true',
    unfirehose_api_key: 'fake-key-for-tests',
    unfirehose_public_key: 'fake-public-key',
    unfirehose_endpoint: 'https://unfirehose.com',
  };
  const openConnection = async () => {
    settings = { ...connected, ...settings };
    const view = await show();
    await tab('Connection');
    return view;
  };
  /** A hose is a clickable card, not a checkbox — the whole card toggles. */
  const hose = (label: string) => {
    const el = [...document.querySelectorAll('div')].find(
      d => d.className.includes('cursor-pointer')
        && d.querySelector('span')?.textContent?.trim() === label,
    );
    if (!el) throw new Error(`no hose card for ${label}`);
    return el as HTMLElement;
  };
  const isOn = (label: string) => hose(label).textContent?.includes('on') ?? false;

  it('offers no hoses at all until there is a connection to receive on', async () => {
    settings = {};
    const view = await show();
    await tab('Connection');
    expect(view.container.textContent).not.toContain('Social Timeline');
  });

  it('shows each hose with what it carries', async () => {
    const { container } = await openConnection();
    expect(container.textContent).toContain('Social Timeline');
    expect(container.textContent).toContain('Posts, status, blogs from network');
  });

  it('reads a hose as off unless the setting says the word true', async () => {
    // Settings are a text table. Anything but 'true' is off, so a stray
    // '1' or 'yes' must not read as enabled.
    settings = { unfirehose_hose_social: '1' };
    const { container } = await openConnection();
    expect(container.textContent).toContain('Social Timeline');
    expect(isOn('Social Timeline')).toBe(false);
  });

  it('turns a hose on, and writes it as a string', async () => {
    await openConnection();
    await act(async () => { hose('Social Timeline').click(); });
    await waitFor(() => expect(saved()).toContainEqual(['unfirehose_hose_social', 'true']));
  });

  it('turns one off again', async () => {
    settings = { unfirehose_hose_social: 'true' };
    await openConnection();
    await act(async () => { hose('Social Timeline').click(); });
    await waitFor(() => expect(saved()).toContainEqual(['unfirehose_hose_social', 'false']));
  });

  it('draws before settings have arrived', async () => {
    settings = undefined as unknown as Record<string, string>;
    const view = await show();
    await tab('Connection');
    expect(view.container.textContent).not.toContain('undefined');
  });
});

describe('VaultUnlockInline', () => {
  it('validates minimum length, creates a new vault, and surfaces unexpected errors', async () => {
    vaultState.unlocked = false;
    vaultState.exists = false;
    await show();
    await tab('API Keys');

    const input = screen.getByPlaceholderText('Choose a password (8+ chars)') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'short' } });
    fireEvent.click(byText('Create Vault')!);
    expect(screen.getByText('Password must be at least 8 characters')).toBeInTheDocument();
    expect(vaultState.create).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'long-secret-password' } });
    fireEvent.click(byText('Create Vault')!);
    await waitFor(() => expect(vaultState.create).toHaveBeenCalledWith('long-secret-password'));

    vaultState.create = vi.fn<(pw: string) => Promise<void>>(async () => { throw new Error('crypto error'); });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Something went wrong')).toBeInTheDocument());
  });

  it('requires a password, reports wrong password, and unlocks on valid credentials', async () => {
    vaultState.unlocked = false;
    vaultState.exists = true;
    vaultState.unlock = vi.fn<(pw: string) => Promise<boolean>>(async () => false);
    await show();
    await tab('API Keys');

    const input = screen.getByPlaceholderText('Vault password') as HTMLInputElement;
    fireEvent.click(byText('Unlock')!);
    expect(screen.getByText('Enter a password')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'wrong-pass' } });
    fireEvent.click(byText('Unlock')!);
    await waitFor(() => expect(screen.getByText('Wrong password')).toBeInTheDocument());

    vaultState.unlock = vi.fn<(pw: string) => Promise<boolean>>(async () => true);
    fireEvent.change(input, { target: { value: 'correct-pass' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(vaultState.unlock).toHaveBeenCalledWith('correct-pass'));
  });
});
