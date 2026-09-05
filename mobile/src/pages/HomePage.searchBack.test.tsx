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

const sess = { id: 'sess-nav', engine: 'kimi', title: '导航会话', cwd: '/', status: 'idle' as const, chatMode: 'work' as const, modelId: 'default', permissionMode: 'default' as const, planMode: false, pinned: false, updatedAt: Date.now() };

beforeEach(async () => {
  window.location.hash = '#home';
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ sessions: [sess], archivedSessions: [], connState: 'ready', sessionsLoaded: true });
  vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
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
