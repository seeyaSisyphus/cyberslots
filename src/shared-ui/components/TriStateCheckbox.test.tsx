/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TriStateCheckbox } from './TriStateCheckbox';

describe('TriStateCheckbox', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('renders unchecked, indeterminate, and checked button states and invokes onClick', async () => {
    const onClick = vi.fn();
    await act(async () => {
      root.render(<TriStateCheckbox state="unchecked" onClick={onClick} />);
    });
    const btn = host.querySelector('button')!;
    expect(btn.getAttribute('aria-checked')).toBe('false');
    expect(btn.querySelector('svg')).toBeNull();
    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<TriStateCheckbox state="indeterminate" />);
    });
    expect(host.querySelector('button')!.getAttribute('aria-checked')).toBe('mixed');
    expect(host.querySelector('svg')).not.toBeNull();

    await act(async () => {
      root.render(<TriStateCheckbox state="checked" />);
    });
    expect(host.querySelector('button')!.getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('svg')).not.toBeNull();
  });

  it('renders div[role=checkbox] variant for mobile layout', async () => {
    await act(async () => {
      root.render(
        <TriStateCheckbox
          element="div"
          iconSize={12}
          state="checked"
          sizeClassName="h-5 w-5"
          uncheckedClassName="border"
        />,
      );
    });
    const box = host.querySelector('[role="checkbox"]')!;
    expect(box.tagName).toBe('DIV');
    expect(box.getAttribute('aria-checked')).toBe('true');
  });
});
