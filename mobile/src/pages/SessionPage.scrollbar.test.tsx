/**
 * @vitest-environment jsdom
 *
 * 手机端「对话正文」滚动容器的滚动条策略锚点（契约 96 / 357）。
 *
 * 物理根：Chromium 里自绘的 4px 滚动条是**非 overlay** 的 —— 内容一旦溢出，滑块
 * 显形的同时会实打实吃掉 4px 内容宽（`.scroll-quiet` 只是把滑块画成透明，槽位仍在，
 * 所以它治不了宽度突变）。右对齐的提问气泡（`max-w-[85%]`）因此整体左移并变窄，
 * 正落在换行边界上的正文立刻多折一行、气泡高度跳一下 —— 用户实测反馈「出现滚动条
 * 会影响提问气泡位置和宽度造成里面内容换行」。
 *
 * 口径：正文容器显式挂 `no-scrollbar`（`scrollbar-width: none` +
 * `::-webkit-scrollbar { display: none }`，槽位恒为 0，手势/惯性滚动完整保留），
 * 滚动条不再占位后左右呼吸留白由对称 `px-4` 承担 —— 于是「有没有滚动条」不再是
 * 影响正文宽度的变量。主对话与分支对话覆盖层是同一套正文容器，必须同源。
 *
 * 可失败性（契约 203）：删掉任一处的 `no-scrollbar`，对应断言即红；把 `px-4` 换成
 * 非对称的 `pl-4 pr-3`（隐藏滚动条后槽位归零，右侧会凭空窄 4px）同样红；给正文容器
 * 补回 `scrollbar-stable`（`scrollbar-width: none` 下槽位恒为 0，留着只会谎报防抖）
 * 也红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// vi.mock 被 Vitest 提升到顶层静态 import 之前，此处必须通过动态 import 载入共享替身（见 @test/rpcClientMock）
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import SideChatOverlay from '../components/SideChatOverlay';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SidechatOpenResult } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');

const SESSION_ID = 'sess-scrollbar-1';
const BRANCH_ID = 'br-scrollbar-1';

const RUNTIME = {
  models: { current: 'gpt-5', available: ['gpt-5'] },
  modes: { current: 'default', available: ['default'], planMode: false },
} as unknown as SessionRuntimeView;

const branch: SidechatOpenResult = {
  id: BRANCH_ID,
  title: '滚动条测试分支',
  engine: 'codex',
  status: 'idle',
  cwd: '/test',
  chatMode: 'chat',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  forkSeedCount: 0,
};

/** 左右水平内边距是否对称：`px-N` / `p-N` 天然对称，`pl-N`+`pr-N` 必须同值。 */
function symmetricHorizontalPadding(tokens: string[]): boolean {
  if (tokens.some((t) => /^px-/.test(t) || /^p-/.test(t))) return true;
  const pl = tokens.find((t) => /^pl-/.test(t));
  const pr = tokens.find((t) => /^pr-/.test(t));
  return !!pl && !!pr && pl.slice(3) === pr.slice(3);
}

/** 断言对话正文滚动容器：滚动条彻底隐藏 + 左右呼吸留白对称 + 不预留槽位。 */
function expectNoScrollbarGutter(scroller: Element | null): void {
  expect(scroller).toBeTruthy();
  const tokens = Array.from((scroller as HTMLElement).classList);
  // 契约 357 的显式选边：必须点名 no-scrollbar，严禁吃全局桌面口径默认。
  expect(tokens).toContain('no-scrollbar');
  // 滚动条不再占位 → 左右内边距必须对称，否则正文整体偏 4px（契约 96）。
  expect(symmetricHorizontalPadding(tokens)).toBe(true);
  // `scrollbar-width: none` 下槽位恒为 0，槽位预留类留着只会谎报防抖机制。
  expect(tokens).not.toContain('scrollbar-stable');
}

describe('手机端对话正文滚动条：滚动条有无都不影响正文宽度（契约 96 / 357）', () => {
  const hosts: HTMLDivElement[] = [];
  const roots: Root[] = [];

  function mountHost(): HTMLDivElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    hosts.push(host);
    return host;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [],
      runtimeBySession: {},
      streamBySession: {},
      queues: {},
      approvals: [],
      sessionsLoaded: true,
      connState: 'ready',
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    for (const host of hosts.splice(0)) host.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('主对话正文容器隐藏滚动条（no-scrollbar + 对称 px-4），宽度不随内容增减突变', async () => {
    useRemoteStore.setState({
      sessions: [
        {
          id: SESSION_ID,
          engine: 'kimi',
          title: '滚动条测试会话',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: Date.now(),
        },
      ],
      runtimeBySession: { [SESSION_ID]: RUNTIME },
    });
    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return { total: 0, items: [] };
      }
      if (method === 'session.getRuntime') return RUNTIME;
      if (method === 'session.getQueued') return { sessionId: SESSION_ID, items: [] };
      return {};
    });

    const host = mountHost();
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<SessionPage sessionId={SESSION_ID} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    const scroller = host.querySelector('.session-scroll');
    expectNoScrollbarGutter(scroller);
    // 2px 浮层滚动指示线挂在 .session-scroll 外部（不占内容区宽度）
    const thumb = host.querySelector('[data-overlay-scroll-thumb]');
    expect(thumb).toBeTruthy();
    expect(scroller?.contains(thumb)).toBe(false);
  });

  it('分支对话覆盖层正文容器同源：同样隐藏滚动条 + 对称呼吸留白', async () => {
    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      // runtime 缺省 → 工具栏控件不挂载，避免把无关 RPC 拉进断言（同 SideChatOverlay 用例）。
      if (method === 'session.getRuntime') throw new Error('no runtime');
      return {};
    });

    const host = mountHost();
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={branch}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    const scroller = host.querySelector('.session-scroll');
    expectNoScrollbarGutter(scroller);
    const thumb = host.querySelector('[data-overlay-scroll-thumb]');
    expect(thumb).toBeTruthy();
    expect(scroller?.contains(thumb)).toBe(false);
  });

  it('标题操作菜单回合目录入口与桌面 >= 2 轮同源：1 轮隐藏、2 轮显示并可拉起回合目录抽屉', async () => {
    useRemoteStore.setState({
      sessions: [
        {
          id: SESSION_ID,
          engine: 'codex',
          title: '门槛验证测试会话',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: Date.now(),
        },
      ],
      runtimeBySession: { [SESSION_ID]: RUNTIME },
    });

    let currentItems = [
      { id: 'u-1', turnId: 1, kind: 'user' as const, text: '仅第一轮提问', createdAt: 10 },
      { id: 't-1', turnId: 1, kind: 'text' as const, text: '第一轮回复', streaming: false, createdAt: 11 },
    ];
    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return { total: currentItems.length, items: currentItems };
      }
      if (method === 'session.getRuntime') return RUNTIME;
      if (method === 'session.getQueued') return { sessionId: SESSION_ID, items: [] };
      return {};
    });

    const host = mountHost();
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<SessionPage sessionId={SESSION_ID} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    // 1 轮时打开标题菜单 → 不显示「回合目录」
    const titleBtn = host.querySelector<HTMLButtonElement>('button[aria-label="对话操作"]');
    expect(titleBtn).not.toBeNull();
    await act(async () => {
      titleBtn!.click();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(host.querySelector('[data-title-menu-item="turn-outline"]')).toBeNull();

    // 关闭菜单，推进到 2 轮问答
    currentItems = [
      ...currentItems,
      { id: 'u-2', turnId: 2, kind: 'user' as const, text: '第二轮提问', createdAt: 20 },
      { id: 't-2', turnId: 2, kind: 'text' as const, text: '第二轮回复', streaming: false, createdAt: 21 },
    ];
    await act(async () => {
      useRemoteStore.getState().invalidateMessages(SESSION_ID);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    const outlineBtn2 = host.querySelector<HTMLButtonElement>('[data-title-menu-item="turn-outline"]');
    expect(outlineBtn2).not.toBeNull();
    expect(outlineBtn2?.textContent).toContain('回合目录');
    expect(outlineBtn2?.textContent).toContain('2');

    // 点击「回合目录」→ 拉起抽屉并渲染 2 条回合行
    await act(async () => {
      outlineBtn2!.click();
      await vi.advanceTimersByTimeAsync(50);
    });
    const sheetRows = document.body.querySelectorAll('[data-turn-outline-row]');
    expect(sheetRows).toHaveLength(2);
  });
});
