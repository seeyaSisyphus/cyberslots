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
    modelId: 'gemini-4-neon',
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
      (b.textContent ?? '').includes('#1'),
    );
    expect(triggerBtn).toBeTruthy();
    expect(triggerBtn?.querySelector('[data-account-pill-quota]')?.textContent).toBe('100%');
    expect(triggerBtn?.textContent).not.toContain('5小时');
    expect(triggerBtn?.textContent).not.toContain('7天');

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
    expect(pro3?.textContent).not.toContain('Pro');
    expect(pro3?.textContent).toContain('5小时');
    expect(pro3?.textContent).toContain('90%');

    await act(async () => {
      pro3?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callMock).toHaveBeenCalledWith('session.switchAntigravityAccount', { sessionId: SID, slot: 3 }, 60_000);
    expect(useRemoteStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(showToast).toHaveBeenCalledWith('已将本对话切换到 #3');
    expect(setShowMore).toHaveBeenCalledWith(false);
  });

  it('会话运行中仍可打开抽屉查看余量与刷新，同时显示只读提示并禁用切号目标行', async () => {
    callMock.mockImplementation(async (method, params) => {
      if (method === 'antigravity.accounts') return multiPool;
      if (method === 'antigravity.accountRefresh') {
        const slot = (params as { slot: number }).slot;
        return { ...multiPool, refreshing: true, refreshingSlots: [slot] };
      }
      return {};
    });
    const showToast = vi.fn();
    const container = renderFooter(makeSession({ status: 'running' }), { busy: true, showToast });
    await flushMicrotasks();

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#1'),
    );
    expect(triggerBtn?.querySelector('[data-account-pill-quota]')?.textContent).toBe('100%');
    await act(async () => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(document.body.textContent ?? '').toContain('当前回合进行中，请等待结束或停止后再切换账号');
    expect(document.body.textContent ?? '').toContain('pro3@example.com');
    const bodyButtons = Array.from(document.body.querySelectorAll('button'));
    const pro3 = bodyButtons.find((b) => (b.textContent ?? '').includes('pro3@example.com'));
    const free4 = bodyButtons.find((b) => (b.textContent ?? '').includes('free4@example.com'));
    const current1 = bodyButtons.find((b) => (b.textContent ?? '').includes('slot1@example.com'));
    expect(pro3?.disabled).toBe(true);
    // 回合进行中可用槽保持清晰不置灰（无 opacity-40），真正不兼容槽（free4）才降透明度
    expect(pro3?.className).not.toContain('opacity-40');
    expect(free4?.disabled).toBe(true);
    expect(free4?.className).toContain('opacity-40');
    expect(current1?.disabled).toBe(false);
    expect(current1?.className).not.toContain('opacity-40');
    // 「当前使用」与标题同行展示，不额外撑开副标题区高度；且使用等宽固定列网格对齐 5h/7d 窗口明细
    expect(current1?.querySelector('[data-account-selected-tag]')?.textContent).toBe('当前使用');
    expect(current1?.querySelector('.grid')?.className).toContain('grid-cols-[4rem_auto_2.5rem_minmax(0,1fr)]');

    // 保持槽位升序（1 → 3 → 4），不因当前绑定或状态重排
    const orderedAccounts = bodyButtons
      .map((b) => b.textContent ?? '')
      .filter((txt) => txt.includes('@example.com'));
    expect(orderedAccounts[0]).toContain('slot1@example.com');
    expect(orderedAccounts[1]).toContain('pro3@example.com');
    expect(orderedAccounts[2]).toContain('free4@example.com');

    // 运行中点击单槽刷新按钮依然可用（槽 1 在前、槽 3 居次）
    const refreshBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]'));
    expect(refreshBtns).toHaveLength(3);
    await act(async () => {
      refreshBtns[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(callMock).toHaveBeenCalledWith('antigravity.accountRefresh', { slot: 3 }, 60_000);
  });

  it('Hydrogen 会话对仅含 Hydrogen 的非 3P 账号放行展示额度并允许切入，Neon 对无该模型的 Trial Pro 提示不支持', async () => {
    const hydrogenPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 7,
      queriedAt: FRESH_AT,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 7,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'paid7@example.com',
          quota: {
            queriedAt: FRESH_AT,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
            ],
          },
        },
        {
          slot: 13,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'member@example.com',
          usageModels: { gemini: ['Gemini 4 Hydrogen'] },
          quota: {
            queriedAt: FRESH_AT,
            windows: [
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.51 },
            ],
          },
        },
        {
          slot: 15,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'trial15@example.com',
          usageModels: {
            gemini: ['Gemini 4 Hydrogen'],
            thirdParty: ['Claude Opus 4.6'],
          },
          quota: {
            queriedAt: FRESH_AT,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
            ],
          },
        },
      ],
    };
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return hydrogenPool;
      return {};
    });

    const container = renderFooter(makeSession({ antigravityAccountSlot: 7, modelId: 'gemini-4-hydrogen' }));
    await flushMicrotasks();
    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#7'),
    )!;
    await act(async () => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const bodyButtons = Array.from(document.body.querySelectorAll('button'));
    const slot13 = bodyButtons.find((b) => (b.textContent ?? '').includes('member@example.com'));
    expect(slot13?.disabled).toBe(false);
    expect(slot13?.textContent).not.toContain('当前模型需要 Pro 会员');
    expect(slot13?.textContent).toContain('51%');

    // 重新挂载为 gemini-4-neon 会话：#13 禁选提示需 Pro 会员，#15 禁选提示不支持该模型
    for (const r of roots.splice(0)) act(() => r.unmount());
    document.body.innerHTML = '';
    clearAntigravityPoolCache(client.call);

    const neonContainer = renderFooter(makeSession({ antigravityAccountSlot: 7, modelId: 'gemini-4-neon' }));
    await flushMicrotasks();
    const neonTrigger = Array.from(neonContainer.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#7'),
    )!;
    await act(async () => {
      neonTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const neonButtons = Array.from(document.body.querySelectorAll('button'));
    const slot13Neon = neonButtons.find((b) => (b.textContent ?? '').includes('member@example.com'));
    const slot15Neon = neonButtons.find((b) => (b.textContent ?? '').includes('trial15@example.com'));
    expect(slot13Neon?.disabled).toBe(true);
    expect(slot13Neon?.textContent).toContain('当前模型需要 Pro 会员');
    expect(slot15Neon?.disabled).toBe(true);
    expect(slot15Neon?.textContent).toContain('当前账号不支持该模型');
  });

  it('单账号模式隐藏切号文案但提供只读「当前账号」入口与单值木桶/低额度倒计时展示', async () => {
    const now = Date.now();
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') {
        return {
          activeSlot: 1,
          queriedAt: now,
          multiAccountSupported: false,
          accounts: [
            {
              slot: 1,
              isolated: false,
              configured: true,
              status: 'ready',
              email: 'solo@example.com',
              quota: {
                queriedAt: now,
                windows: [
                  {
                    channel: 'gemini',
                    window: '5h',
                    remainingFraction: 0.66,
                    resetsAt: now + 3 * 3_600_000 + 20 * 60_000 + 30_000,
                  },
                  {
                    channel: 'gemini',
                    window: 'weekly',
                    remainingFraction: 0.25,
                    resetsAt: now + 2 * 86_400_000 + 3 * 3_600_000 + 60_000,
                  },
                ],
              },
            },
          ],
        } satisfies AntigravityAccountPoolSnapshot;
      }
      return {};
    });

    const container = renderFooter(makeSession({ status: 'running' }), { busy: true });
    await flushMicrotasks();

    expect(container.textContent ?? '').not.toContain('切换账号');
    expect(container.textContent ?? '').toContain('当前账号');
    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('默认账号'),
    )!;
    const pillQuota = triggerBtn.querySelector('[data-account-pill-quota]');
    expect(pillQuota?.textContent).toBe('66%/25%');
    expect(pillQuota?.querySelector('.text-ok')?.textContent).toBe('66%');
    expect(pillQuota?.querySelector('.text-warn')?.textContent).toBe('25%');
    expect(triggerBtn.textContent).not.toContain('5小时');
    expect(triggerBtn.textContent).not.toContain('7天');

    await act(async () => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const soloBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('solo@example.com'),
    );
    expect(soloBtn?.textContent).toContain('5小时');
    expect(soloBtn?.textContent).toContain('66%');
    expect(soloBtn?.textContent).toContain('恢复 3h20m');
    expect(soloBtn?.textContent).toContain('7天');
    expect(soloBtn?.textContent).toContain('25%');
    expect(soloBtn?.textContent).not.toContain('66%/25%');
    expect(soloBtn?.textContent).toContain('恢复 2d3h');
    expect(document.body.textContent ?? '').not.toContain('当前回合进行中');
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
      (b.textContent ?? '').includes('#1'),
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

    // 保持槽位升序：当前槽 1 在前、参考过期槽 3 在后
    const orderedEmails = Array.from(document.body.querySelectorAll('button'))
      .map((b) => b.textContent ?? '')
      .filter((txt) => txt.includes('@example.com'));
    expect(orderedEmails[0]).toContain('slot1@example.com');
    expect(orderedEmails[1]).toContain('stale3@example.com');

    // 单槽刷新钮（槽 1 在前、槽 3 在后）
    const slotRefreshBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]'));
    expect(slotRefreshBtns).toHaveLength(2);
    await act(async () => {
      slotRefreshBtns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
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
      (b.textContent ?? '').includes('#1'),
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
    expect(showToast).toHaveBeenCalledWith('正在切换到 #3…', { loading: true, duration: 0 });
    const moreBtn = container.querySelector('button[aria-label="正在切换到 #3…"]');
    expect(moreBtn?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(triggerBtn.textContent).toContain('切换中…');
    expect(triggerBtn.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    // 切换中流光态独立于 .bg-bg-panel 胶囊之外（遵循 ui 规范）
    expect(triggerBtn.querySelector('.bg-bg-panel')).toBeNull();

    // 2. 允许用户手动关掉抽屉（方案 B）：+ 钮与 + 菜单行仍保持 loading 提示
    const closeSheetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(closeSheetBtn).toBeTruthy();
    await act(async () => {
      closeSheetBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(setShowMore).not.toHaveBeenCalledWith(false);
    expect(container.querySelector('button[aria-label="正在切换到 #3…"]')).toBeTruthy();

    // 3. 后台完成：清锁、更新会话槽位、切完成 Toast；因抽屉已被用户主动关闭，不再强关菜单
    await act(async () => {
      resolveRpc({ session: makeSession({ antigravityAccountSlot: 3, status: 'closed' }) });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(useRemoteStore.getState().antigravityAccountSwitching[SID]).toBeUndefined();
    expect(useRemoteStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(showToast).toHaveBeenCalledWith('已将本对话切换到 #3');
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
      (b.textContent ?? '').includes('#1'),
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

  it('>=7 个账号启用搜索、去除 @gmail.com、隐藏禁用行余量并不在推送更新时抢回 scrollTop', async () => {
    const now = Date.now();
    const bigPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'alice@gmail.com',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
          },
        },
        {
          slot: 2,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'bob@corp.com',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0.85 },
              { channel: 'gemini', window: '5h', remainingFraction: 0.95 },
            ],
          },
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'restricted',
          email: 'locked@example.com',
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.77 }],
          },
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          slot: i + 4,
          isolated: true,
          configured: true,
          status: 'ready' as const,
          email: `extra${i + 4}@example.com`,
          quota: {
            queriedAt: now,
            windows: [{ channel: 'gemini' as const, window: '5h' as const, remainingFraction: 0.6 }],
          },
        })),
      ],
    };

    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return bigPool;
      return {};
    });

    const container = renderFooter(makeSession({ antigravityAccountSlot: 2 }));
    await flushMicrotasks();

    const triggerBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#2'),
    )!;
    await act(async () => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder="搜索账号或邮箱…"]');
    expect(searchInput).toBeTruthy();

    // 去除 @gmail.com，保留其他域名
    expect(document.body.textContent).toContain('alice');
    expect(document.body.textContent).not.toContain('alice@gmail.com');
    expect(document.body.textContent).toContain('bob@corp.com');

    // restricted 禁用行不泄漏 77% 额度，也不会被「77%」搜到
    const lockedBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('locked@example.com'),
    )!;
    expect(lockedBtn.disabled).toBe(true);
    expect(lockedBtn.textContent).toContain('账号受限');
    expect(lockedBtn.textContent).not.toContain('77%');

    const scroller = document.body.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    scroller.scrollTop = 64;
    await act(async () => {
      useRemoteStore.getState().handleEvent('antigravity.accountsUpdated', {
        ...bigPool,
        queriedAt: now + 1000,
      });
      await Promise.resolve();
    });
    expect(scroller.scrollTop).toBe(64);

    // 搜索「77%」不应命中被禁用隐藏额度的槽 3
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, '77%');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain('locked@example.com');
  });

  it('Claude 通道冷却写有 cooldownUntil 时，切到 Gemini 模型胶囊仍展示 Gemini 5h/7d 余量而不误判 0%', async () => {
    const now = Date.now();
    const mixedCooldownPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 3,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [
        {
          slot: 1,
          isolated: false,
          configured: true,
          status: 'ready',
          email: 'slot1@example.com',
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0 },
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 0 },
              { channel: 'gemini', window: '5h', remainingFraction: 0.92 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.52 },
            ],
          },
        },
        {
          slot: 3,
          isolated: true,
          configured: true,
          status: 'ready',
          email: 'pro3@example.com',
          cooldownUntil: now + 60_000,
          cooldowns: { thirdParty: now + 60_000 },
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty', window: '5h', remainingFraction: 0 },
              { channel: 'thirdParty', window: 'weekly', remainingFraction: 0.5 },
              { channel: 'gemini', window: '5h', remainingFraction: 1 },
              { channel: 'gemini', window: 'weekly', remainingFraction: 0.68 },
            ],
          },
        },
      ],
    };

    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.accounts') return mixedCooldownPool;
      return {};
    });

    const runtimeForModel = (current: string): SessionComposerFooterProps['runtime'] => ({
      models: { current, available: ['gemini-4-neon', 'claude-opus-4-6'] },
      modes: { current: 'default', available: ['default'], planMode: false },
    });

    const geminiContainer = renderFooter(makeSession({ antigravityAccountSlot: 3, modelId: 'claude-opus-4-6' }), {
      runtime: runtimeForModel('gemini-4-neon'),
    });
    await flushMicrotasks();

    const geminiTrigger = Array.from(geminiContainer.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#3'),
    );
    expect(geminiTrigger?.querySelector('[data-account-pill-quota]')?.textContent).toBe('100%/68%');

    const claudeContainer = renderFooter(makeSession({ antigravityAccountSlot: 3, modelId: 'claude-opus-4-6' }), {
      runtime: runtimeForModel('claude-opus-4-6'),
    });
    await flushMicrotasks();

    const claudeTrigger = Array.from(claudeContainer.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#3'),
    );
    expect(claudeTrigger?.querySelector('[data-account-pill-quota]')?.textContent).toBe('0%');
  });
});
