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
import type { SessionSummary } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { SessionComposerFooter, type SessionComposerFooterProps } from './SessionComposerFooter';

const callMock = vi.spyOn(client, 'call');
const SID = 's-mobile-agy';
const roots: Root[] = [];

const multiPool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1_700_000_000_000,
  multiAccountSupported: true,
  accounts: [
    {
      slot: 1,
      isolated: false,
      configured: true,
      status: 'ready',
      email: 'slot1@example.com',
      quota: {
        queriedAt: 1_700_000_000_000,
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
        queriedAt: 1_700_000_000_000,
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
        queriedAt: 1_700_000_000_000,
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
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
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

    expect(callMock).toHaveBeenCalledWith('antigravity.accounts', { refresh: false }, 60_000);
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
});
