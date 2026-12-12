/**
 * @vitest-environment jsdom
 *
 * 首页「隐藏无对话的工作区与项目」开关回归：
 *  - 默认开启：只渲染有可见会话的位置组，空工作区与仅剩归档会话的历史项目不占位；
 *  - 关闭后：补齐 settings.workspaces 里的空工作区 + 全量会话宇宙里的历史项目；
 *  - 偏好落 localStorage（'0' 才关闭），重挂首页仍保持。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { toTestRemoteRaceGroup } from '@test/raceViewModelFixture';
import HomePage, { clearCreateCacheForTest } from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { resetMobileUiPreferencesForTest } from '../store/uiPreferenceStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings, SessionSummary } from '../rpc/protocol';

const WS_LIVE = { id: 'ws-live', name: 'live-workspace', folderCount: 1 };
const WS_EMPTY = { id: 'ws-empty', name: 'empty-workspace', folderCount: 2 };
const HIDE_KEY = 'cs.mobile.home.hideEmptyGroups';

function makeSettings(): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces: [WS_LIVE, WS_EMPTY],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
  } as unknown as PublicSettings;
}

function makeSession(id: string, title: string, cwd: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...extra,
  } as SessionSummary;
}

describe('HomePage 隐藏无对话的工作区与项目', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);
  const filterButton = (): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>('button[aria-label="排序与视图"]');
  const hideToggle = (): HTMLButtonElement | undefined =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('隐藏无对话的工作区与项目'));

  async function click(el: Element | null | undefined): Promise<void> {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  beforeEach(() => {
    resetMobileUiPreferencesForTest();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [
        makeSession('live-ws', '工作区活跃对话', 'D:\\repo\\alpha', { workspaceId: WS_LIVE.id }),
        makeSession('live-project', '项目活跃对话', 'D:\\repo\\live'),
      ],
      archivedSessions: [
        makeSession('old-project', '历史项目归档对话', 'D:\\repo\\old', { archivedAt: 1 }),
      ],
      approvals: [],
      crons: [],
      races: [],
      raceViewModels: {},
      dispatching: {},
      settings: makeSettings(),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      pendingMergeOnly: false,
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [WS_LIVE, WS_EMPTY];
      if (method === 'worktree.pendingSummary') return {};
      if (method === 'race.list') {
        const vms = Object.values(useRemoteStore.getState().raceViewModels ?? {});
        return vms.length > 0 ? vms.map(toTestRemoteRaceGroup) : (useRemoteStore.getState().races ?? []);
      }
      return {};
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
    resetMobileUiPreferencesForTest();
  });

  async function render(): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('默认开启：空工作区与仅剩归档会话的历史项目不渲染', async () => {
    await render();
    expect(headerByLabel('live-workspace')).toBeTruthy();
    expect(headerByLabel('live')).toBeTruthy();
    expect(headerByLabel('empty-workspace')).toBeNull();
    expect(headerByLabel('old')).toBeNull();
  });

  it('关闭开关：空工作区与历史项目补齐；再打开恢复隐藏，偏好写入 localStorage', async () => {
    await render();
    await click(filterButton());
    const toggle = hideToggle();
    expect(toggle).toBeTruthy();
    expect(toggle!.getAttribute('role')).toBe('switch');
    expect(toggle!.getAttribute('aria-checked')).toBe('true');

    await click(toggle);
    expect(toggle!.getAttribute('aria-checked')).toBe('false');
    expect(headerByLabel('empty-workspace')).toBeTruthy();
    expect(headerByLabel('old')).toBeTruthy();
    expect(localStorage.getItem(HIDE_KEY)).toBe('0');

    await click(toggle);
    expect(headerByLabel('empty-workspace')).toBeNull();
    expect(headerByLabel('old')).toBeNull();
    expect(localStorage.getItem(HIDE_KEY)).toBe('1');
  });

  it('关闭后重挂首页：偏好从 localStorage 恢复，空组仍显示', async () => {
    await render();
    await click(filterButton());
    await click(hideToggle());
    await act(async () => root?.unmount());
    root = null;
    host.innerHTML = '';
    await render();

    expect(headerByLabel('empty-workspace')).toBeTruthy();
    expect(headerByLabel('old')).toBeTruthy();
  });
});
