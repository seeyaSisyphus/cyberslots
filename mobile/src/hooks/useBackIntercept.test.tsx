/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';

import { useBackIntercept } from './useBackIntercept';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ closeAfterNav = false }: { closeAfterNav?: boolean }): JSX.Element {
  const [open, setOpen] = useState(true);
  useBackIntercept(open, () => setOpen(false), { modal: 'back-intercept-test' });

  return (
    <button
      type="button"
      onClick={() => {
        if (closeAfterNav) history.pushState(null, '');
        setOpen(false);
      }}
    >
      close
    </button>
  );
}

describe('useBackIntercept', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('does not traverse history when a modal is closed after the page navigated away', async () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness closeAfterNav />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const beforeClose = history.length;
    await act(async () => {
      host.querySelector('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(backSpy).not.toHaveBeenCalled();
    expect(history.length).toBe(beforeClose + 1);
    await act(async () => {
      root.unmount();
    });
  });
});
