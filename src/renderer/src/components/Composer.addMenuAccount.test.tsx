// @vitest-environment jsdom
/**
 * 桌面端 `+` 菜单手动切号回归契约：
 * - 入口严格只在 `+` 菜单内，绝不渲染在主工具栏外侧；
 * - 仅多账号 Antigravity 对话可见（非 agy 或单账号模式均不出现）；
 * - Pro 模型（如 gemini-4-neon）对已坐实无 Pro 通道的账号禁选并给原因；
 * - 基础模型（如 gemini-4-hydrogen）对仅含 Hydrogen 的非 3P 账号正常放行；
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
      email: 'pro.member@example.com',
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
    modelId: 'gemini-4-neon',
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
          models: { current: 'gemini-4-neon', available: ['gemini-4-neon', 'gemini-4-hydrogen', 'old-model'] },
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

  it('非 antigravity 或单账号平台：不渲染切号入口，但单账号提供只读「当前账号」以便对话内查余量', async () => {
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
    expect(container.textContent ?? '').not.toContain('当前账号');

    // 重新挂载单账号运行中 antigravity 对话（避免在非 act 中切换会话状态触发 warning）
    for (const r of roots.splice(0)) await act(async () => r.unmount());
    document.body.innerHTML = '';

    const singlePool: AntigravityAccountPoolSnapshot = {
      ...multiPool,
      multiAccountSupported: false,
    };
    const refreshSingle = vi.fn(async () => singlePool);
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        antigravityAccountsGet: vi.fn(async () => singlePool),
        antigravityAccountRefresh: refreshSingle,
      },
      configurable: true,
    });
    await act(async () => {
      useChatStore.setState({ sessions: [makeSession({ status: 'running' })] });
    });

    const singleContainer = mountMenu();
    const singlePlus = singleContainer.querySelector('button');
    await act(async () => {
      singlePlus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(singleContainer.textContent ?? '').not.toContain('切换账号');
    expect(singleContainer.textContent ?? '').toContain('当前账号');
    expect(singleContainer.textContent ?? '').toContain('默认账号');
    expect(singleContainer.textContent ?? '').toContain('100%');

    // 单账号模式在运行中也能进入「当前账号」子菜单查看明细与单槽刷新，且不误显多账号切号提示
    const currentEntry = Array.from(singleContainer.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('当前账号'),
    )!;
    await act(async () => {
      currentEntry.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(singleContainer.textContent ?? '').not.toContain('切换本对话账号');
    expect(singleContainer.textContent ?? '').not.toContain('当前回合进行中，请等待结束或停止后再切换账号');
    expect(singleContainer.textContent ?? '').toContain('current-free@example.com');

    const slotRefresh = singleContainer.querySelector<HTMLButtonElement>('button[aria-label="刷新此账号额度"]')!;
    await act(async () => {
      slotRefresh.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(refreshSingle).toHaveBeenCalledWith(1);
  });

  it('多账号 agy：点击 + 展示入口，进入子视图可切到 Pro 账号 3，禁选免费账号 4', async () => {
    useChatStore.setState({
      antigravityModels: [
        { slug: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', efforts: ['high'] },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
      ],
    });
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
    expect(menuTrigger?.textContent).toContain('#1');
    // 加号一级菜单胶囊只展示 5h/7d 合并瓶颈剩余百分比，不展开 5小时/7天 标签
    expect(menuTrigger?.querySelector('[data-account-pill-quota]')?.textContent).toBe('100%');
    expect(menuTrigger?.textContent).not.toContain('5小时');
    expect(menuTrigger?.textContent).not.toContain('7天');

    await act(async () => {
      menuTrigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(container.textContent ?? '').toContain('切换本对话账号');
    const buttons = Array.from(container.querySelectorAll('button'));
    const slot4Btn = buttons.find((b) => (b.textContent ?? '').includes('#4'));
    const slot3Btn = buttons.find((b) => (b.textContent ?? '').includes('#3'));
    expect(slot4Btn?.disabled).toBe(true);
    expect(slot4Btn?.className).toContain('opacity-45');
    expect(slot4Btn?.textContent).toContain('当前模型需要 Pro 会员');
    expect(slot3Btn?.disabled).toBe(false);
    // 二级账号子菜单去掉 @gmail.com 后缀与 Pro/免费版 标签，并列出 5小时 / 7天 窗口明细（本 mock 仅含 5h 窗口）
    expect(slot3Btn?.textContent).toContain('pro.member');
    expect(slot3Btn?.textContent).not.toContain('@gmail.com');
    expect(slot3Btn?.textContent).toContain('Claude');
    expect(slot3Btn?.textContent).toContain('5小时');
    expect(slot3Btn?.textContent).toContain('90%');
    expect(slot3Btn?.textContent).toContain('Gemini');
    expect(slot3Btn?.textContent).toContain('100%');
    expect(slot3Btn?.textContent).not.toMatch(/\bPro\b/);
    // 非 gmail.com 邮箱保留完整地址
    const slot1Btn = buttons.find((b) => (b.textContent ?? '').includes('#1'));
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
    // 单槽切号目录落入对应槽分桶，不得覆写全局池级模型总集
    expect(updatedState.antigravitySlotModels[3]?.map((m) => m.slug)).toEqual(['gemini-4-hydrogen']);
    expect(updatedState.antigravityModels.map((m) => m.slug)).toEqual(['gemini-4-hydrogen', 'claude-opus-4-6']);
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
      (b.textContent ?? '').includes('#3'),
    );
    expect(slot3Btn?.disabled).toBe(true);
    // 回合进行中仅禁切号但保留满透明度以便查看各槽额度（不套 opacity-45 变虚）
    expect(slot3Btn?.className).not.toContain('opacity-45');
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
      (b.textContent ?? '').includes('#3'),
    );
    expect(slot3Btn?.disabled).toBe(true);
    expect(slot3Btn?.textContent).toContain('当前账号缺少该模型通道权限');
    expect(slot3Btn?.parentElement?.tagName).toBe('SPAN');
    expect(slot3Btn?.parentElement?.className).toContain('block w-full');
  });

  it('Hydrogen 会话放行仅含 Hydrogen 的非 3P 账号，高阶模型按 model-unsupported / pro-missing 精准提示', async () => {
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
    (window.cyberslots.antigravityAccountsGet as ReturnType<typeof vi.fn>).mockResolvedValue(hydrogenPool);
    useChatStore.setState({
      sessions: [makeSession({ antigravityAccountSlot: 7, modelId: 'gemini-4-hydrogen' })],
      ui: {
        [SID]: {
          messages: [],
          models: { current: 'gemini-4-hydrogen', available: ['gemini-4-hydrogen', 'gemini-4-neon'] },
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

    const slot13Btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#13'),
    );
    expect(slot13Btn?.disabled).toBe(false);
    expect(slot13Btn?.textContent).not.toContain('当前模型需要 Pro 会员');
    expect(slot13Btn?.textContent).toContain('51%');

    // 切到高阶模型 gemini-4-neon：#13 提示需 Pro 会员，有 3P 但无 Neon 的 #15 提示不支持该模型
    act(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((item) => (item.id === SID ? { ...item, modelId: 'gemini-4-neon' } : item)),
        ui: {
          ...s.ui,
          [SID]: { ...s.ui[SID]!, models: { current: 'gemini-4-neon', available: ['gemini-4-hydrogen', 'gemini-4-neon'] } },
        },
      }));
    });
    await flushMicrotasks();
    const slot13Neon = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#13'),
    );
    const slot15Neon = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#15'),
    );
    expect(slot13Neon?.disabled).toBe(true);
    expect(slot13Neon?.textContent).toContain('当前模型需要 Pro 会员');
    expect(slot15Neon?.disabled).toBe(true);
    expect(slot15Neon?.textContent).toContain('当前账号不支持该模型');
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

    // 按槽位升序排列：当前槽 1 在前，参考过期槽 3 在后
    const orderedEmails = Array.from(container.querySelectorAll('button'))
      .map((b) => b.textContent ?? '')
      .filter((txt) => txt.includes('@example.com'));
    expect(orderedEmails[0]).toContain('slot1@example.com');
    expect(orderedEmails[1]).toContain('stale3@example.com');

    // 点击槽 3 右侧单槽刷新钮
    const refreshBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="刷新此账号额度"]'));
    expect(refreshBtns).toHaveLength(2);
    await act(async () => {
      refreshBtns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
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
      (b.textContent ?? '').includes('#3'),
    )!;
    await act(async () => {
      slot3Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    // 1. 子菜单内：目标行高亮（不置灰 opacity-45）、带 BrandSpinner 与「切换中…」流光，其余可用槽禁用
    const slot3Pending = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('#3'),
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
      message: '正在切换到 #3…',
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
      (b.textContent ?? '').includes('#3'),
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
      message: '已将本对话切换到 #3',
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
      (b.textContent ?? '').includes('#3'),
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

  it('打开账号子菜单时不改排序，仅通过容器 scrollTop 自动定位当前账号到视窗中央并按单值木桶口径、低额度显倒计时', async () => {
    const now = Date.now();
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const bigPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: Array.from({ length: 13 }, (_, idx) => {
        const slot = idx + 1;
        return {
          slot,
          isolated: slot > 1,
          configured: true,
          status: 'ready' as const,
          email: `user${slot}@example.com`,
          quota: {
            queriedAt: now,
            windows: [
              { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 0.9 },
              {
                channel: 'gemini' as const,
                window: '5h' as const,
                remainingFraction: 1,
              },
              {
                channel: 'gemini' as const,
                window: 'weekly' as const,
                remainingFraction: slot === 13 ? 0.25 : 0.95,
                resetsAt: now + 2 * 86_400_000 + 3 * 3_600_000 + 60_000,
              },
            ],
          },
        };
      }),
    };
    let pushListener: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        antigravityAccountsGet: vi.fn(async () => bigPool),
        onAntigravityAccountsUpdated: vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
          pushListener = cb;
          return () => {
            pushListener = undefined;
          };
        }),
      },
      configurable: true,
    });
    useChatStore.setState({
      sessions: [makeSession({ antigravityAccountSlot: 13, status: 'running' })],
    });

    const container = mountMenu();
    const plus = container.querySelector('button')!;
    await act(async () => {
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    // 运行中胶囊按当前通道（gemini）展示 5h / 7d 各自剩余（100%/25%）且分段着色
    const menuTrigger = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('切换账号'),
    )!;
    expect(menuTrigger.textContent).toContain('#13');
    const pillQuota = menuTrigger.querySelector('[data-account-pill-quota]');
    expect(pillQuota?.textContent).toBe('100%/25%');
    expect(pillQuota?.querySelector('.text-ok')?.textContent).toBe('100%');
    expect(pillQuota?.querySelector('.text-warn')?.textContent).toBe('25%');

    // 打开前挂好滚动容器几何信息桩（模拟 .pop-in scale(0.96) 动画帧：视口 256*0.96、每行 56*0.96、第 13 号排在最后）
    const scale = 0.96;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.className.includes('max-h-64')) {
        return { top: 100, bottom: 100 + 256 * scale, left: 0, right: 360, width: 360, height: 256 * scale, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-account-current-row') === 'true') {
        const top = 100 + 12 * 56 * scale;
        const height = 56 * scale;
        return { top, bottom: top + height, left: 0, right: 360, width: 360, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    });

    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('max-h-64') ? 256 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('max-h-64') ? 13 * 56 : 0;
      },
    });

    try {
      await act(async () => {
        menuTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flushMicrotasks();

      const listEl = container.querySelector<HTMLDivElement>('.max-h-64')!;
      // 保留原排序：槽 1..12 在前，当前槽 13 仍在最后，但容器自动滚到底部把它带进视窗（已归一化 scale(0.96)）
      const rowLabels = Array.from(listEl.querySelectorAll('button[aria-current], button:not([aria-label])'))
        .map((b) => b.textContent ?? '')
        .filter((txt) => /#\d+/.test(txt));
      expect(rowLabels[0]).toContain('#1');
      expect(rowLabels[rowLabels.length - 1]).toContain('#13');
      expect(listEl.scrollTop).toBe(13 * 56 - 256);
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();

      // 用户手滑改变 scrollTop 后收到账号池推送更新，不应抢回 scrollTop
      listEl.scrollTop = 40;
      await act(async () => {
        pushListener?.({ ...bigPool, queriedAt: now + 1000 });
      });
      expect(listEl.scrollTop).toBe(40);

      // 二级子菜单按窗口列出 5小时 / 7天 详情，高/低额度窗口只要带有效 resetsAt 即附带恢复倒计时
      const slot1Row = Array.from(listEl.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('user1@example.com'),
      )!;
      expect(slot1Row.textContent).toContain('5小时');
      expect(slot1Row.textContent).toContain('100%');
      expect(slot1Row.textContent).toContain('7天');
      expect(slot1Row.textContent).toContain('95%');
      expect(slot1Row.textContent).not.toContain('100%/95%');
      expect(slot1Row.textContent).toContain('恢复 2d3h');

      const slot13Row = listEl.querySelector('button[aria-current="true"]')!;
      expect(slot13Row.textContent).toContain('5小时');
      expect(slot13Row.textContent).toContain('100%');
      expect(slot13Row.textContent).toContain('7天');
      expect(slot13Row.textContent).toContain('25%');
      expect(slot13Row.textContent).not.toContain('100%/25%');
      expect(slot13Row.textContent).toContain('恢复 2d3h');
    } finally {
      rectSpy.mockRestore();
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
    }
  });

  it('子菜单初始空列表后异步拉回账号池时，仍会触发一次自动居中定位', async () => {
    const now = Date.now();
    const emptyPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'u1@example.com' }],
    };
    const delayedPool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: now,
      multiAccountSupported: true,
      accounts: Array.from({ length: 13 }, (_, idx) => ({
        slot: idx + 1,
        isolated: idx > 0,
        configured: true,
        status: 'ready' as const,
        email: `u${idx + 1}@example.com`,
      })),
    };
    let pushListener: ((snap: AntigravityAccountPoolSnapshot) => void) | undefined;
    Object.defineProperty(window, 'cyberslots', {
      value: {
        ...window.cyberslots,
        antigravityAccountsGet: vi.fn(async () => emptyPool),
        onAntigravityAccountsUpdated: vi.fn((cb: (snap: AntigravityAccountPoolSnapshot) => void) => {
          pushListener = cb;
          return () => {
            pushListener = undefined;
          };
        }),
      },
      configurable: true,
    });
    useChatStore.setState({
      sessions: [makeSession({ antigravityAccountSlot: 13, status: 'idle' })],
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
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.className.includes('max-h-64')) {
        return { top: 100, bottom: 356, left: 0, right: 360, width: 360, height: 256, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-account-current-row') === 'true') {
        return { top: 100 + 12 * 56, bottom: 100 + 13 * 56, left: 0, right: 360, width: 360, height: 56, x: 0, y: 100 + 12 * 56, toJSON: () => ({}) } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    });
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('max-h-64') ? 256 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('max-h-64') ? 13 * 56 : 0;
      },
    });

    try {
      await act(async () => {
        menuTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flushMicrotasks();
      // 打开瞬间槽 13 尚未在 emptyPool 中，此时 scrollTop 尚未设置
      expect(container.querySelector<HTMLDivElement>('.max-h-64')?.scrollTop).toBe(0);

      // 异步返回完整池后触发延迟自动居中定位
      await act(async () => {
        pushListener?.(delayedPool);
      });
      await flushMicrotasks();
      expect(container.querySelector<HTMLDivElement>('.max-h-64')?.scrollTop).toBe(13 * 56 - 256);
    } finally {
      rectSpy.mockRestore();
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
    }
  });
});
