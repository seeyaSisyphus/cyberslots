// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import MdLink, { parseLocalFileHref } from './MdLink';

describe('parseLocalFileHref', () => {
  it('parses path:line:col', () => {
    expect(parseLocalFileHref('src/renderer/src/App.tsx:12:3')).toMatchObject({
      path: 'src/renderer/src/App.tsx',
      line: 12,
      column: 3,
    });
  });

  it('parses path#L ranges', () => {
    expect(parseLocalFileHref('src/a.ts#L10-L20')).toMatchObject({
      path: 'src/a.ts',
      line: 10,
      endLine: 20,
    });
  });

  it('parses file:///C:/ paths and strips leading slash before drive', () => {
    expect(parseLocalFileHref('file:///C:/work/app.ts:5')).toMatchObject({
      path: 'C:/work/app.ts',
      line: 5,
    });
  });

  it('rejects non-file config-like strings', () => {
    expect(parseLocalFileHref('reasoning: true')).toBeNull();
    expect(parseLocalFileHref('chain_valid')).toBeNull();
  });
});

describe('MdLink component', () => {
  it('renders web URLs with target="_blank" and without preventDefault', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<MdLink href="https://nodejs.org/">Node.js</MdLink>);
    });

    const a = container.querySelector('a');
    expect(a).not.toBeNull();
    expect(a?.getAttribute('href')).toBe('https://nodejs.org/');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toBe('noreferrer');

    // 点击时不会被 preventDefault
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    a?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);

    // Ctrl 点击时同样不会被 preventDefault
    const ctrlEvent = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
    a?.dispatchEvent(ctrlEvent);
    expect(ctrlEvent.defaultPrevented).toBe(false);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('opens web URLs in built-in browser on Alt+click or Ctrl+Shift+click', async () => {
    const webOpenInPanelMock = vi.fn();
    const originalWebOpen = useChatStore.getState().webOpenInPanel;
    useChatStore.setState({ webOpenInPanel: webOpenInPanelMock });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<MdLink href="https://nodejs.org/" sessionId="s-test">Node.js</MdLink>);
    });

    const a = container.querySelector('a');
    expect(a).not.toBeNull();

    // Alt+点击：触发 webOpenInPanel 且 preventDefault
    const altEvent = new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
    a?.dispatchEvent(altEvent);
    expect(altEvent.defaultPrevented).toBe(true);
    expect(webOpenInPanelMock).toHaveBeenCalledWith('s-test', 'https://nodejs.org/');

    webOpenInPanelMock.mockClear();

    // Ctrl+Shift+点击：触发 webOpenInPanel(..., true) 且 preventDefault
    const ctrlShiftEvent = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, shiftKey: true });
    a?.dispatchEvent(ctrlShiftEvent);
    expect(ctrlShiftEvent.defaultPrevented).toBe(true);
    expect(webOpenInPanelMock).toHaveBeenCalledWith('s-test', 'https://nodejs.org/', true);

    useChatStore.setState({ webOpenInPanel: originalWebOpen });
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('intercepts unrecognized non-http links with preventDefault', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<MdLink href="custom-app://unknown">Bad Link</MdLink>);
    });
    const a = container.querySelector('a');
    expect(a).not.toBeNull();
    expect(a?.getAttribute('target')).toBeNull();

    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    a?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
