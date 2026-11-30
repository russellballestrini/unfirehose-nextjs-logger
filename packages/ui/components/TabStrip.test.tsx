// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { TabStrip } from './TabStrip';

afterEach(cleanup);

function ControlledTabs({ onChange }: { onChange?: (v: string) => void }) {
  const [tab, setTab] = useState<'one' | 'two' | 'three'>('one');
  return (
    <TabStrip
      ariaLabel="View modes"
      value={tab}
      onChange={(next) => {
        setTab(next);
        onChange?.(next);
      }}
      tabs={[
        { value: 'one', label: 'Overview', panelId: 'panel-one' },
        { value: 'two', label: 'Sessions', badge: 4, panelId: 'panel-two' },
        { value: 'three', label: 'Code', panelId: 'panel-three' },
      ]}
    />
  );
}

describe('TabStrip', () => {
  it('renders tablist and tabs with roving tabIndex and aria-selected', () => {
    render(<ControlledTabs />);
    const list = screen.getByRole('tablist', { name: 'View modes' });
    expect(list).toBeTruthy();

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(3);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('tabindex')).toBe('0');
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(tabs[1].getAttribute('tabindex')).toBe('-1');
    expect(tabs[1].getAttribute('aria-controls')).toBe('panel-two');
    expect(tabs[1].textContent).toContain('4');
  });

  it('supports ArrowRight, ArrowLeft, Home, and End keyboard navigation with focus transfer', () => {
    const onChange = vi.fn();
    render(<ControlledTabs onChange={onChange} />);
    const tabs = screen.getAllByRole('tab');
    tabs[0].focus();

    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('two');
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(tabs[1], { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('three');
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('one');
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('three');
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('one');
    expect(document.activeElement).toBe(tabs[0]);
  });
});
