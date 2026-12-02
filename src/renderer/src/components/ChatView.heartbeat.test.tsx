// @vitest-environment jsdom
/**
 * 会话顶栏 Heartbeat 窄列单行化契约测试。
 *
 * 覆盖三层：
 * 1. 纯布局求解器：480 / 492、400 / 412 两档迟滞，±10px 边界抖动不振荡；
 * 2. Heartbeat 状态机：12s / 45s 阈值、normal/compact 文案、颜色、Tip/aria-label；
 * 3. ChatView 真实头部：左右两簇弹性契约、重命名输入可收缩、ResizeObserver
 *    驱动紧凑档与 cwd 二级隐藏（真实窗口像素测量不在 jsdom 能力内）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { setI18nLang } from '../i18nLang';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import ChatView, { Heartbeat } from './ChatView';
import {
  COMPACT_ENTER_PX,
  COMPACT_EXIT_PX,
  DEFAULT_CHAT_HEADER_LAYOUT,
  HIDE_CWD_ENTER_PX,
  HIDE_CWD_EXIT_PX,
  resolveChatHeaderLayout,
  resolveHeartbeatView,
  type ChatHeaderLayout,
} from './chatHeaderLayout';

// 本文件只关心头部两簇与 Heartbeat；Composer 的异步 UI 更新会制造 act 噪声。
vi.mock('./Composer', () => ({ default: () => null }));

const NOW = 1_800_000_000_000;
const SID = 's-heartbeat-header';
const roots: Root[] = [];

function render(element: React.ReactElement): { host: HTMLElement; root: Root } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(element);
  });
  return { host, root };
}

function emptyUi(patch: Partial<SessionUiState> = {}): SessionUiState {
  return {
    messages: [],
    models: { current: '', available: [] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
    ...patch,
  };
}

function seedHeartbeat(idleSec: number, turnStartedAt?: number): void {
  useChatStore.setState({
    ui: {
      [SID]: emptyUi({
        lastActivityAt: NOW - idleSec * 1000,
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
      }),
    },
  });
}

function heartbeatRoot(host: HTMLElement): HTMLElement {
  const el = host.querySelector('[aria-label]');
  expect(el, 'Heartbeat 根节点应带 aria-label').not.toBeNull();
  return el as HTMLElement;
}

function heartbeatText(host: HTMLElement): string {
  const spans = heartbeatRoot(host).querySelectorAll('span');
  return spans[1]?.textContent ?? '';
}

beforeEach(() => {
  setI18nLang('zh');
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    ui: {},
    cronTasks: [],
    rightPanels: {},
    pendingMessages: {},
    settings: { language: 'zh', workspaces: [], browserUse: false } as never,
  });
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setI18nLang('zh');
});

describe('resolveChatHeaderLayout — 宽度档位与 12px 迟滞', () => {
  it('0 / 非法宽度按未测量处理，回落宽档', () => {
    expect(resolveChatHeaderLayout(0)).toEqual(DEFAULT_CHAT_HEADER_LAYOUT);
    expect(resolveChatHeaderLayout(Number.NaN)).toEqual(DEFAULT_CHAT_HEADER_LAYOUT);
  });

  it('< 400：同时进入紧凑档并隐藏次级 cwd', () => {
    expect(resolveChatHeaderLayout(340)).toEqual({ compact: true, hideSecondaryCwd: true });
    expect(resolveChatHeaderLayout(399)).toEqual({ compact: true, hideSecondaryCwd: true });
  });

  it('400–411：cwd 迟滞带保持进入前档位', () => {
    const hidden = resolveChatHeaderLayout(405, { compact: true, hideSecondaryCwd: true });
    expect(hidden.hideSecondaryCwd).toBe(true);
    const visible = resolveChatHeaderLayout(405, { compact: true, hideSecondaryCwd: false });
    expect(visible.hideSecondaryCwd).toBe(false);
    // 到达退出阈值才恢复
    expect(resolveChatHeaderLayout(HIDE_CWD_EXIT_PX, { compact: true, hideSecondaryCwd: true }).hideSecondaryCwd).toBe(false);
  });

  it('412–479：宽 cwd / 紧凑 Heartbeat 可同时成立', () => {
    expect(resolveChatHeaderLayout(420)).toEqual({ compact: true, hideSecondaryCwd: false });
    expect(resolveChatHeaderLayout(479)).toEqual({ compact: true, hideSecondaryCwd: false });
  });

  it('480–491：紧凑档迟滞带保持进入前档位', () => {
    const fromCompact = resolveChatHeaderLayout(490, { compact: true, hideSecondaryCwd: false });
    expect(fromCompact.compact).toBe(true);
    const fromWide = resolveChatHeaderLayout(490, { compact: false, hideSecondaryCwd: false });
    expect(fromWide.compact).toBe(false);
    expect(COMPACT_ENTER_PX).toBe(480);
    expect(COMPACT_EXIT_PX).toBe(492);
  });

  it('>= 492：退出紧凑档并恢复 cwd', () => {
    expect(resolveChatHeaderLayout(492, { compact: true, hideSecondaryCwd: true })).toEqual({
      compact: false,
      hideSecondaryCwd: false,
    });
    expect(resolveChatHeaderLayout(900)).toEqual({ compact: false, hideSecondaryCwd: false });
  });

  it('±10px 边界来回抖动不振荡（480 与 400 两档）', () => {
    let layout: ChatHeaderLayout = resolveChatHeaderLayout(COMPACT_ENTER_PX - 10);
    expect(layout.compact).toBe(true);
    expect(layout.hideSecondaryCwd).toBe(false);
    for (let i = 0; i < 6; i += 1) {
      layout = resolveChatHeaderLayout(COMPACT_ENTER_PX + 10, layout);
      expect(layout.compact, `第 ${i + 1} 次 490px 仍应保持紧凑`).toBe(true);
      layout = resolveChatHeaderLayout(COMPACT_ENTER_PX - 10, layout);
      expect(layout.compact, `第 ${i + 1} 次 470px 仍应保持紧凑`).toBe(true);
    }

    layout = resolveChatHeaderLayout(HIDE_CWD_ENTER_PX - 10);
    expect(layout.hideSecondaryCwd).toBe(true);
    for (let i = 0; i < 6; i += 1) {
      layout = resolveChatHeaderLayout(HIDE_CWD_ENTER_PX + 10, layout);
      expect(layout.hideSecondaryCwd, `第 ${i + 1} 次 410px 仍应隐藏 cwd`).toBe(true);
      layout = resolveChatHeaderLayout(HIDE_CWD_ENTER_PX - 10, layout);
      expect(layout.hideSecondaryCwd, `第 ${i + 1} 次 390px 仍应隐藏 cwd`).toBe(true);
    }

    // 从宽档进入迟滞带不应反向跳变
    expect(resolveChatHeaderLayout(COMPACT_ENTER_PX + 10, { compact: false, hideSecondaryCwd: false }).compact).toBe(false);
    expect(resolveChatHeaderLayout(HIDE_CWD_ENTER_PX + 10, { compact: true, hideSecondaryCwd: false }).hideSecondaryCwd).toBe(false);
  });
});

describe('resolveHeartbeatView — 12s / 45s 单一事实源', () => {
  const labels = {
    working: '执行中',
    waiting: '等待响应',
    stalled: '疑似停滞',
    awaitingPerm: '等待授权',
    awaitingPermShort: '待授权',
    idleSince: '距上次引擎事件 20s',
  };
  const fmtElapsed = (ms: number): string => `${Math.floor(ms / 1000)}s`;

  it('阈值边界：11s 执行中 / 12s 等待 / 44s 等待 / 45s 停滞', () => {
    const base = { awaiting: false, now: NOW, fmtElapsed, labels };
    expect(resolveHeartbeatView({ ...base, idleSec: 11 }).state).toBe('working');
    expect(resolveHeartbeatView({ ...base, idleSec: 12 }).state).toBe('waiting');
    expect(resolveHeartbeatView({ ...base, idleSec: 44 }).state).toBe('waiting');
    expect(resolveHeartbeatView({ ...base, idleSec: 45 }).state).toBe('stalled');
  });

  it('正常档文案、颜色与完整提示', () => {
    const working = resolveHeartbeatView({
      awaiting: false,
      idleSec: 3,
      turnStart: NOW - 63_000,
      now: NOW,
      fmtElapsed,
      labels,
    });
    expect(working.normalLabel).toBe('执行中 · 63s');
    expect(working.compactLabel).toBe('63s');
    expect(working.dotClass).toContain('bg-ok');
    expect(working.tooltip).toContain('执行中 · 63s');

    const waiting = resolveHeartbeatView({ awaiting: false, idleSec: 20, now: NOW, fmtElapsed, labels });
    expect(waiting.normalLabel).toBe('等待响应 20s');
    expect(waiting.compactLabel).toBe('20s');
    expect(waiting.toneClass).toBe('text-warn');

    const stalled = resolveHeartbeatView({ awaiting: false, idleSec: 59, now: NOW, fmtElapsed, labels });
    expect(stalled.normalLabel).toBe('疑似停滞 59s');
    expect(stalled.compactLabel).toBe('59s');
    expect(stalled.dotClass).toBe('bg-err');
    expect(stalled.toneClass).toBe('text-err');
  });

  it('等待授权优先于停滞，紧凑档用短词', () => {
    const view = resolveHeartbeatView({ awaiting: true, idleSec: 90, now: NOW, fmtElapsed, labels });
    expect(view.state).toBe('awaiting');
    expect(view.normalLabel).toBe('等待授权');
    expect(view.compactLabel).toBe('待授权');
    expect(view.tooltip).toBe('等待授权');
    expect(view.dotClass).toContain('bg-warn');
  });
});

describe('Heartbeat 组件 — normal / compact 双档渲染', () => {
  const normalCases: Array<{
    name: string;
    idleSec: number;
    turnStartedAt?: number;
    awaiting?: boolean;
    zh: string;
    en: string;
  }> = [
    { name: 'working 带本轮用时', idleSec: 3, turnStartedAt: NOW - 63_000, zh: '执行中 · 1m03s', en: 'Working · 1m03s' },
    { name: 'working 无本轮起点', idleSec: 5, zh: '执行中', en: 'Working' },
    { name: 'waiting', idleSec: 20, turnStartedAt: NOW - 63_000, zh: '等待响应 20s', en: 'Waiting 20s' },
    { name: 'stalled', idleSec: 59, turnStartedAt: NOW - 63_000, zh: '疑似停滞 59s', en: 'Possibly stalled 59s' },
    { name: 'awaiting', idleSec: 20, awaiting: true, zh: '等待授权', en: 'Needs approval' },
  ];

  for (const lang of ['zh', 'en'] as const) {
    it(`常规档保留完整状态文案（${lang}）`, () => {
      for (const c of normalCases) {
        setI18nLang(lang);
        seedHeartbeat(c.idleSec, c.turnStartedAt);
        const { host, root } = render(
          <Heartbeat sessionId={SID} busy awaiting={c.awaiting} compact={false} />,
        );
        expect(heartbeatText(host), `${lang} · ${c.name}`).toBe(c[lang]);
        const el = heartbeatRoot(host);
        expect(el.className).toContain('shrink-0');
        expect(el.className).toContain('whitespace-nowrap');
        const textSpan = el.querySelectorAll('span')[1] as HTMLElement;
        expect(textSpan.className).toContain('whitespace-nowrap');
        const dot = el.querySelectorAll('span')[0] as HTMLElement;
        expect(dot.className).toContain('h-1.5');
        expect(dot.className).toContain('w-1.5');
        expect(dot.className).toContain('shrink-0');
        expect(dot.className).toContain('translate-y-px');
        expect(el.querySelectorAll('[title]').length, `${c.name} 不得有原生 title`).toBe(0);
        act(() => {
          root.unmount();
        });
        roots.splice(roots.indexOf(root), 1);
      }
    });

    it(`紧凑档只显示秒数/短授权词（${lang}）`, () => {
      const compactCases: Array<{
        name: string;
        idleSec: number;
        turnStartedAt?: number;
        awaiting?: boolean;
        text: string;
      }> = [
        { name: 'working 带用时', idleSec: 3, turnStartedAt: NOW - 63_000, text: '1m03s' },
        { name: 'working 无用时（仅圆点）', idleSec: 5, text: '' },
        { name: 'waiting', idleSec: 20, text: '20s' },
        { name: 'stalled', idleSec: 59, text: '59s' },
        { name: 'awaiting', idleSec: 20, awaiting: true, text: lang === 'zh' ? '待授权' : 'Approve' },
      ];
      for (const c of compactCases) {
        setI18nLang(lang);
        seedHeartbeat(c.idleSec, c.turnStartedAt);
        const { host, root } = render(
          <Heartbeat sessionId={SID} busy awaiting={c.awaiting} compact />,
        );
        expect(heartbeatText(host), `${lang} · ${c.name}`).toBe(c.text);
        expect(heartbeatRoot(host).getAttribute('aria-label')).toBeTruthy();
        act(() => {
          root.unmount();
        });
        roots.splice(roots.indexOf(root), 1);
      }
    });
  }

  it('紧凑停滞档通过 Tip 暴露完整状态 + 静默时长，且无原生 title', async () => {
    seedHeartbeat(59);
    const { host, root } = render(<Heartbeat sessionId={SID} busy compact />);
    const el = heartbeatRoot(host);
    expect(el.getAttribute('aria-label')).toContain('疑似停滞 59s');
    expect(el.getAttribute('aria-label')).toContain('距上次引擎事件 59s');
    expect(el.querySelectorAll('[title]').length).toBe(0);

    // Tip 默认 400ms 进入延迟；pointerover 触发 React 的 onPointerEnter。
    await act(async () => {
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip, '悬停后应出现 Tip 浮层').not.toBeNull();
    expect(tooltip?.textContent).toContain('疑似停滞 59s');
    expect(tooltip?.textContent).toContain('距上次引擎事件 59s');

    await act(async () => {
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
  });
});

describe('ChatView 头部两簇布局 — 单行化契约', () => {
  class MockResizeObserver {
    static instances: MockResizeObserver[] = [];
    readonly observed: Element[] = [];
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      MockResizeObserver.instances.push(this);
    }
    observe(el: Element): void {
      this.observed.push(el);
    }
    unobserve(): void {}
    disconnect(): void {}
    trigger(): void {
      this.cb([], this as unknown as ResizeObserver);
    }
  }

  function mockBridge(): void {
    const bridge: Record<string, ReturnType<typeof vi.fn>> = {
      worktreeInspect: vi.fn(async () => ({ available: false, nonGitFolders: [] })),
      worktreeIsolatePrecheck: vi.fn(async () => null),
      sessionChangesList: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
      sessionUsageCost: vi.fn(async () => null),
      sessionMessagesGet: vi.fn(async () => []),
      sessionSetRightPanel: vi.fn(async () => undefined),
      cronList: vi.fn(async () => []),
      notificationMarkReadForSession: vi.fn(async () => undefined),
    };
    window.cyberslots = new Proxy(bridge, {
      get: (target, key) =>
        key in target
          ? target[key as string]
          : vi.fn(async () => undefined),
    }) as unknown as typeof window.cyberslots;
  }

  function seedChatView(): void {
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'Heartbeat Header',
          cwd: '/tmp/heartbeat-work',
          chatMode: 'work',
          engine: 'codex',
          status: 'running',
          createdAt: NOW,
          updatedAt: NOW,
        } as unknown as SessionMeta,
      ],
      activeSessionId: SID,
      ui: {
        [SID]: emptyUi({
          hydrated: true,
          lastActivityAt: NOW - 20_000,
          turnStartedAt: NOW - 60_000,
        }),
      },
    });
  }

  beforeEach(() => {
    mockBridge();
  });

  it('两簇弹性 + 标题/重命名输入可收缩 + Heartbeat 不收缩不换行', async () => {
    seedChatView();
    const { host } = render(<ChatView sessionId={SID} />);
    const header = host.querySelector('header') as HTMLElement;
    expect(header).not.toBeNull();
    expect(
      header.className,
      'wcoSafeArea 契约要求 header 类名子串逐字保留',
    ).toContain('flex h-12 shrink-0 items-center gap-3 px-5');

    const identity = header.firstElementChild as HTMLElement;
    expect(identity.className).toContain('flex');
    expect(identity.className).toContain('min-w-0');
    expect(identity.className).toContain('flex-1');
    expect(identity.className).toContain('items-center');
    expect(identity.className).toContain('gap-3');

    const status = header.lastElementChild as HTMLElement;
    expect(status.className).toContain('flex');
    expect(status.className).toContain('shrink-0');
    expect(status.className).toContain('items-center');
    expect(status.className).toContain('gap-3');
    expect(status.className).toContain('whitespace-nowrap');

    const heartbeat = status.querySelector('[aria-label]') as HTMLElement;
    expect(heartbeat, 'Heartbeat 必须在右侧状态簇内').not.toBeNull();
    expect(heartbeat.className).toContain('shrink-0');
    expect(heartbeat.className).toContain('whitespace-nowrap');
    const textSpan = heartbeat.querySelectorAll('span')[1] as HTMLElement;
    expect(textSpan.className).toContain('whitespace-nowrap');

    // 触发标题内联重命名，确认输入框也是可收缩的
    const menuBtn = [...header.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    );
    expect(menuBtn, '应找到头部 ⋯ 菜单按钮').toBeTruthy();
    await act(async () => {
      menuBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const renameItem = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('重命名会话'),
    );
    expect(renameItem, '应找到「重命名会话」菜单项').toBeTruthy();
    await act(async () => {
      renameItem?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = header.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.className).toContain('min-w-0');
    expect(input.className).toContain('max-w-full');
  });

  it('ResizeObserver 宽度变化：340 紧凑隐藏 cwd / 412 恢复 cwd / 492 退出紧凑档', async () => {
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    seedChatView();
    const { host } = render(<ChatView sessionId={SID} />);
    const header = host.querySelector('header') as HTMLElement;
    const observer = MockResizeObserver.instances.find((o) => o.observed.includes(header));
    expect(observer, 'ChatView 应注册 header ResizeObserver').toBeTruthy();

    const setWidth = (width: number): void => {
      Object.defineProperty(header, 'clientWidth', { configurable: true, value: width });
      act(() => {
        observer?.trigger();
      });
    };

    setWidth(340);
    let heartbeat = header.querySelector('[aria-label]') as HTMLElement;
    expect(heartbeat.textContent, '340px 紧凑档应显示短秒数').toBe('20s');
    expect(header.textContent, '340px 应隐藏次级 cwd').not.toContain('/tmp/heartbeat-work');

    setWidth(420);
    heartbeat = header.querySelector('[aria-label]') as HTMLElement;
    expect(heartbeat.textContent, '420px 仍在紧凑档').toBe('20s');
    expect(header.textContent, '420px 恢复 cwd').toContain('/tmp/heartbeat-work');

    setWidth(490);
    heartbeat = header.querySelector('[aria-label]') as HTMLElement;
    expect(heartbeat.textContent, '490px 处于迟滞带，保持紧凑').toBe('20s');

    setWidth(492);
    heartbeat = header.querySelector('[aria-label]') as HTMLElement;
    expect(heartbeat.textContent, '492px 退出紧凑档，恢复完整文案').toBe('等待响应 20s');
  });
});
