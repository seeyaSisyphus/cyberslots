// @vitest-environment jsdom
/**
 * 工具卡进度 / 组摘要的渲染锚点（claude tool_progress / tool_use_summary）：
 *  ① 进行中工具卡显示引擎自报耗时（≥2s 才出现；终态不显示）；
 *  ② 工具组的引擎摘要渲染在组头第二行（折叠态与进行中都可见）；
 *  ③ 摘要缺失时不留空槽。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import MessageList from './MessageList';

const mockChat = vi.hoisted(() => ({
  // 完成态组摘要用例：idle 避免「流尾驻留」把组保持在活动窗（在途形态由
  // SessionPage/驻留用例覆盖）。
  sessions: [{ id: 's1', status: 'idle' as 'idle' | 'running' }],
  sending: {},
  dispatching: {},
  settings: {},
  undoing: {},
}));

// 未声明字段回落到稳定空对象：`useLayoutWake()` 等把 store 字段放进 effect 依赖，
// 每次读取新建 `{}` 会让依赖每帧都变 → setTick → 重渲染的死循环。
const EMPTY_STORE_SLICE: Record<string, unknown> = Object.freeze({});
const mockChatState = new Proxy(mockChat, {
  get(target, prop) {
    if (prop in target) return Reflect.get(target, prop);
    return EMPTY_STORE_SLICE;
  },
});

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown => selector(mockChatState);
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never>; raceRoleSessionIds: ReadonlySet<string> }) => unknown): unknown =>
    selector({ races: {}, raceRoleSessionIds: new Set() }),
}));

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

beforeEach(() => {

  // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

  setI18nLang('zh');
  mockChat.sessions[0]!.status = 'idle';
  vi.useFakeTimers();
  // 夹具时间戳是固定小整数（1000/2000/3000），若让假时钟从真实 now 起走，
  // 组头聚合耗时 = now - createdAt 会随墙钟漂成「29942906m 5s」这类天文值，
  // 其秒位在满载时会偶然等于断言里的 12s / 1s → 假红。把系统时间钉在夹具附近，
  // 让任何墙钟外推都稳定落在 ~5s。
  vi.setSystemTime(8000);
  // 回合统计行的费用查询走 preload 桥：jsdom 里给最小替身。
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    turnUsageCosts: async () => [],
  };
});

function user(id: string): UnifiedMessage {
  return { kind: 'user', id, turnId: 1, text: 'go', createdAt: 1000 } as UnifiedMessage;
}

type ToolContent = Extract<UnifiedMessage, { kind: 'tool_call' }>['content'];

function shell(id: string, status: 'in_progress' | 'completed', content: ToolContent): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: 'npm test',
    toolKind: 'execute',
    status,
    createdAt: 2000,
    content,
  };
}

function read(id: string, status: 'completed' | 'failed', content: ToolContent = {}): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: 'Read src/a.ts',
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt: 3000,
    content,
  };
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

import { setI18nLang } from '../i18nLang';

describe('工具卡进度与组摘要渲染', () => {
  it('进行中 shell 卡显示引擎耗时（12s）；<2s 不显示', async () => {
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'in_progress', { command: 'npm test', elapsedMs: 12_000 }),
          shell('t2', 'in_progress', { command: 'sleep 1', elapsedMs: 1_000 }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Running');
    expect(text).toContain('12s');
    // 不能写 `not.toContain('1s')`：'12s' 含 '1s' 子串，恒假红/假绿（本文件既有缺陷）。
    expect(text).not.toMatch(/\b1s\b/);
  });

  it('终态不显示耗时（避免把最后一帧秒值当成精确耗时）', async () => {
    // 同组再放一条进行中工具，强制走 ActivityWindow/CompactRow 渲染路径 ——
    // 只有终态卡时走 ToolSummary，`running` 守卫根本不会被执行（假绿）。
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'completed', { command: 'npm test', elapsedMs: 12_000 }),
          shell('t2', 'in_progress', { command: 'npm run dev', elapsedMs: 5_000 }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('5s');
    expect(text).not.toContain('12s');
  });

  it('兜底工具卡不再让活动组显示 Running 或继续走表', async () => {
    mockChat.sessions[0]!.status = 'running';
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'in_progress', { command: 'npm test', elapsedMs: 4_321, bgFallbackSettled: true }),
        ]}
      />,
    );
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('状态未知');
    expect(container.textContent).not.toContain('Running');
    expect(container.textContent).not.toContain('Exploring');
    expect(container.textContent).not.toContain('4.3s');
  });

  it('进行中工具组：摘要渲染在组头第二行', async () => {
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'in_progress', { command: 'npm test', elapsedMs: 5_000, groupSummary: '跑测试并修了两个用例' }),
        ]}
      />,
    );
    const summary = container.querySelector('[data-tool-group-summary]');
    expect(summary?.textContent).toBe('跑测试并修了两个用例');
  });

  it('已收口工具组：摘要同样可见（折叠态第二行）', async () => {
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'completed', { command: 'npm test', text: 'ok', groupSummary: '跑测试并修了两个用例' }),
        ]}
      />,
    );
    const summary = container.querySelector('[data-tool-group-summary]');
    expect(summary?.textContent).toBe('跑测试并修了两个用例');
  });

  it('无摘要时不留空槽', async () => {
    const container = await mount(
      <MessageList sessionId="s1" messages={[user('u1'), shell('t1', 'in_progress', { command: 'npm test', elapsedMs: 5_000 })]} />,
    );
    expect(container.querySelector('[data-tool-group-summary]')).toBeNull();
  });

  it('完成态多类别组：折叠 Used 2 tools + 1 failed + 单份引擎摘要；展开 breakdown 在前，收起仍单份', async () => {
    const container = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1'),
          shell('t1', 'completed', { command: 'npm test', groupSummary: '跑测试并修了两个用例' }),
          read('r1', 'failed'),
        ]}
      />,
    );

    // 折叠态：真实调用数 + 失败数 + 引擎摘要各一份；分类不提前泄露。
    expect(container.textContent).toContain('Used 2 tools');
    expect(container.textContent).toContain('1 failed');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    expect(container.querySelector('[data-tool-group-summary]')!.textContent).toBe('跑测试并修了两个用例');
    expect(container.querySelector('[data-activity-breakdown]')).toBeNull();

    // 展开：breakdown 文案正确，groupSummary 仍恰一份且排在 breakdown 之后。
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    const breakdown = container.querySelector('[data-activity-breakdown]');
    expect(breakdown?.textContent).toBe('1 command · 1 file read');
    const summary = container.querySelector('[data-tool-group-summary]')!;
    expect(summary.textContent).toBe('跑测试并修了两个用例');
    expect(breakdown!.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 再收起：引擎摘要仍只有一份（不会折叠态/展开态各留一份）。
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
  });
});
