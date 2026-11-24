// @vitest-environment jsdom
/**
 * 桌面端 `+` 菜单手动切号回归契约：
 * - 入口严格只在 `+` 菜单内，绝不渲染在主工具栏外侧；
 * - 仅多账号 Antigravity 对话可见（非 agy 或单账号模式均不出现）；
 * - Pro 模型（如 gemini-4-hydrogen）对已坐实无 Pro 通道的账号禁选并给原因；
 * - 会话运行中（busy）展示提示并禁止切换，防止静默丢回合现场；
 * - 选择目标账号后调用 sessionSwitchAntigravityAccount(sessionId, slot) 并更新当前会话。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { SessionMeta } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import { AddMenu } from './Composer';

const SID = 's-agy-menu';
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
      email: 'current-free@example.com',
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
      email: 'pro.member@gmail.com',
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

function makeSession(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'antigravity',
    title: 'agy-chat',
    cwd: '',
    chatMode: 'chat',
    modelId: 'gemini-4-hydrogen',
    antigravityAccountSlot: 1,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function mountMenu(): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <AddMenu
        sessionId={SID}
        menuActions={['files', 'expand']}
        goalMode={false}
        goalActive={false}
        onExpand={vi.fn()}
        onPickFiles={vi.fn()}
        onToolBlocked={vi.fn()}
      />,
    );
  });
  return container;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('AddMenu · Antigravity 按对话手动切号', () => {
  beforeEach(() => {
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      antigravityAccountsGet: vi.fn(async () => multiPool),
      antigravityCatalogGet: vi.fn(async () => ({
        cliIdentity: 'agy-test',
        models: [{ slug: 'gemini-4-hydrogen', displayName: 'Hydrogen' }],
      })),
      sessionSwitchAntigravityAccount: vi.fn(async (_sid: string, slot: number) =>
        makeSession({ antigravityAccountSlot: slot, status: 'closed' }),
      ),
    };
    useChatStore.setState({
      settings: { language: 'zh', browserUse: { enabled: false }, computerUse: false } as never,
      sessions: [makeSession()],
      ui: {
        [SID]: {
          messages: [],
          models: { current: 'gemini-4-hydrogen', available: ['gemini-4-hydrogen', 'old-model'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          thinking: { current: 'high', available: ['low', 'high'] },
          commands: [],
          lastActivityAt: 0,
        },
      },
      sending: {},
      dispatching: {},
      antigravityAccountSwitching: {},
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
    useChatStore.setState({ antigravityAccountSwitching: {} });
    useToastStore.setState({ active: null });
    vi.restoreAllMocks();
  });

  it('非 antigravity 或单账号平台：不拉账号池也不渲染切号入口', async () => {
    useChatStore.setState({ sessions: [makeSession({ engine: 'codex' })] });
    const container = mountMenu();
    // 未点开 + 前无外露文字
    expect(container.textContent ?? '').not.toContain('切换账号');
    const plus = container.querySelector('button');
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(window.cyberslots.antigravityAccountsGet).not.toHaveBeenCalled();
    expect(container.textContent ?? '').not.toContain('切换账号');

    // Antigravity 单账号模式也不渲染切号行
    (window.cyberslots.antigravityAccountsGet as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...multiPool,
      multiAccountSupported: false,
    });
    useChatStore.setState({ sessions: [makeSession()] });
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(container.textContent ?? '').not.toContain('切换账号');
  });

  it('多账号 agy：点击 + 展示入口，进入子视图可切到 Pro 账号 3，禁选免费账号 4', async () => {
    const container = mountMenu();
    expect(container.textContent ?? '').not.toContain('切换账号');
    const plus = container.querySelector('button');
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    );
    expect(menuTrigger).toBeTruthy();
    expect(menuTrigger?.textContent).toContain('账号 1');

    await act(async () => {
      menuTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(container.textContent ?? '').toContain('切换本对话账号');
    const buttons = Array.from(container.querySelectorAll('button'));
    const slot4Btn = buttons.find((b) => (b.textContent ?? '').includes('账号 4'));
    const slot3Btn = buttons.find((b) => (b.textContent ?? '').includes('账号 3'));
    expect(slot4Btn?.disabled).toBe(true);
    expect(slot4Btn?.textContent).toContain('当前模型需要 Pro 会员');
    expect(slot3Btn?.disabled).toBe(false);
    // 去掉 @gmail.com 后缀并展示各通道剩余额度，不再在首行堆叠 Pro/免费版 标签
    expect(slot3Btn?.textContent).toContain('pro.member');
    expect(slot3Btn?.textContent).not.toContain('@gmail.com');
    expect(slot3Btn?.textContent).toContain('Claude');
    expect(slot3Btn?.textContent).toContain('90%');
    expect(slot3Btn?.textContent).toContain('Gemini');
    expect(slot3Btn?.textContent).toContain('100%');
    expect(slot3Btn?.textContent).not.toMatch(/\bPro\b/);
    // 非 gmail.com 邮箱保留完整地址
    const slot1Btn = buttons.find((b) => (b.textContent ?? '').includes('账号 1'));
    expect(slot1Btn?.textContent).toContain('current-free@example.com');

    await act(async () => {
      slot3Btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(window.cyberslots.sessionSwitchAntigravityAccount).toHaveBeenCalledWith(SID, 3);
    expect(window.cyberslots.antigravityCatalogGet).toHaveBeenCalledWith(false, 3);
    const updatedState = useChatStore.getState();
    expect(updatedState.sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(updatedState.ui[SID]?.models.available).toEqual([]);
    expect(updatedState.ui[SID]?.thinking).toBeUndefined();
    expect(updatedState.antigravityModels.map((m) => m.slug)).toEqual(['gemini-4-hydrogen']);
  });

  it('会话运行中（busy）显示提示且禁用切号按钮', async () => {
    useChatStore.setState({ sessions: [makeSession({ status: 'running' })] });
    const container = mountMenu();
    const plus = container.querySelector('button');
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    );
    await act(async () => {
      menuTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(container.textContent ?? '').toContain('当前回合进行中');
    const slot3Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    );
    expect(slot3Btn?.disabled).toBe(true);
  });

  it('缺少当前模型通道（channel-missing）禁用且保留 Tip span 包裹', async () => {
    // 槽 3 若仅含 thirdParty、缺少 gemini 通道；切换模型为 gemini-4-argon 后虽具 Pro 权限仍因缺 gemini 桶禁选并提示通道缺失
    (window.cyberslots.antigravityAccountsGet as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...multiPool,
      accounts: multiPool.accounts.map((acc) =>
        acc.slot === 3
          ? {
              ...acc,
              quota: {
                queriedAt: FRESH_AT,
                windows: [{ channel: 'thirdParty', window: '5h', remainingFraction: 0.9 }],
              },
            }
          : acc,
      ),
    });
    useChatStore.setState({
      sessions: [makeSession({ modelId: 'gemini-4-argon' })],
      ui: {
        [SID]: {
          messages: [],
          models: { current: 'gemini-4-argon', available: ['gemini-4-argon'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          thinking: undefined,
          commands: [],
          lastActivityAt: 0,
        },
      },
    });
    const container = mountMenu();
    const plus = container.querySelector('button');
    await act(async () => {
      plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    );
    await act(async () => {
      menuTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const slot3Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    );
    expect(slot3Btn?.disabled).toBe(true);
    expect(slot3Btn?.textContent).toContain('当前账号缺少该模型通道权限');
    expect(slot3Btn?.parentElement?.tagName).toBe('SPAN');
    expect(slot3Btn?.parentElement?.className).toContain('block w-full');
  });

  it('透传 prioritySlot、展示 stale 标记、支持单槽点击刷新并实时响应渐进推送', async () => {
    const now = Date.now();
    const staleAt = now - 2 * 3_600_000;
    let pushListener: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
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
          staleQuota: { queriedAt: staleAt, windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.7 }] },
        },
      ],
    };
    const refreshSingle = vi.fn(async (slot: number) => ({
      ...stalePool,
      refreshing: true,
      refreshingSlots: [slot],
    }));
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        antigravityAccountsGet: vi.fn(async () => stalePool),
        antigravityAccountRefresh: refreshSingle,
        onAntigravityAccountsUpdated: vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
          pushListener = cb;
          return () => {
            pushListener = undefined;
          };
        }),
      },
      configurable: true,
    });

    const container = mountMenu();
    const plus = container.querySelector('button');
    act(() => { plus?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flushMicrotasks();

    expect(window.cyberslots.antigravityAccountsGet).toHaveBeenCalledWith(false, 1);

    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    );
    act(() => { menuTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flushMicrotasks();

    expect(container.querySelector('[data-account-stale]')?.textContent).toContain('参考 · 2h');
    // staleQuota 不锁死 Pro 切号
    const slot3Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('stale3@example.com'),
    );
    expect(slot3Btn?.disabled).toBe(false);

    // 点击槽 3 右侧单槽刷新钮
    const refreshBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]'));
    expect(refreshBtns).toHaveLength(2);
    await act(async () => {
      refreshBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(refreshSingle).toHaveBeenCalledWith(3);

    // 主进程推送槽 3 最新实时额度
    await act(async () => {
      pushListener?.({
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
                { channel: 'thirdParty', window: '5h', remainingFraction: 0.95 },
                { channel: 'gemini', window: '5h', remainingFraction: 1 },
              ],
            },
          },
        ],
      });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-account-stale]')).toBeNull();
    expect(container.textContent).toContain('95%');
  });

  it('方案 B 后台切号：目标行就地高亮不置灰、收起/返回保留 + 钮与 Toast loading 提示、重开续显且完成收口', async () => {
    vi.useFakeTimers();
    let resolveSwitch!: (meta: SessionMeta) => void;
    const switchFn = vi.fn(
      () =>
        new Promise<SessionMeta>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        sessionSwitchAntigravityAccount: switchFn,
      },
      configurable: true,
    });

    const container = mountMenu();
    const plus = container.querySelector('button')!;
    await act(async () => {
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    )!;
    await act(async () => {
      menuTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const slot3Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    )!;
    await act(async () => {
      slot3Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    // 1. 子菜单内：目标行高亮（不置灰 opacity-45）、带 BrandSpinner 与「切换中…」流光，其余可用槽禁用
    const slot3Pending = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    )!;
    expect(slot3Pending.getAttribute('aria-busy')).toBe('true');
    expect(slot3Pending.className).not.toContain('opacity-45');
    expect(slot3Pending.querySelector('.brand-sparkle')).not.toBeNull();
    expect(slot3Pending.textContent).toContain('切换中…');

    // + 钮自身显示 BrandSpinner，Toast 进入持续 loading 态
    expect(plus.querySelector('.brand-sparkle')).not.toBeNull();
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'loading',
      duration: 0,
      message: '正在切换账号 3…',
    });

    // 2. 点击返回到主菜单：入口行也展示 BrandSpinner 与「切换中…」
    const backBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('返回'),
    )!;
    await act(async () => {
      backBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const rootRow = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    )!;
    expect(rootRow.querySelector('.brand-sparkle')).not.toBeNull();
    expect(rootRow.textContent).toContain('切换中…');

    // 3. 完全关闭 + 菜单（走完 160ms 离场动画卸载）：不中断切号，+ 钮仍保持 BrandSpinner
    await act(async () => {
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(container.textContent ?? '').not.toContain('切换账号');
    expect(plus.querySelector('.brand-sparkle')).not.toBeNull();

    // 4. 重开 + → 切换账号：仍恢复在途态，点击同一或其它槽位不会重复调用 IPC
    await act(async () => {
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    const reopenedTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    )!;
    await act(async () => {
      reopenedTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    const reopenedSlot3 = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    )!;
    expect(reopenedSlot3.textContent).toContain('切换中…');
    expect(switchFn).toHaveBeenCalledTimes(1);

    // 5. 切号完成：自动收起菜单（播完离场动画）、+ 钮恢复静态、Toast 切为完成提示
    await act(async () => {
      resolveSwitch(makeSession({ antigravityAccountSlot: 3, status: 'closed' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    expect(useChatStore.getState().antigravityAccountSwitching[SID]).toBeUndefined();
    expect(useChatStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(3);
    expect(plus.querySelector('.brand-sparkle')).toBeNull();
    expect(container.textContent ?? '').not.toContain('切换本对话账号');
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'info',
      message: '已将本对话切换到账号 3',
    });
  });

  it('切号失败时解除在途锁、保留菜单供重选并切为告警 Toast', async () => {
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        sessionSwitchAntigravityAccount: vi.fn(async () => {
          throw new Error('网络超时');
        }),
      },
      configurable: true,
    });

    const container = mountMenu();
    const plus = container.querySelector('button')!;
    await act(async () => {
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    )!;
    await act(async () => {
      menuTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    const slot3Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('账号 3'),
    )!;
    await act(async () => {
      slot3Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(useChatStore.getState().antigravityAccountSwitching[SID]).toBeUndefined();
    expect(useChatStore.getState().sessions.find((s) => s.id === SID)?.antigravityAccountSlot).toBe(1);
    expect(container.textContent ?? '').toContain('切换本对话账号');
    expect(plus.querySelector('.brand-sparkle')).toBeNull();
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'warn',
      message: '切换账号失败：网络超时',
    });
  });
});
