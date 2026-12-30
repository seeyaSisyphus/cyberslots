// @vitest-environment jsdom
/**
 * 切引擎交接历史错误渲染锚点（桌面端）：
 *   ① ⇄ 分割线之前的 error 在 MessageList 实况流中折叠成中性态「切换前历史错误」，
 *      不带红色 bg-err/text-err 与活跃纠偏按钮；
 *   ② 点击可展开查看完整正文、meta 徽标与脱敏原文；
 *   ③ ⇄ 分割线之后的新引擎 error 维持正常红色告警卡。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { setI18nLang } from '../i18nLang';
import MessageList from './MessageList';

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's-hist', status: 'idle' as 'idle' | 'running' }],
  sending: {},
  dispatching: {},
  settings: { language: 'zh' },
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

beforeEach(() => {
  setI18nLang('zh');
  mockChat.settings = { language: 'zh' };
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    turnUsageCosts: async () => [],
  };
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('桌面端切换前历史错误展示', () => {
  const preErr: UnifiedMessage = {
    kind: 'error',
    id: 'err-before',
    turnId: 1,
    message: 'dsh CLI not found. Install dsh or configure the CLI path / source dir in Settings.',
    createdAt: 1000,
    detail: {
      source: 'engine',
      cause: 'environment',
      code: 'cli.not-found',
      raw: { text: 'Error: spawn dsh ENOENT', chars: 23, truncated: false },
    },
    retry: { attempt: 1, maxAttempts: 3, exhausted: true, recovered: false, cancelled: false },
  };

  const switchMsg: UnifiedMessage = {
    kind: 'system',
    id: 'sys-switch',
    turnId: 1,
    text: '⇄ 已切换引擎 DeepSeek → Oh My Pi · 原生交接',
    createdAt: 2000,
  };

  const postErr: UnifiedMessage = {
    kind: 'error',
    id: 'err-after',
    turnId: 2,
    message: 'omp downstream failure',
    createdAt: 3000,
    detail: {
      source: 'provider',
      status: 502,
    },
  };

  it('分割线前 error 默认折叠为中性态卡片，点击可展开 meta/原文，分割线后维持活跃红卡', async () => {
    const el = await mount(
      <MessageList
        sessionId="s-hist"
        messages={[
          { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 500 },
          preErr,
          switchMsg,
          postErr,
        ]}
      />,
    );

    const hist = el.querySelector('[data-historical-error]') as HTMLElement;
    expect(hist, '应渲染切换前历史错误折叠条').toBeTruthy();
    expect(hist.className).not.toContain('bg-err/');
    expect(hist.className).not.toContain('text-err');
    // 方案 A：外层无框、标签无内框（消除 Box-in-Box）
    expect(hist.className).not.toContain('border');
    expect(hist.className).not.toContain('rounded-xl');
    expect(hist.textContent).toContain('切换前错误');
    expect(hist.textContent).toContain('dsh CLI not found');
    // 历史错误折叠条不显示活跃「继续本轮」按钮
    expect(hist.textContent).not.toContain('继续本轮');

    const toggle = hist.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.className).toContain('w-fit');
    const labelSpan = [...toggle.querySelectorAll('span')].find((s) => s.textContent === '切换前错误');
    expect(labelSpan).toBeTruthy();
    expect(labelSpan!.className).not.toContain('border');

    // 点击展开详情（左竖线时间线导轨 + 中性底色原文区）
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // 展开后标题栏不再复读单行预览
    expect(toggle.textContent).toBe('切换前错误');
    const rail = hist.querySelector('.border-l-2');
    expect(rail).toBeTruthy();
    const meta = hist.querySelector('[data-testid="error-meta"]');
    expect(meta?.textContent).toContain('cli.not-found');
    const rawBtn = [...hist.querySelectorAll('button')].find((b) => b.textContent?.includes('查看原文'));
    expect(rawBtn).toBeTruthy();
    await act(async () => {
      rawBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const rawPre = hist.querySelector('pre');
    expect(rawPre?.className).toContain('bg-bg-panel');

    // 分割线之后的当前引擎 error 保持红色活跃态
    const activeRed = [...el.querySelectorAll('.bg-err\\/5')].filter((node) =>
      node.textContent?.includes('omp downstream failure'),
    );
    expect(activeRed.length).toBe(1);
    expect(activeRed[0]!.hasAttribute('data-historical-error')).toBe(false);
    expect(activeRed[0]!.textContent).toContain('HTTP 502');
  });

  it('无切换分割线时 error 保持正常红色告警卡，不归类为历史错误', async () => {
    const el = await mount(
      <MessageList
        sessionId="s-hist"
        messages={[
          { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 500 },
          preErr,
        ]}
      />,
    );
    expect(el.querySelector('[data-historical-error]')).toBeNull();
    const redCard = el.querySelector('.bg-err\\/5');
    expect(redCard?.textContent).toContain('dsh CLI not found');
  });

  it('英文界面下显示简短无框标签 Pre-switch error', async () => {
    setI18nLang('en');
    mockChat.settings = { language: 'en' };
    const el = await mount(
      <MessageList
        sessionId="s-hist"
        messages={[
          { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 500 },
          preErr,
          switchMsg,
        ]}
      />,
    );
    const hist = el.querySelector('[data-historical-error]') as HTMLElement;
    expect(hist).toBeTruthy();
    expect(hist.textContent).toContain('Pre-switch error');
    expect(hist.textContent).not.toContain('Pre-switch historical error');
  });
});
