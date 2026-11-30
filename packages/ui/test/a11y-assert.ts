import { expect } from 'vitest';

function accessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria) return aria;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) return labelledBy;
  if (el.closest('label')) return el.closest('label')!.textContent?.trim() ?? '';
  const id = el.getAttribute('id');
  if (id && document.querySelector(`label[for="${id}"]`)) return id;
  return (el.textContent ?? '').trim();
}

/**
 * DOM accessibility checks run in render smoke tests so regressions in
 * accessible names, landmarks, tablists, or chart/progress labels fail fast.
 */
export function assertAccessibleDom(container: HTMLElement, where: string): void {
  for (const btn of container.querySelectorAll('button')) {
    expect(accessibleName(btn), `${where}: button missing accessible name`).not.toBe('');
  }
  for (const ctrl of container.querySelectorAll('select, input:not([type="hidden"]), textarea')) {
    if (ctrl.classList.contains('hidden')) continue;
    expect(accessibleName(ctrl), `${where}: form control missing accessible name`).not.toBe('');
  }
  for (const nav of container.querySelectorAll('nav')) {
    expect(nav.getAttribute('aria-label') || nav.getAttribute('aria-labelledby'), `${where}: nav missing aria-label`).toBeTruthy();
  }
  for (const graphic of container.querySelectorAll('[role="img"], [role="progressbar"]')) {
    expect(
      graphic.getAttribute('aria-label') || graphic.getAttribute('aria-labelledby'),
      `${where}: ${graphic.getAttribute('role')} missing accessible label`,
    ).toBeTruthy();
  }
  for (const list of container.querySelectorAll('[role="tablist"]')) {
    const tabs = list.querySelectorAll('[role="tab"]');
    expect(tabs.length, `${where}: tablist has no tabs`).toBeGreaterThan(0);
    for (const tab of tabs) {
      expect(['true', 'false']).toContain(tab.getAttribute('aria-selected'));
    }
  }
}
