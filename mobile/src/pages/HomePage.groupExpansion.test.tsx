/**
 * @vitest-environment jsdom
 *
 * 首页大组展开阶段回归：
 * 1. 阶梯口径落地为 7 → +10（17）→ +15（32）→ 全部；
 * 2. ★ 阶段在 PWA 生命周期内持久化：进会话再返回（HomePage 卸载重挂）不得回退成 7 条；
 * 3. 全展后提供「收起至前 7 条」，折叠能力与展开同源落盘。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage from './HomePage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const STEPS_KEY = 'cs.mobile.home.groupSteps';
const now = 1_700_000_000_000;

function seedSessions(count: number): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    approvals: [],
    notifications: [],
    crons: [],
    races: [],
    sessions: Array.from({ length: count }, (_, i) => ({
      id: `s-${i}`,
      title: `会话-${i}`,
      engine: 'codex',
      status: 'idle',
      cwd: '/proj',
      chatMode: 'work',
      createdAt: now,
      updatedAt: now - i * 1000,
    })) as never,
    refreshSessions: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
  });
}

describe('HomePage 大组展开阶段与生命周期记忆', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    global.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  /** 已渲染的会话卡数量：标题 `会话-N` 在卡片内唯一出现。 */
  const visibleCount = (): number =>
    Array.from(container.querySelectorAll('span')).filter((el) => /^会话-\d+$/.test(el.textContent ?? '')).length;

  const findButton = (fragment: string): HTMLButtonElement | null =>
    (Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(fragment)) ??
      null) as HTMLButtonElement | null;

  const settle = async (): Promise<void> => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  };

  it('7 → +10 → +15 → 全部，且卸载重挂后阶段保持；全展后可收起回 7 条', async () => {
    seedSessions(40);

    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });
    await settle();

    // 1. 默认只展开 7 条：本次增量 10 条、剩余 33 条
    expect(visibleCount()).toBe(7);
    expect(findButton('展开 10 条（剩余 33 条）')).not.toBeNull();

    // 2. 点第 1 次：+10 → 17 条；文案改报下一档增量 15 条（剩余 23 条）
    await act(async () => {
      findButton('展开 10 条（剩余 33 条）')!.click();
    });
    expect(visibleCount()).toBe(17);
    expect(findButton('展开 15 条（剩余 23 条）')).not.toBeNull();
    expect(Object.values(JSON.parse(localStorage.getItem(STEPS_KEY) ?? '{}'))).toEqual([1]);

    // 3. 点第 2 次：+15 → 32 条；最后一跳才改「展开剩余」口径
    await act(async () => {
      findButton('展开 15 条（剩余 23 条）')!.click();
    });
    expect(visibleCount()).toBe(32);
    expect(findButton('展开剩余 8 条')).not.toBeNull();

    // 4. ★ 卸载重挂（进会话再回首页）：阶段 2 原样恢复，绝不回退成 7 条
    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container);
    await act(async () => {
      root2.render(<HomePage />);
    });
    await settle();
    expect(visibleCount()).toBe(32);
    expect(findButton('展开剩余 8 条')).not.toBeNull();

    // 5. 点第 3 次：全部 40 条，尾部翻为「收起至前 7 条」
    await act(async () => {
      findButton('展开剩余 8 条')!.click();
    });
    expect(visibleCount()).toBe(40);
    const collapse = findButton('收起至前 7 条');
    expect(collapse).not.toBeNull();

    // 6. 收起能力存在且与展开同源落盘：回到默认 7 条
    await act(async () => {
      collapse!.click();
    });
    expect(visibleCount()).toBe(7);
    expect(Object.values(JSON.parse(localStorage.getItem(STEPS_KEY) ?? '{}'))).toContain(0);

    await act(async () => {
      root2.unmount();
    });
  });
});
