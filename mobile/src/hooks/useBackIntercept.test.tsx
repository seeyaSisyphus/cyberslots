/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';

function SearchReturnHarness({ archived = false, replace = false }: { archived?: boolean; replace?: boolean }): JSX.Element {
  const goBack = useSessionSearchReturn('search-origin', archived);
  return <button type="button" onClick={() => goBack({ replace })}>back</button>;
}

function AdoptHarness(): JSX.Element {
  const [open, setOpen] = useState(true);
  useBackIntercept(open, () => setOpen(false), { modal: 'mobile-search', entryKey: 'return-entry' }, true);
  return <button type="button" onClick={() => setOpen(false)}>close</button>;
}

import { useBackIntercept } from './useBackIntercept';
import { useSessionSearchReturn } from '../pages/sessionSearchReturn';
import { useSearchReturnStore } from '../services/searchReturn';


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
  it.each([false, true])('按钮主动后退；已到搜索帧的系统返回不二次后退（archived=%s）', async (archived) => {
    useSearchReturnStore.getState().set({
      surface: archived ? 'mobile-archive' : 'mobile-home', originSessionId: 'search-origin', entryKey: 'return-entry',
      query: 'q', committedQuery: 'q', rawHits: [], filterMode: 'all', collapsedGroups: [], scrollTop: 0,
    });
    history.replaceState(null, '', '#session/search-origin');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness archived={archived} />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).toHaveBeenCalledTimes(1);
    history.replaceState({ modal: 'mobile-search', entryKey: 'return-entry' }, '', archived ? '#archive' : '#home');
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(backSpy).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    useSearchReturnStore.getState().set(null);
  });

  it('无快照时保留普通首页返回，不调用 history.back', async () => {
    useSearchReturnStore.getState().set(null);
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#home');
    await act(async () => root.unmount());
  });

  it('归档删除后的无快照回落 replace 当前会话，不留死会话历史', async () => {
    useSearchReturnStore.getState().set(null);
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const replaceSpy = vi.spyOn(history, 'replaceState');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness archived replace />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '#archive');
    await act(async () => root.unmount());
  });

  it('返场接管匹配的当前帧，不压新历史，关闭只回退一次', async () => {
    history.replaceState({ modal: 'mobile-search', entryKey: 'return-entry' }, '');
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<AdoptHarness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pushSpy).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backSpy).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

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
