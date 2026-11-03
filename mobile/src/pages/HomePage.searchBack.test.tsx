/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import HomePage from './HomePage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { useSearchReturnStore } from '../services/searchReturn';

const sess = { id: 'sess-nav', engine: 'kimi', title: '导航会话', cwd: '/', status: 'idle' as const, chatMode: 'work' as const, modelId: 'default', permissionMode: 'default' as const, planMode: false, pinned: false, updatedAt: Date.now() };

beforeEach(async () => {
  window.location.hash = '#home';
  useI18nStore.setState({ locale: 'zh' });
  useSearchReturnStore.getState().set(null);
  useRemoteStore.setState({ sessions: [sess], archivedSessions: [], connState: 'ready', sessionsLoaded: true });
  vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
    if (method === 'session.search') return [{ sessionId: 'sess-nav', kind: 'title', snippet: '导航会话' }];
    if (method === 'engine.listAvailable' || method === 'project.list' || method === 'workspace.list') return [];
    return {};
  });
  await new Promise((r) => setTimeout(r, 0));
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('HomePage search back intercept', () => {
  it('opening search pushes only one history entry', async () => {
    const base = history.length;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    const btn = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '搜索会话')!;
    await act(async () => {
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.length - base).toBe(1);
    await act(async () => {
      root.unmount();
    });
  });

  it('真实提交搜索并跳转后，父级关闭和卸载不清快照，返回原历史帧即恢复', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<HomePage />));
    const searchBtn = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '搜索会话')!;
    await act(async () => {
      searchBtn.click();
      await Promise.resolve();
    });
    const input = host.querySelector('input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, '导航');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const hit = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label')?.includes('导航会话：打开对话'))!;
    await act(async () => {
      hit.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const snapshot = useSearchReturnStore.getState().snapshot!;
    expect(snapshot.committedQuery).toBe('导航');
    await act(async () => root.unmount());
    expect(useSearchReturnStore.getState().snapshot).not.toBeNull();
    history.replaceState({ modal: 'mobile-search', entryKey: snapshot.entryKey }, '', '#home');
    const restoredHost = document.createElement('div');
    document.body.appendChild(restoredHost);
    const restoredRoot = createRoot(restoredHost);
    await act(async () => restoredRoot.render(<HomePage />));
    expect(restoredHost.querySelector('input')?.value).toBe('导航');
    expect(restoredHost.textContent).toContain('导航会话');
    await act(async () => restoredRoot.unmount());
  });

  it('clicking a search result stays on #session instead of bouncing back', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    const searchBtn = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '搜索会话')!;
    await act(async () => {
      searchBtn.click();
      await Promise.resolve();
    });
    const sessionBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('导航会话'))!;
    await act(async () => {
      sessionBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(window.location.hash).toBe('#session/sess-nav');
    await act(async () => {
      root.unmount();
    });
  });
});
