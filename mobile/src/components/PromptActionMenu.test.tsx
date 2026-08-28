/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { PromptActionMenu } from './PromptActionMenu';

describe('PromptActionMenu 气泡长按动作菜单', () => {
  it('点击复制提问触发 onCopy 并关闭浮层', async () => {
    const onCopy = vi.fn();
    const onUndo = vi.fn();
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const dummyRect = {
      top: 150,
      bottom: 200,
      left: 100,
      right: 300,
      width: 200,
      height: 50,
      x: 100,
      y: 150,
      toJSON: () => ({}),
    } as DOMRect;

    await act(async () => {
      root.render(
        <PromptActionMenu
          open={true}
          targetRect={dummyRect}
          onClose={onClose}
          onCopy={onCopy}
          onUndo={onUndo}
          canUndo={true}
        />,
      );
    });

    const copyBtn = document.body.querySelectorAll('button')[0];
    expect(copyBtn).toBeTruthy();

    await act(async () => {
      copyBtn?.click();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it('canUndo=false 时点击回退触发 onBusyClick 并不触发 onUndo', async () => {
    const onCopy = vi.fn();
    const onUndo = vi.fn();
    const onClose = vi.fn();
    const onBusyClick = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const dummyRect = {
      top: 150,
      bottom: 200,
      left: 100,
      right: 300,
      width: 200,
      height: 50,
      x: 100,
      y: 150,
      toJSON: () => ({}),
    } as DOMRect;

    await act(async () => {
      root.render(
        <PromptActionMenu
          open={true}
          targetRect={dummyRect}
          onClose={onClose}
          onCopy={onCopy}
          onUndo={onUndo}
          canUndo={false}
          onBusyClick={onBusyClick}
        />,
      );
    });

    const undoBtn = document.body.querySelectorAll('button')[1];
    expect(undoBtn).toBeTruthy();

    await act(async () => {
      undoBtn?.click();
    });

    expect(onUndo).not.toHaveBeenCalled();
    expect(onBusyClick).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });
});
