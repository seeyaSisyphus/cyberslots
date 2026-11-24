// @vitest-environment jsdom
/**
 * 手机端 `+`（会话选项）菜单按对话手动切号契约：
 * - 入口严格收在 `+` 弹层内；非多账号 Antigravity 不触发请求也不渲染；
 * - 打开 `会话选项` 时拉取 `antigravity.accounts`，点开 `MobileSelect` 可将单对话切到 Pro 账号；
 * - 对缺 Pro 通道的账号禁选；选择目标后调 `session.switchAntigravityAccount` 并更新 store。
 */
import { createRef } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import { clearAntigravityPoolCache } from '@shared/antigravityPoolCache';
import type { SessionSummary } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { SessionComposerFooter, type SessionComposerFooterProps } from './SessionComposerFooter';

const callMock = vi.spyOn(client, 'call');
const SID = 's-mobile-agy';
const roots: Root[] = [];

const FRESH_AT = Date.now();
const multiPool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: FRESH_AT,
  multiAccountSupported: true,
  accounts: [
    {
      slot: 1,
      isolated: false,
      configured: true,
      status: 'ready',
      email: 'slot1@example.com',
      quota: {
        queriedAt: FRESH_AT,
        windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }],
      },
    },
    {
      slot: 3,
      isolated: true,
      configured: true,
      status: 'ready',
      email: 'pro3@example.com',
      quota: {
        queriedAt: FRESH_AT,
        windows: [
          { channel: 'thirdParty', window: '5h', remainingFraction: 0.9 },
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
        ],
      },
    },
    {
      slot: 4,
      isolated: true,
      configured: true,
      status: 'ready',
      email: 'free4@example.com',
      quota: {
        queriedAt: FRESH_AT,
        windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }],
      },
    },
  ],
};

function makeSession(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: SID,
    engine: 'antigravity',
    title: 'mobile-agy',
    cwd: '/repo',
    chatMode: 'chat',
    modelId: 'gemini-4-hydrogen',
    antigravityAccountSlot: 1,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    updatedAt: 1,
    createdAt: 1,
    ...over,
  };
}

function renderFooter(
  session: SessionSummary,
  over: Partial<SessionComposerFooterProps> = {},
): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: SessionComposerFooterProps = {
    sessionId: SID,
    session,
    isZh: true,
    effectiveArchivedView: false,
    topRails: null,
    showExpandedInput: false,
    collapsedSlotHeight: 40,
    composerSlotRef: createRef<HTMLDivElement>(),
    collapseExpandedInput: vi.fn(),
    toggleExpandedInput: vi.fn(),
    isOverThreeLines: false,
    images: [],
    setImages: vi.fn(),
    imageLimit: 4,
    previewIndex: null,
    setPreviewIndex: vi.fn(),
    removeDraftImage: vi.fn(),
    docs: [],
    removeDocument: vi.fn(),
    fileChips: [],
    onRemoveFileChip: vi.fn(),
    hasAttachmentRows: false,
    xagentCapable: false,
    xagentActive: false,
    xagentChips: [],
    onOpenXAgent: vi.fn(),
    onEditXAgentChip: vi.fn(),
    onRemoveXAgentChip: vi.fn(),
    inputRef: createRef<HTMLTextAreaElement>(),
    fileInputRef: createRef<HTMLInputElement>(),
    engineBtnRef: createRef<HTMLButtonElement>(),
    planBtnRef: createRef<HTMLButtonElement>(),
    goalBtnRef: createRef<HTMLButtonElement>(),
    input: '',
    setInput: vi.fn(),
    rememberInputCaret: vi.fn(),
    trackCaret: vi.fn(),
    recordSelection: vi.fn(),
    tailLoaded: true,
    goalMode: false,
    queueBusy: false,
    busy: false,
    bgRunning: false,
    isPlan: false,
    slashOpen: false,
    slashQuery: null,
    onAcceptSlash: vi.fn(),
    onDismissSlash: vi.fn(),
    sttEnabled: false,
    sttActive: false,
    sttReady: false,
    sttLiveText: '',
    sttVolume: 0,
    onToggleVoiceInput: vi.fn(),
    onStopVoiceInput: vi.fn(),
    onOpenEnginePicker: vi.fn(),
    moreMenu: { mounted: true, leaving: false },
    setShowMore: vi.fn(),
    pickDocuments: vi.fn(),
    unfinishedRaceId: null,
    lastFinishedRaceId: null,
    onOpenRaceFire: vi.fn(),
    runtime: undefined,
    sessionRunning: false,
    planCapable: false,
    goalCapable: false,
    towerCapable: false,
    towerActive: false,
    onTogglePlanMode: vi.fn(),
    onToggleGoalMode: vi.fn(),
    onSetTowerMode: vi.fn(),
    setShowPlanTip: vi.fn(),
    setShowGoalTip: vi.fn(),
    turnBusy: false,
    sending: false,
    enqueuing: false,
    inFlight: false,
    hasDraft: false,
    isStarting: false,
    awaiting: false,
    stopping: false,
    stopFlipped: false,
    flipBack: false,
    setFlipBack: vi.fn(),
    actionBtnRef: createRef<HTMLButtonElement>(),
    onActionClick: vi.fn(),
    onActionTouchStart: vi.fn(),
    onActionTouchMove: vi.fn(),
    onActionTouchEnd: vi.fn(),
    onActionContextMenu: vi.fn(),
    onSend: vi.fn(),
    onStopTurn: vi.fn(),
    showToast: vi.fn(),
    archivedBusy: false,
    onRestoreArchived: vi.fn(),
    onRequestDeleteArchived: vi.fn(),
    ...over,
  };
  act(() => {
    root.render(<SessionComposerFooter {...props} />);
  });
  return container;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SessionComposerFooter · Antigravity 会话选项切号', () => {
  beforeEach(() => {
    clearAntigravityPoolCache(client.call);
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [makeSession()],
    });
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return multiPool;
      if (method === 'session.switchAntigravityAccount') {
        return { session: makeSession({ antigravityAccountSlot: 3, status: 'closed' }) };
      }
      return {};
    });
  });

  afterEach(() => {
    clearAntigravityPoolCache(client.call);
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
    useRemoteStore.setState({ antigravityAccountSwitching: {}, toast: null });
    callMock.mockReset();
  });

  it('非 antigravity 对话：不拉 accounts 也不在会话选项展示切号行', async () => {
    const container = renderFooter(makeSession({ engine: 'codex' }));
    await flushMicrotasks();
    expect(callMock).not.toHaveBeenCalledWith('antigravity.accounts', expect.anything(), expect.anything());
    expect(container.textContent ?? '').not.toContain('切换账号');
  });

  it('antigravity 多账号且 + 弹层打开：展示切换账号行，禁选免费账号 4 并可切换至 Pro 账号 3', async () => {
    const showToast = vi.fn();
    const setShowMore = vi.fn();
    const container = renderFooter(makeSession(), { showToast, setShowMore });
    await flushMicrotasks();

    expect(callMock).toHaveBeenCalledWith('antigravity.accounts', { refresh: false, prioritySlot: 1 }, 60_000);
    expect(container.textContent ?? '').toContain('切换账号');
    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 1'),
    );
    expect(triggerBtn).toBeTruthy();

    await act(async () => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    // SelectSheet portal 到 body
    const bodyButtons = Array.from(document.body.querySelectorAll('button'));
    const free4 = bodyButtons.find((b) => (b.textContent ?? '').includes('free4@example.com'));
    const pro3 = bodyButtons.find((b) => (b.textContent ?? '').includes('pro3@example.com'));
    expect(free4?.disabled).toBe(true);
    expect(free4?.textContent).toContain('当前模型需要 Pro 会员');
    expect(pro3?.disabled).toBe(false);

    await act(async () => {
      pro3?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callMock).toHaveBeenCalledWith('session.switchAntigravityAccount', { sessionId: SID, slot: 3 }, 60_000);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(showToast).toHaveBeenCalledWith('已将本对话切换到账号 3');
    expect(setShowMore).toHaveBeenCalledWith(false);
  });

  it('会话运行中点击触发钮只弹提示，不打开选号抽屉', async () => {
    const showToast = vi.fn();
    const container = renderFooter(makeSession({ status: 'running' }), { busy: true, showToast });
    await flushMicrotasks();

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 1'),
    );
    await act(async () => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(showToast).toHaveBeenCalledWith('当前回合进行中，请等待结束或停止后再切换账号');
    expect(document.body.textContent ?? '').not.toContain('pro3@example.com');
  });

  it('切号抽屉支持全量刷新、单槽刷新、staleQuota 标记与 antigravity.accountsUpdated 推送实时同步', async () => {
    const now = Date.now();
    const staleAt = now - 2 * 3_600_000;
    const stalePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: staleAt,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'slot1@example.com',
          quota: { queriedAt: now, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'stale3@example.com',
          staleQuota: { queriedAt: staleAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.6 }] },
        },
      ],
    };
    callMock.mockImplementation(async (method, params) => {
      if (method === 'antigravity.accounts') return stalePool;
      if (method === 'antigravity.accountRefresh') {
        const slot = (params as { slot: number }).slot;
        return { ...stalePool, refreshing: true, refreshingSlots: [slot] };
      }
      return {};
    });

    const container = renderFooter(makeSession());
    await flushMicrotasks();

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 1'),
    );
    act(() => { triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flushMicrotasks();

    expect(document.body.textContent).toContain('参考 · 2h');
    // staleQuota 不禁选 Pro 切号
    const stale3Btn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('stale3@example.com'),
    );
    expect(stale3Btn?.disabled).toBe(false);

    // 标题栏全量刷新钮
    const refreshAllBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]');
    expect(refreshAllBtn).toBeTruthy();
    await act(async () => {
      refreshAllBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(callMock).toHaveBeenCalledWith('antigravity.accounts', { refresh: true, prioritySlot: 1 }, 60_000);

    // 单槽刷新钮（槽 3 排序在可切组最前）
    const slotRefreshBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]'));
    expect(slotRefreshBtns).toHaveLength(2);
    await act(async () => {
      slotRefreshBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(callMock).toHaveBeenCalledWith('antigravity.accountRefresh', { slot: 3 }, 60_000);

    // 收到 antigravity.accountsUpdated 推送后抽屉内立即更新实时额度
    await act(async () => {
      useRemoteStore.getState().handleEvent('antigravity.accountsUpdated', {
        activeSlot: 1,
        queriedAt: now,
        multiAccountSupported: true,
        refreshing: false,
        accounts: [
          stalePool.accounts[0]!,
          {
            slot: 3,
            isolated: true,
            configured: true,
            status: 'ready',
            email: 'stale3@example.com',
            quota: {
              queriedAt: now,
              windows: [
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.85 },
                { channel: 'gemini', window: '5h', remainingFraction: 1 },
              ],
            },
          },
        ],
      });
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('85%');
    expect(document.body.textContent).not.toContain('参考 · 2h');
  });

  it('方案 B 后台切号：抽屉保留就地 loading 态、收起后 + 钮与菜单行保活显示、完成自动收口', async () => {
    let resolveRpc!: (val: { session: SessionSummary }) => void;
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return multiPool;
      if (method === 'session.switchAntigravityAccount') {
        return new Promise<{ session: SessionSummary }>((resolve) => {
          resolveRpc = resolve;
        });
      }
      return {};
    });

    const showToast = vi.fn();
    const setShowMore = vi.fn();
    const container = renderFooter(makeSession(), { showToast, setShowMore });
    await flushMicrotasks();

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 1'),
    )!;
    await act(async () => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const pro3 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('pro3@example.com'),
    )!;
    await act(async () => {
      pro3.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    // 1. 抽屉不立即关闭：目标行就地显示 BrandSpinner + 「切换中…」且不置灰 opacity-40
    const pendingPro3 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('pro3@example.com'),
    )!;
    expect(pendingPro3.getAttribute('aria-busy')).toBe('true');
    expect(pendingPro3.className).not.toContain('opacity-40');
    expect(pendingPro3.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(pendingPro3.textContent).toContain('切换中…');

    // Toast、+ 钮与 + 菜单胶囊均已切为 loading 态
    expect(showToast).toHaveBeenCalledWith('正在切换账号 3…', { loading: true, duration: 0 });
    const moreBtn = container.querySelector('button[aria-label="正在切换账号 3…"]');
    expect(moreBtn?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(triggerBtn.textContent).toContain('切换中…');
    expect(triggerBtn.querySelector('svg[aria-label="loading"]')).not.toBeNull();

    // 2. 允许用户手动关掉抽屉（方案 B）：+ 钮与 + 菜单行仍保持 loading 提示
    const closeSheetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(closeSheetBtn).toBeTruthy();
    await act(async () => {
      closeSheetBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(setShowMore).not.toHaveBeenCalledWith(false);
    expect(container.querySelector('button[aria-label="正在切换账号 3…"]')).toBeTruthy();

    // 3. 后台完成：清锁、更新会话槽位、切完成 Toast；因抽屉已被用户主动关闭，不再强关菜单
    await act(async () => {
      resolveRpc({ session: makeSession({ antigravityAccountSlot: 3, status: 'closed' }) });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(useRemoteStore.getState().antigravityAccountSwitching[SID]).toBeUndefined();
    expect(useRemoteStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(showToast).toHaveBeenCalledWith('已将本对话切换到账号 3');
    expect(setShowMore).not.toHaveBeenCalledWith(false);
  });

  it('切号失败时保留选号抽屉供重选并解除在途锁', async () => {
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return multiPool;
      if (method === 'session.switchAntigravityAccount') {
        throw new Error('远端异常');
      }
      return {};
    });

    const showToast = vi.fn();
    const setShowMore = vi.fn();
    renderFooter(makeSession(), { showToast, setShowMore });
    await flushMicrotasks();

    const triggerBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 1'),
    )!;
    await act(async () => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const pro3 = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('pro3@example.com'),
    )!;
    await act(async () => {
      pro3.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(useRemoteStore.getState().antigravityAccountSwitching[SID]).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith('切换账号失败：远端异常');
    expect(setShowMore).not.toHaveBeenCalledWith(false);
    expect(document.body.textContent ?? '').toContain('pro3@example.com');
  });
});
