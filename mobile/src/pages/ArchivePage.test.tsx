// @vitest-environment jsdom
/**
 * ArchivePage 移动端归档管理测试：
 * 1. 渲染已归档会话列表与空态/数量；
 * 2. 点击「还原」调用 store action；
 * 3. 点击「删除」弹出二次确认，确认后调用 store action；
 * 4. 批量删除在途：进度横幅、全局互斥锁定、实时对账跳过已还原目标、可中止。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ArchiveDeleteFlowSnapshot, ArchiveDeleteFlowStatus } from '@shared/archiveDeleteFlow';
import { makeTestRaceViewModel } from '@test/raceViewModelFixture';
import ArchivePage, { resetArchiveListMemoryForTest } from './ArchivePage';
import { resetBackInterceptForTest } from '../hooks/useBackIntercept';
import { bumpArchiveBatchEpoch, resetArchiveDeleteOutcomeToastsForTest } from '../store/archiveBatchActions';
import { client, useRemoteStore } from '../store/remoteStore';
import { readMobileArchiveCollapsed, resetMobileUiPreferencesForTest } from '../store/uiPreferenceStore';
import {
  MOBILE_ARCHIVE_COLLAPSED_KEY,
  MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
} from '@shared/uiPreferences';
import { useI18nStore } from '../i18n';

const roots: Root[] = [];
const now = Date.now();

beforeEach(() => {
  vi.clearAllMocks();
  resetArchiveDeleteOutcomeToastsForTest();
  vi.spyOn(history, 'back').mockImplementation(() => undefined);
  vi.spyOn(history, 'go').mockImplementation(() => undefined);
  resetArchiveListMemoryForTest();
  resetBackInterceptForTest();
  resetMobileUiPreferencesForTest();
  bumpArchiveBatchEpoch();
  location.hash = '#archive';
  history.replaceState(null, '', '#archive');
  useI18nStore.getState().setLocale('zh');
  useRemoteStore.setState({
    connState: 'ready',
    hostId: '',
    deviceToken: 'token',
    archivedLoaded: true,
    archiveDeleteFlow: null,
    archiveBatchRestoring: false,
    toast: null,
    archivedSessions: [
      { id: 'a-1', title: '归档会话一', engine: 'codex', status: 'idle', cwd: 'D:/work', chatMode: 'work', updatedAt: now - 1000 } as never,
      { id: 'a-2', title: '归档会话二', engine: 'kimi', status: 'idle', cwd: '', chatMode: 'chat', updatedAt: now - 2000 } as never,
    ],
    refreshArchivedSessions: vi.fn().mockResolvedValue(undefined),
    restoreArchivedSession: vi.fn().mockResolvedValue(true),
    deleteArchivedSession: vi.fn().mockResolvedValue(true),
  });
});

afterEach(async () => {
  bumpArchiveBatchEpoch();
  useRemoteStore.setState({ archiveDeleteFlow: null, archiveBatchRestoring: false });
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  resetBackInterceptForTest();
  resetMobileUiPreferencesForTest();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ArchivePage />);
  });
  return container;
}

function runningFlow(patch: Partial<ArchiveDeleteFlowSnapshot> = {}): ArchiveDeleteFlowSnapshot {
  return {
    flowId: 'flow-host',
    kind: 'manual',
    phase: 'running',
    current: 1,
    total: 2,
    deleted: 0,
    failed: 0,
    skipped: 0,
    stopRequested: false,
    aborted: false,
    startedAt: Date.now(),
    origin: 'remote',
    ...patch,
  };
}

function doneFlow(patch: Partial<ArchiveDeleteFlowSnapshot> = {}): ArchiveDeleteFlowSnapshot {
  return runningFlow({ phase: 'done', current: 2, deleted: 2, endedAt: Date.now(), ...patch });
}

/**
 * 宿主删除流程夹具：批量删除**只在宿主跑**，手机端只发控制面 RPC 并画投影。
 * `push()` 模拟宿主 `archive.deleteFlow` 推送 / 状态回包落地。
 */
function mockHostDeleteFlow(initial: Partial<ArchiveDeleteFlowStatus> = {}) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  let status: ArchiveDeleteFlowStatus = { flow: null, lastOutcome: null, ...initial };
  vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === 'archive.deleteFlowStart') {
      const p = params as { kind?: ArchiveDeleteFlowSnapshot['kind']; sessionIds?: string[] } | undefined;
      return runningFlow({
        kind: p?.kind ?? 'manual',
        total: p?.sessionIds?.length ?? 2,
      }) as never;
    }
    if (method === 'archive.deleteFlowStop') return { stopped: true } as never;
    if (method === 'archive.deleteFlowStatus') return status as never;
    return undefined as never;
  });
  return {
    calls,
    methods: () => calls.map((c) => c.method),
    /** 落地一帧宿主投影（等价于推送到达）。 */
    push: (next: ArchiveDeleteFlowStatus) => {
      status = next;
      useRemoteStore.getState().applyArchiveDeleteFlowStatus(next);
    },
  };
}

function typeInput(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 进入批量选择 → 全选 → 批量删除 → 确认，停在删除在途（首条删除由 mock 挂起）。 */
async function startBatchDeleteInFlight(container: HTMLDivElement, expectedCount = 2): Promise<void> {
  const batchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.getAttribute('aria-label')?.includes('批量选择'),
  );
  expect(batchBtn).toBeTruthy();
  await act(async () => {
    batchBtn!.click();
  });

  const selectAllBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === '全选');
  expect(selectAllBtn).toBeTruthy();
  await act(async () => {
    selectAllBtn!.click();
  });

  const batchDeleteBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(`删除 (${expectedCount})`),
  );
  expect(batchDeleteBtn).toBeTruthy();
  await act(async () => {
    batchDeleteBtn!.click();
  });

  const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
    (b) => b.textContent === '删除',
  );
  expect(confirmBtn).toBeTruthy();
  await act(async () => {
    confirmBtn!.click();
  });
}

/** 按 aria-label 查找页面内按钮。 */
function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label);
}

describe('ArchivePage', () => {
  it('renders archived sessions and restores one', async () => {
    const container = await mount();
    expect(container.textContent).toContain('已归档会话');
    expect(container.textContent).toContain('归档会话一');
    expect(container.textContent).toContain('归档会话二');

    const restoreButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('还原'));
    expect(restoreButtons.length).toBeGreaterThan(0);
    await act(async () => {
      restoreButtons[0]!.click();
    });
    expect(useRemoteStore.getState().restoreArchivedSession).toHaveBeenCalledWith('a-1');
  });

  it('requires confirmation before deleting an archived session', async () => {
    const container = await mount();
    const deleteButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('删除'));
    expect(deleteButtons.length).toBeGreaterThan(0);

    await act(async () => {
      deleteButtons[0]!.click();
    });
    expect(container.textContent).toContain('永久删除该归档会话？');

    const confirmButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === '删除');
    const confirm = confirmButtons[confirmButtons.length - 1];
    expect(confirm).toBeTruthy();
    await act(async () => {
      confirm!.click();
    });
    expect(useRemoteStore.getState().deleteArchivedSession).toHaveBeenCalledWith('a-1');
  });

  it('sorts archived sessions by the selected order', async () => {
    const container = await mount();
    const ids = () => [...container.querySelectorAll<HTMLElement>('[data-session-id]')].map((el) => el.dataset.sessionId);
    expect(ids()).toEqual(['a-1', 'a-2']);

    // 打开排序选择器并选择「最早更新」。
    const sortTrigger = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('最近归档'));
    expect(sortTrigger).toBeTruthy();
    await act(async () => {
      sortTrigger!.click();
    });
    const oldestOption = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === '最早更新');
    expect(oldestOption).toBeTruthy();
    await act(async () => {
      oldestOption!.click();
    });

    expect(ids()).toEqual(['a-2', 'a-1']);
  });

  it('支持在「文件夹」与「平铺」分段选择器之间切换视图模式', async () => {
    const container = await mount();
    const folderBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('文件夹'));
    const flatBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('平铺'));
    expect(folderBtn).toBeTruthy();
    expect(flatBtn).toBeTruthy();

    // 默认开启文件夹分组
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(flatBtn?.getAttribute('aria-pressed')).toBe('false');

    // 点击平铺
    await act(async () => {
      flatBtn!.click();
    });
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(flatBtn?.getAttribute('aria-pressed')).toBe('true');

    // 点击切回文件夹
    await act(async () => {
      folderBtn!.click();
    });
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('true');
  });

  it('卡片双向手势结构：左滑区包含删除与松手删除，右滑区包含还原与松手还原', async () => {
    const container = await mount();
    const firstCard = container.querySelector('[data-session-id="a-1"]');
    expect(firstCard).toBeTruthy();

    // 验证包含左侧金色还原区（右滑露出）和右侧红色删除区（左滑露出）
    const restoreBtn = firstCard?.querySelector('button[aria-label="还原"]');
    const deleteBtn = firstCard?.querySelector('button[aria-label="删除"]');
    expect(restoreBtn).toBeTruthy();
    expect(deleteBtn).toBeTruthy();
  });

  it('点击工具栏按天清理按钮可唤起清理抽屉', async () => {
    const container = await mount();
    const cleanupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('按天清理'),
    );
    expect(cleanupBtn).toBeTruthy();

    // 点击唤起清理抽屉
    await act(async () => {
      cleanupBtn!.click();
    });
    expect(document.body.textContent).toContain('符合条件的会话');
  });

  it('支持开启批量选择模式、按项目全选与批量删除二次确认', async () => {
    const deleteSpy = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ deleteArchivedSession: deleteSpy });
    const host = mockHostDeleteFlow();

    const container = await mount();

    // 找到开启批量选择按钮
    const batchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('批量选择'),
    );
    expect(batchBtn).toBeTruthy();

    // 点击进入批量选择模式
    await act(async () => {
      batchBtn!.click();
    });

    // 出现已选 0 项底栏
    expect(document.body.textContent).toContain('已选 0 项');

    // 找到项目组头的复选框
    const groupCheckbox = container.querySelector('div[role="checkbox"]');
    expect(groupCheckbox).toBeTruthy();

    // 点击项目组头进行该项目全选
    await act(async () => {
      (groupCheckbox as HTMLElement).click();
    });

    // 选中该项目下的 1 项
    expect(document.body.textContent).toContain('已选 1 项');

    // 点击底栏的「全选」按钮
    const selectAllBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === '全选',
    );
    expect(selectAllBtn).toBeTruthy();
    await act(async () => {
      selectAllBtn!.click();
    });

    // 找到批量删除按钮
    const batchDeleteBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('删除 (2)'),
    );
    expect(batchDeleteBtn).toBeTruthy();
    // 点击批量删除弹出确认弹窗
    await act(async () => {
      batchDeleteBtn!.click();
    });

    expect(document.body.textContent).toContain('永久删除选中的 2 个归档会话？');

    // 找到确认弹窗中的删除按钮
    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent === '删除',
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });
    // 批量删除只在宿主执行：手机端只发控制面 RPC，本机不再逐条删除
    const startCall = host.calls.find((c) => c.method === 'archive.deleteFlowStart');
    expect(startCall?.params).toEqual({ kind: 'manual', sessionIds: ['a-1', 'a-2'] });
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('批量删除在途显示宿主投影进度，点「停止」经宿主在循环边界中止', async () => {
    const deleteSpy = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ deleteArchivedSession: deleteSpy });
    const host = mockHostDeleteFlow();

    const container = await mount();
    await startBatchDeleteInFlight(container);

    // 宿主受理后回投影：进度横幅可见，本机零删除调用（循环只在宿主跑）
    expect(container.textContent).toContain('正在删除 1/2');
    expect(deleteSpy).not.toHaveBeenCalled();

    // 点「停止」→ 乐观置灰 + 中止请求交给宿主
    const stopBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '停止');
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn!.click();
    });
    expect(host.methods()).toContain('archive.deleteFlowStop');
    expect(stopBtn!.disabled).toBe(true);

    // 宿主收尾（中止）投影到达：横幅撤掉 + 结算提示 + 互斥锁释放
    await act(async () => {
      host.push({ flow: null, lastOutcome: doneFlow({ total: 2, deleted: 1, aborted: true }) });
    });
    expect(container.textContent).not.toContain('正在删除');
    expect(useRemoteStore.getState().toast?.message).toBe('已中止：已删除 1 条，保留 1 条');
    expect(buttonByLabel(container, '按天清理')?.disabled).toBe(false);
  });

  it('删除在途时全局互斥：还原/删除入口与清理、刷新、搜索、返回入口与卡片打开全部禁用', async () => {
    const host = mockHostDeleteFlow();

    const container = await mount();
    await startBatchDeleteInFlight(container);

    // 卡片滑动区的还原 / 删除按钮全部禁用
    const rowActions = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="还原"], button[aria-label="删除"]'),
    );
    expect(rowActions.length).toBeGreaterThan(0);
    expect(rowActions.every((b) => b.disabled)).toBe(true);

    // 工具栏破坏性入口、搜索、刷新、返回按钮全部禁用
    expect(buttonByLabel(container, '按天清理')?.disabled).toBe(true);
    expect(buttonByLabel(container, '搜索归档会话')?.disabled).toBe(true);
    expect(buttonByLabel(container, '刷新')?.disabled).toBe(true);
    expect(buttonByLabel(container, '返回')?.disabled).toBe(true);

    // 多选底栏的批量还原 / 批量删除 / 完成同样锁定
    const batchRestore = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('还原 (2)'),
    );
    const batchDelete = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('删除 (2)'),
    );
    const batchDone = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent === '完成',
    );
    expect(batchRestore?.disabled).toBe(true);
    expect(batchDelete?.disabled).toBe(true);
    expect(batchDone?.disabled).toBe(true);

    // 点击卡片 / 按回车也不会跳转离开归档页
    const cardBtn = container.querySelector<HTMLElement>('[data-session-id="a-1"] [role="button"]');
    expect(cardBtn).toBeTruthy();
    await act(async () => {
      cardBtn!.click();
      cardBtn!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(location.hash).toBe('#archive');

    await act(async () => {
      host.push({ flow: null, lastOutcome: doneFlow({ total: 2, deleted: 2 }) });
    });
  });

  it('离开归档页再返回，删除进度行与停止按钮及互斥锁定无损恢复', async () => {
    useRemoteStore.setState({
      archivedSessions: [
        { id: 'a-1', title: '归档会话一', engine: 'codex', status: 'idle', cwd: 'D:/work', chatMode: 'work', updatedAt: now - 1000 } as never,
        { id: 'a-2', title: '归档会话二', engine: 'kimi', status: 'idle', cwd: '', chatMode: 'chat', updatedAt: now - 2000 } as never,
        { id: 'a-3', title: '归档会话三', engine: 'codex', status: 'idle', cwd: '', chatMode: 'chat', updatedAt: now - 3000 } as never,
      ],
    });
    const host = mockHostDeleteFlow();

    const firstMount = await mount();
    await startBatchDeleteInFlight(firstMount, 3);
    expect(firstMount.textContent).toContain('正在删除 1/3');

    // 模拟离开归档页（App key=route.page 卸载组件）
    const unmounted = roots.pop()!;
    await act(async () => {
      unmounted.unmount();
    });

    // 离开期间宿主继续删（循环在主进程，不受页面卸载影响），推进到第 2/3 条
    await act(async () => {
      host.push({ flow: runningFlow({ total: 3, current: 2, deleted: 1 }), lastOutcome: null });
    });
    expect(useRemoteStore.getState().archiveDeleteFlow).toMatchObject({
      kind: 'manual',
      current: 2,
      total: 3,
      stopRequested: false,
    });

    // 回到归档页（重新挂载新实例）：进度条与停止钮立即呈现、非手动删除也保持互斥锁定
    const remounted = await mount();
    expect(remounted.textContent).toContain('正在删除 2/3');
    expect(buttonByLabel(remounted, '返回')?.disabled).toBe(true);
    expect(buttonByLabel(remounted, '搜索归档会话')?.disabled).toBe(true);
    expect(buttonByLabel(remounted, '按天清理')?.disabled).toBe(true);

    // 仍可在重挂载后的页面点击「停止」安全中止（中止请求发给宿主）
    const stopBtn = Array.from(remounted.querySelectorAll('button')).find((b) => b.textContent === '停止');
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBtn!.disabled).toBe(true);
    expect(host.methods()).toContain('archive.deleteFlowStop');

    await act(async () => {
      host.push({ flow: null, lastOutcome: doneFlow({ total: 3, deleted: 2, aborted: true }) });
    });
    expect(remounted.textContent).not.toContain('正在删除');
    expect(useRemoteStore.getState().toast?.message).toBe('已中止：已删除 2 条，保留 1 条');
    expect(buttonByLabel(remounted, '返回')?.disabled).toBe(false);
  });

  it('平铺模式下删除在途时点击卡片与连按系统返回键均不会离开归档页', async () => {
    localStorage.setItem('cs.mobile.archive.groupByProject', '0');
    const host = mockHostDeleteFlow();

    const pageBackListener = vi.fn();
    window.addEventListener('cyberslots:page-back', pageBackListener);

    try {
      const container = await mount();
      // 点击「清全」路径：清理抽屉 → 清空全部 → 确认弹窗
      await act(async () => {
        buttonByLabel(container, '按天清理')!.click();
      });
      const clearAllBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === '清空全部');
      expect(clearAllBtn).toBeTruthy();
      await act(async () => {
        clearAllBtn!.click();
      });
      const confirmClearAll = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
        (b) => b.textContent === '清空全部归档会话',
      );
      expect(confirmClearAll).toBeTruthy();
      await act(async () => {
        confirmClearAll!.click();
      });

      expect(container.textContent).toContain('正在删除 1/2');
      // 清空全部由宿主按 live 台账解析目标（手机端不下发快照 id）
      const startCall = host.calls.find((c) => c.method === 'archive.deleteFlowStart');
      expect(startCall?.params).toEqual({ kind: 'clearAll' });

      // 点卡片不会跳转
      const cardBtn = container.querySelector<HTMLElement>('[data-session-id="a-1"] [role="button"]')!;
      await act(async () => {
        cardBtn.click();
      });
      expect(location.hash).toBe('#archive');

      // 连续触发两次 popstate（系统返回），每次都应重装拦截而不放行页面后退
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(pageBackListener).not.toHaveBeenCalled();

      await act(async () => {
        host.push({ flow: null, lastOutcome: doneFlow({ kind: 'clearAll', total: 2, deleted: 2 }) });
      });
    } finally {
      window.removeEventListener('cyberslots:page-back', pageBackListener);
      localStorage.setItem('cs.mobile.archive.groupByProject', '1');
    }
  });

  it('PWA 被杀掉后重进归档页：进度横幅与「停止」由宿主投影原样恢复', async () => {
    // 模拟杀进程重进：端内内存态全空，只有宿主还在跑（14/509）
    useRemoteStore.setState({ archiveDeleteFlow: null });
    const host = mockHostDeleteFlow({ flow: runningFlow({ kind: 'clearAll', current: 14, total: 509, deleted: 13 }) });

    const container = await mount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.methods()).toContain('archive.deleteFlowStatus');
    expect(container.textContent).toContain('正在删除 14/509');
    const stopBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '停止');
    expect(stopBtn).toBeTruthy();
    // 互斥锁同样来自投影：删除在途期间不得离开或再发起破坏性操作
    expect(buttonByLabel(container, '按天清理')?.disabled).toBe(true);
    expect(buttonByLabel(container, '返回')?.disabled).toBe(true);
  });

  it('从对话返回归档页时恢复列表滚动位置与分页展开量', async () => {
    // 强制平铺视图：该模式有「滚动近底自动补页」，能同时验证 flatLimit 记忆。
    localStorage.setItem('cs.mobile.archive.groupByProject', '0');
    const many = Array.from({ length: 60 }, (_, i) => ({
      id: `a-many-${i}`,
      title: `归档会话 ${i}`,
      engine: 'codex',
      status: 'idle',
      cwd: 'D:/work',
      chatMode: 'work',
      updatedAt: now - i * 1000,
    }));
    useRemoteStore.setState({ archivedSessions: many as never });

    const first = await mount();
    const list = first.querySelector('.scrollbar-stable') as HTMLDivElement;
    expect(list).toBeTruthy();
    expect(first.textContent).toContain('已加载 50 / 60');

    await act(async () => {
      list.scrollTop = 180;
      list.dispatchEvent(new Event('scroll'));
    });
    // 滚动近底自动补页：50 → 全部 60（该分页量必须随路由卸载一起记忆）。
    expect(first.textContent).not.toContain('已加载 50 / 60');

    // 模拟从归档卡进入对话：App 换 key 卸载整页；再返回时重新挂载。
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    const second = await mount();
    const restored = second.querySelector('.scrollbar-stable') as HTMLDivElement;
    expect(restored.scrollTop).toBe(180);
    expect(second.textContent).not.toContain('已加载 50 / 60');
    localStorage.setItem('cs.mobile.archive.groupByProject', '1');
  });

  it('顶栏图标高亮参考首页筛选高亮样式：无硬边框与阴影，排序与搜索有内容时指示点同构', async () => {
    const container = await mount();
    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="搜索归档会话"]')!;
    const sortBtn = container.querySelector<HTMLButtonElement>('button[aria-label="最近归档"]')!;
    expect(searchBtn).toBeTruthy();
    expect(sortBtn).toBeTruthy();

    // 默认态：无高亮，无小圆点
    expect(searchBtn.style.background).toContain('var(--bg-panel)');
    expect(searchBtn.querySelector('span.rounded-full')).toBeNull();
    expect(sortBtn.style.background).toContain('var(--bg-panel)');
    expect(sortBtn.querySelector('span.rounded-full')).toBeNull();

    // 点击打开搜索：搜索按钮进入 accent-soft 背景，去硬边框与去阴影，初始无词无小圆点
    await act(async () => {
      searchBtn.click();
    });
    expect(searchBtn.style.background).toBe('var(--accent-soft)');
    expect(searchBtn.style.color).toBe('var(--accent)');
    expect(searchBtn.style.border).toBe('1px solid transparent');
    expect(searchBtn.style.boxShadow).toBeFalsy();
    expect(searchBtn.querySelector('span.rounded-full')).toBeNull();

    // 输入搜索内容：搜索按钮浮现琥珀微圆点指示
    const searchInput = document.body.querySelector<HTMLInputElement>('input')!;
    expect(searchInput).toBeTruthy();
    await act(async () => {
      typeInput(searchInput, '测试');
    });
    expect(searchBtn.style.background).toBe('var(--accent-soft)');
    const dot = searchBtn.querySelector('span.rounded-full') as HTMLSpanElement;
    expect(dot).toBeTruthy();
    expect(dot.style.background).toBe('var(--accent)');
    // 点击清空搜索词：指示小圆点消失，保持展开高亮
    const clearBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '清空');
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn!.click();
    });
    expect(searchBtn.querySelector('span.rounded-full')).toBeNull();
    expect(searchBtn.style.background).toBe('var(--accent-soft)');

    // 点击取消关闭搜索抽屉：搜索按钮恢复默认态
    const cancelBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === '取消');
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(searchBtn.style.background).toContain('var(--bg-panel)');

    // 切换非默认排序：排序按钮采用 accent-soft + 去硬线/阴影 + 琥珀微圆点
    await act(async () => {
      sortBtn.click();
    });
    const sortOption = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('最近更新'));
    expect(sortOption).toBeTruthy();
    await act(async () => {
      sortOption!.click();
    });
    const updatedSortBtn = container.querySelector<HTMLButtonElement>('button[aria-label="最近更新"]')!;
    expect(updatedSortBtn).toBeTruthy();
    expect(updatedSortBtn.style.background).toBe('var(--accent-soft)');
    expect(updatedSortBtn.style.color).toBe('var(--accent)');
    expect(updatedSortBtn.style.border).toBe('1px solid transparent');
    expect(updatedSortBtn.style.boxShadow).toBeFalsy();
    const sortDot = updatedSortBtn.querySelector('span.rounded-full') as HTMLSpanElement;
    expect(sortDot).toBeTruthy();
    expect(sortDot.style.background).toBe('var(--accent)');
  });

  it('卡片右侧时间戳随当前排序基准联动（按归档时间排展示 archivedAt，按更新时间排展示 updatedAt）', async () => {
    const DAY = 86_400_000;
    useRemoteStore.setState({
      archivedSessions: [
        {
          id: 'a-time',
          title: '移动端时间戳校验',
          engine: 'codex',
          status: 'idle',
          cwd: 'D:/work',
          chatMode: 'work',
          updatedAt: Date.now() - 9 * DAY,
          archivedAt: Date.now() - 2 * 3_600_000,
        } as never,
      ],
    });
    const container = await mount();
    const cardText = () => container.querySelector('[data-session-id="a-time"]')?.textContent ?? '';

    expect(cardText()).toContain('2h');

    const sortTrigger = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('最近归档'))!;
    await act(async () => {
      sortTrigger.click();
    });
    const updatedOption = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === '最近更新')!;
    await act(async () => {
      updatedOption.click();
    });

    expect(cardText()).toContain('9d');
  });

  it('删除关联进行中/未交付待处理赛马的宿主会话时追加 text-warn 警告并按 activeCount 切换为「中止并删除」', async () => {
    const activeRaceVm = makeTestRaceViewModel({
      id: 'race-host-act',
      parentSessionId: 'a-1',
      prompt: '宿主在跑赛马',
      stage: 'planning',
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
      sessions: { racerA: 'sa', racerB: 'sb' },
      createdAt: 1000,
      updatedAt: 2000,
    });
    const unresolvedRaceVm = makeTestRaceViewModel(
      {
        id: 'race-host-undeliv',
        parentSessionId: 'a-2',
        prompt: '宿主未交付赛马',
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
        sessions: { racerA: 'sa2', racerB: 'sb2' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      { outcomeKind: 'undelivered', needsAttention: true },
    );
    useRemoteStore.setState({
      raceViewModels: {
        [activeRaceVm.id]: activeRaceVm,
        [unresolvedRaceVm.id]: unresolvedRaceVm,
      },
    });

    const container = await mount();
    const row1 = container.querySelector('[data-session-id="a-1"]')!;
    const delBtn1 = Array.from(row1.querySelectorAll('button')).find((b) => b.textContent?.includes('删除'))!;
    await act(async () => {
      delBtn1.click();
    });

    const warn1 = container.querySelector('.text-warn');
    expect(warn1?.textContent).toContain('该对话有 1 场进行中的赛马，删除将同时中止所有在跑角色');
    const abortConfirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '中止并删除',
    );
    expect(abortConfirmBtn).toBeTruthy();

    const cancelBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '取消')!;
    await act(async () => {
      cancelBtn.click();
    });

    const row2 = container.querySelector('[data-session-id="a-2"]')!;
    const delBtn2 = Array.from(row2.querySelectorAll('button')).find((b) => b.textContent?.includes('删除'))!;
    await act(async () => {
      delBtn2.click();
    });

    const warn2 = container.querySelector('.text-warn');
    expect(warn2?.textContent).toContain('该对话有 1 场未交付待处理赛马，删除将一并移除');
    const normalConfirmBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '删除',
    );
    expect(normalConfirmBtn).toBeTruthy();
    expect(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '中止并删除'),
    ).toBeUndefined();
  });

  it('P2-3：非 done 阶段 interrupted=true 赛马在删除宿主确认框中按待处理（而非进行中）提示', async () => {
    const interruptedBuildingVm = makeTestRaceViewModel({
      id: 'race-host-interrupted',
      parentSessionId: 'a-1',
      prompt: '被打断的执行赛马',
      stage: 'building',
      interrupted: true,
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, builder: { engine: 'codex' } },
      sessions: { builder: 'sb-int' },
      createdAt: 1000,
      updatedAt: 2000,
    });
    useRemoteStore.setState({
      raceViewModels: { [interruptedBuildingVm.id]: interruptedBuildingVm },
    });

    const container = await mount();
    const row1 = container.querySelector('[data-session-id="a-1"]')!;
    const delBtn1 = Array.from(row1.querySelectorAll('button')).find((b) => b.textContent?.includes('删除'))!;
    await act(async () => {
      delBtn1.click();
    });

    const warn = container.querySelector('.text-warn');
    expect(warn?.textContent).toContain('该对话有 1 场未交付待处理赛马，删除将一并移除');
    expect(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '中止并删除'),
    ).toBeUndefined();
  });
  it('折叠快照：旧无 host key 仅回退当前 host，首次写入生成 v1 且旧键冻结', async () => {
    localStorage.setItem(MOBILE_ARCHIVE_COLLAPSED_KEY, JSON.stringify({ 'd:/work': true }));
    useRemoteStore.setState({ hostId: 'host-a' });

    const container = await mount();
    expect(groupHeader(container, 'work').nextElementSibling!.classList.contains('open')).toBe(false);

    // 首次落盘生成 host-a 的 v1 快照；旧键原样保留
    const envelope = JSON.parse(localStorage.getItem(MOBILE_ARCHIVE_COLLAPSED_V1_KEY)!) as {
      v: number;
      h: Record<string, Record<string, boolean>>;
    };
    expect(envelope).toEqual({ v: 1, h: { 'host-a': { 'd:/work': true } } });
    expect(localStorage.getItem(MOBILE_ARCHIVE_COLLAPSED_KEY)).toBe(JSON.stringify({ 'd:/work': true }));
  });

  it('host 切换：先载入新 host 折叠快照（含聊天组空串 key），旧 host 内存不写进新 host', async () => {
    // 第二个分组是纯聊天：位置组 key 为空串，旧 JSON 原样可存。
    localStorage.setItem(
      MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
      JSON.stringify({ v: 1, h: { 'host-a': { 'd:/work': true }, 'host-b': { '': true } } }),
    );
    useRemoteStore.setState({ hostId: 'host-a' });

    const container = await mount();
    expect(groupHeader(container, 'work').nextElementSibling!.classList.contains('open')).toBe(false);
    expect(groupHeader(container, '聊天').nextElementSibling!.classList.contains('open')).toBe(true);

    // host-a 展开 work 组
    await act(async () => {
      groupHeader(container, 'work').click();
    });
    expect(groupHeader(container, 'work').nextElementSibling!.classList.contains('open')).toBe(true);

    // 切到 host-b：聊天组折叠、work 展开；host-a 的展开动作不得写进 host-b
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-b' });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(groupHeader(container, '聊天').nextElementSibling!.classList.contains('open')).toBe(false);
    expect(groupHeader(container, 'work').nextElementSibling!.classList.contains('open')).toBe(true);
    const envelope = JSON.parse(localStorage.getItem(MOBILE_ARCHIVE_COLLAPSED_V1_KEY)!) as {
      h: Record<string, Record<string, boolean>>;
    };
    expect(envelope.h['host-b']).toEqual({ '': true });
    expect(envelope.h['host-a']).toEqual({ 'd:/work': false });

    // 聊天组折叠态本身可持久化（空串 key 不被丢弃）
    expect(envelope.h['host-b']!['']).toBe(true);

    // 切回 host-a：恢复本 host 的折叠/展开状态
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-a' });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(groupHeader(container, 'work').nextElementSibling!.classList.contains('open')).toBe(true);
    expect(groupHeader(container, '聊天').nextElementSibling!.classList.contains('open')).toBe(true);
  });

  it('热切 host 时读失败：新 host 首次恢复写不写空 override，恢复读通后快照仍在', async () => {
    localStorage.setItem(MOBILE_ARCHIVE_COLLAPSED_V1_KEY, JSON.stringify({ v: 1, h: { 'host-b': { '': true } } }));
    useRemoteStore.setState({ hostId: 'host-a' });
    const container = await mount();
    expect(groupHeader(container, '聊天').nextElementSibling!.classList.contains('open')).toBe(true);

    let blocked = true;
    const originalGetItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key: string) => {
      if (blocked) throw new Error('read blocked');
      return originalGetItem.call(localStorage, key);
    });
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-b' });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    blocked = false;

    expect(readMobileArchiveCollapsed('host-b')).toEqual({ '': true });
  });

});

/** 归档分组组头：role=button 且紧随折叠容器。 */
function groupHeader(container: HTMLElement, label: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (el) =>
      (el.textContent ?? '').includes(label) &&
      el.nextElementSibling?.classList.contains('collapsible') === true,
  );
  expect(found).toBeTruthy();
  return found!;
}
