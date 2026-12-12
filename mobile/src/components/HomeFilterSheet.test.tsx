/**
 * @vitest-environment jsdom
 *
 * HomeFilterSheet 移动端首页筛选弹层测试：
 *  1. 三段式顺序：「视图置顶 Segmented → 排序单选列表 → 过滤幽灵 Switch 行」；
 *  2. 控件语义分治：排序项为 role="radio"，过滤项为去嵌套灰卡与分割线的 role="switch" 幽灵行（契约 1 / 2 / 149）；
 *  3. 平铺视图联动：「隐藏无对话的工作区与项目」常驻置灰禁用且保留原 aria-checked，「仅看待合流」照常可点；
 *  4. 顶栏条件重置：filterActive=false 隐藏重置，激活后点击一键复位 HomePage 四项筛选状态；
 *  5. 国际化纯净分流：英文模式下零中文残留。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Vitest hoists vi.mock above top-level static imports; dynamic import is required inside the mock factory.
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { HomeFilterSheet } from './HomeFilterSheet';
import type { HomeFilterSheetProps } from './HomeFilterSheet';
import HomePage, { clearCreateCacheForTest } from '../pages/HomePage';
import { resetMobileUiPreferencesForTest } from '../store/uiPreferenceStore';
import { useI18nStore } from '../i18n';
import { useRemoteStore, client } from '../store/remoteStore';
import type { PublicSettings, SessionSummary } from '../rpc/protocol';

describe('HomeFilterSheet 排序与筛选弹层', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    localStorage.clear();
    resetMobileUiPreferencesForTest();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
    localStorage.clear();
    resetMobileUiPreferencesForTest();
  });

  function baseProps(overrides: Partial<HomeFilterSheetProps> = {}): HomeFilterSheetProps {
    return {
      open: true,
      onClose: vi.fn(),
      groupByProject: true,
      onGroupByProjectChange: vi.fn(),
      sortKey: 'status',
      onSortKeyChange: vi.fn(),
      pendingOnly: false,
      onPendingOnlyChange: vi.fn(),
      hideEmptyGroups: true,
      onHideEmptyGroupsChange: vi.fn(),
      filterActive: false,
      onReset: vi.fn(),
      ...overrides,
    };
  }

  async function mountSheet(props: HomeFilterSheetProps): Promise<void> {
    if (!root) root = createRoot(host);
    await act(async () => {
      root!.render(<HomeFilterSheet {...props} />);
    });
  }

  async function click(el: Element | null | undefined): Promise<void> {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  it('严格遵循「视图置顶 → 排序 → 过滤 Switch 行」纵向顺序，去嵌套灰底与分割线且移除底部注脚', async () => {
    await mountSheet(baseProps({ sortKey: 'status', pendingOnly: true, filterActive: true }));

    const viewProjectBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('按项目'))!;
    const sortGroup = host.querySelector('[role="radiogroup"]')!;
    const sortRadios = [...sortGroup.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    expect(sortRadios.map((b) => b.textContent?.trim())).toEqual(['进行中优先', '更新时间', '创建时间']);
    expect(sortRadios[0]!.getAttribute('aria-checked')).toBe('true');
    const switches = [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')];
    expect(switches).toHaveLength(2);
    expect(switches[0]!.textContent).toContain('仅看待合流');
    expect(switches[1]!.textContent).toContain('隐藏无对话的工作区与项目');

    // DOM 纵向先后顺序：视图 Segmented → 排序 radiogroup → 过滤 switch 卡
    expect(viewProjectBtn.compareDocumentPosition(sortGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sortGroup.compareDocumentPosition(switches[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 过滤开关采用无底衬幽灵行（去卡中卡 bg-bg-panel 与 divide-y 分割线，契约 1 / 2）
    expect(switches[0]!.parentElement).toBe(switches[1]!.parentElement);
    expect(switches[0]!.parentElement!.className).not.toContain('bg-bg-panel');
    expect(switches[0]!.parentElement!.className).not.toContain('divide-y');
    expect(switches[0]!.className).toContain('rounded-xl');
    // 开关开启态：行本身不染黄底，状态由右侧轨道/滑块承载（契约 149）
    expect(switches[0]!.getAttribute('aria-checked')).toBe('true');
    expect(switches[0]!.style.background).toBe('');
    const trackOn = switches[0]!.querySelector('span[aria-hidden="true"]') as HTMLElement;
    const thumbOn = trackOn.firstElementChild as HTMLElement;
    expect(trackOn.style.background).toBe('var(--accent)');
    expect(thumbOn.style.transform).toBe('translateX(18px)');

    // 去除旧版孤立「合流」标题与底部两行低频注脚（契约 38）
    expect(host.textContent).not.toContain('分组视图下，项目组按组内最新会话顺排');
    const headers = [...host.querySelectorAll('div')].map((d) => d.textContent?.trim());
    expect(headers).toContain('排序');
    expect(headers).toContain('过滤');
    expect(headers).not.toContain('合流');
  });

  it('平铺视图下「隐藏无对话的工作区与项目」常驻置灰禁用但保留原开关状态，「仅看待合流」仍可点', async () => {
    const onPendingOnlyChange = vi.fn();
    const onHideEmptyGroupsChange = vi.fn();
    await mountSheet(
      baseProps({
        groupByProject: false,
        hideEmptyGroups: true,
        filterActive: true,
        onPendingOnlyChange,
        onHideEmptyGroupsChange,
      }),
    );

    const switches = [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')];
    const [pendingSw, hideSw] = switches;
    expect(pendingSw!.disabled).toBe(false);
    expect(hideSw!.disabled).toBe(true);
    expect(hideSw!.getAttribute('aria-checked')).toBe('true');

    await click(hideSw);
    expect(onHideEmptyGroupsChange).not.toHaveBeenCalled();

    await click(pendingSw);
    expect(onPendingOnlyChange).toHaveBeenCalledWith(true);
  });

  it('英文界面零中文残留，顶栏按 filterActive 条件显隐 Reset', async () => {
    useI18nStore.setState({ locale: 'en' });
    await mountSheet(baseProps({ filterActive: false }));
    expect(host.textContent).toContain('Sort & View');
    expect(host.textContent).toContain('By project');
    expect(host.textContent).toContain('Flat');
    expect(host.textContent).toContain('Sort');
    expect(host.textContent).toContain('Filter');
    const enRadios = [...host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    expect(enRadios.map((b) => b.textContent?.trim())).toEqual(['Running First', 'Updated', 'Created']);
    expect(host.textContent).not.toContain('Reset');
    expect(host.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    const onReset = vi.fn();
    await mountSheet(baseProps({ filterActive: true, onReset }));
    const resetBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Reset');
    expect(resetBtn).toBeTruthy();
    expect(host.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    await click(resetBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('接入 HomePage：非默认筛选下露出「重置」，点击一键恢复视图/排序/待合流/隐藏空组四项默认', async () => {
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [
        {
          id: 's1',
          engine: 'kimi',
          title: 'Alpha',
          cwd: 'D:\\repo\\a',
          status: 'idle',
          chatMode: 'work',
          modelId: 'k1',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: 100,
        } as SessionSummary,
      ],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      dispatching: {},
      settings: {
        themeMode: 'dark',
        language: 'zh',
        closeBehavior: 'tray',
        defaultPermissionMode: 'default',
        defaultPlanMode: false,
        engineOrder: ['kimi'],
        workspaces: [{ id: 'ws-empty', name: 'empty-ws', folderCount: 1 }],
        notifications: { taskComplete: true, question: true, error: true },
        vision: { enabled: false },
        browserUse: { enabled: false, mode: 'auto' },
        computerUse: false,
        computerUseMode: 'foreground',
        engineTurnTimeoutMin: 0,
        engineDefaults: {},
      } as unknown as PublicSettings,
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      pendingMergeOnly: false,
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockResolvedValue({});

    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const filterBtn = host.querySelector<HTMLButtonElement>('button[aria-label="排序与视图"]')!;
    await click(filterBtn);

    // 默认态不渲染「重置」，且默认选中「进行中优先」
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === '重置')).toBeUndefined();
    const statusRadio = [...host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find((b) =>
      b.textContent?.includes('进行中优先'),
    );
    expect(statusRadio?.getAttribute('aria-checked')).toBe('true');

    // 依次拨动四项：关闭隐藏空组 → 开启仅看待合流 → 切换排序为创建时间 → 切换视图为平铺
    const switches = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')];
    await click(switches()[1]); // 隐藏空组 → false
    await click(switches()[0]); // 仅看待合流 → true
    await click([...host.querySelectorAll('button[role="radio"]')].find((b) => b.textContent?.includes('创建时间')));
    await click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('平铺')));

    expect(useRemoteStore.getState().pendingMergeOnly).toBe(true);
    expect(localStorage.getItem('cs.mobile.home.groupByProject')).toBe('0');
    expect(localStorage.getItem('cs.mobile.home.sort')).toBe('created');
    expect(localStorage.getItem('cs.mobile.home.hideEmptyGroups')).toBe('0');

    const resetBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '重置');
    expect(resetBtn).toBeTruthy();
    await click(resetBtn);

    // 四项全部回到默认，且顶栏「重置」随之收起
    expect(useRemoteStore.getState().pendingMergeOnly).toBe(false);
    expect(localStorage.getItem('cs.mobile.home.groupByProject')).toBe('1');
    expect(localStorage.getItem('cs.mobile.home.sort')).toBe('status');
    expect(localStorage.getItem('cs.mobile.home.hideEmptyGroups')).toBe('1');
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === '重置')).toBeUndefined();
  });

  it('历史 localStorage 遗留旧排序键（updatedAt / unread / title / updatedAtAsc）自动回落为默认「进行中优先」', async () => {
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      dispatching: {},
      settings: {
        themeMode: 'dark',
        language: 'zh',
        closeBehavior: 'tray',
        defaultPermissionMode: 'default',
        defaultPlanMode: false,
        engineOrder: ['kimi'],
        workspaces: [],
        notifications: { taskComplete: true, question: true, error: true },
        vision: { enabled: false },
        browserUse: { enabled: false, mode: 'auto' },
        computerUse: false,
        computerUseMode: 'foreground',
        engineTurnTimeoutMin: 0,
        engineDefaults: {},
      } as unknown as PublicSettings,
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      pendingMergeOnly: false,
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockResolvedValue({});

    for (const legacyKey of ['updatedAt', 'unread', 'title', 'updatedAtAsc']) {
      localStorage.setItem('cs.mobile.home.sort', legacyKey);
      root = createRoot(host);
      await act(async () => {
        root!.render(<HomePage />);
      });
      expect(localStorage.getItem('cs.mobile.home.sort')).toBe('status');
      act(() => root?.unmount());
      root = null;
    }
  });
});
