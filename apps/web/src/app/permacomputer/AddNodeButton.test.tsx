// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AddNodeButton } from './AddNodeButton';

describe('AddNodeButton', () => {
  let alertMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    alertMock = vi.fn();
    window.alert = alertMock as never;
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }));
    global.fetch = fetchMock as never;
  });

  afterEach(cleanup);

  const openForm = (props: Partial<Parameters<typeof AddNodeButton>[0]> = {}) => {
    const mutate = props.mutate ?? vi.fn();
    const seedEcon = props.seedEcon;
    const view = render(
      <AddNodeButton
        hosts={[]}
        keys={['id_ed25519', 'id_rsa']}
        configHash="hash-123"
        mutate={mutate}
        seedEcon={seedEcon}
        settings={{}}
        {...props}
      />,
    );
    const addBtn = view.getByText(/Add Node/).closest('button')!;
    fireEvent.click(addBtn);
    return { ...view, mutate };
  };

  it('opens the host form on click and closes on cancel', () => {
    const { getByText, queryByPlaceholderText } = openForm();
    expect(queryByPlaceholderText('e.g. cammy')).not.toBeNull();
    fireEvent.click(getByText('Cancel'));
    expect(queryByPlaceholderText('e.g. cammy')).toBeNull();
    expect(getByText(/Add Node/)).not.toBeNull();
  });

  it('disables Add Host until a host alias is entered and submits all edited fields', async () => {
    const seedEcon = vi.fn(async () => {});
    const { container, getByText, getByPlaceholderText, mutate } = openForm({ seedEcon });

    const submitBtn = getByText('Add Host') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.change(getByPlaceholderText('e.g. cammy'), { target: { value: 'ryu' } });
    fireEvent.change(getByPlaceholderText('e.g. cammy.foxhop.net'), { target: { value: 'ryu.local' } });
    fireEvent.change(getByPlaceholderText('22'), { target: { value: '2222' } });
    fireEvent.change(getByPlaceholderText('e.g. fox'), { target: { value: 'alice' } });

    const select = container.querySelector('select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '~/.ssh/id_ed25519' } });
    fireEvent.click(getByText('no'));

    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/ssh-config');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      name: 'ryu',
      hostname: 'ryu.local',
      port: '2222',
      user: 'alice',
      identityFile: '~/.ssh/id_ed25519',
      forwardAgent: 'no',
      hash: 'hash-123',
    });

    await waitFor(() => expect(seedEcon).toHaveBeenCalledWith('ryu', expect.objectContaining({ location: 'ryu' })));
    expect(mutate).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(getByText(/Add Node/)).not.toBeNull());
  });

  it('saves cleanly when seedEcon callback is omitted', async () => {
    const { getByText, getByPlaceholderText, mutate } = openForm({ seedEcon: undefined });
    fireEvent.change(getByPlaceholderText('e.g. cammy'), { target: { value: 'ken' } });
    fireEvent.click(getByText('Add Host'));

    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByText(/Add Node/)).not.toBeNull());
  });

  it('reloads and alerts on 409 config conflict', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'conflict' }) });
    const { getByText, getByPlaceholderText, mutate } = openForm();
    fireEvent.change(getByPlaceholderText('e.g. cammy'), { target: { value: 'chunli' } });
    fireEvent.click(getByText('Add Host'));

    await waitFor(() => expect(alertMock).toHaveBeenCalledWith(expect.stringContaining('SSH config changed on disk')));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(getByPlaceholderText('e.g. cammy')).not.toBeNull();
  });

  it('alerts server error message when POST returns non-OK JSON', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Duplicate host alias' }) });
    const { getByText, getByPlaceholderText, mutate } = openForm();
    fireEvent.change(getByPlaceholderText('e.g. cammy'), { target: { value: 'guile' } });
    fireEvent.click(getByText('Add Host'));

    await waitFor(() => expect(alertMock).toHaveBeenCalledWith('Duplicate host alias'));
    expect(mutate).not.toHaveBeenCalled();
  });

  it('alerts fallback message when POST error body is not valid JSON', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => { throw new Error('bad json'); },
    });
    const { getByText, getByPlaceholderText } = openForm();
    fireEvent.change(getByPlaceholderText('e.g. cammy'), { target: { value: 'blanka' } });
    fireEvent.click(getByText('Add Host'));

    await waitFor(() => expect(alertMock).toHaveBeenCalledWith('Failed to save host'));
  });
});
