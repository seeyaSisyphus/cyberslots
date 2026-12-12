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
import { readMobileHomeGroupSteps, resetMobileUiPreferencesForTest } from '../store/uiPreferenceStore';
import { MOBILE_HOME_GROUP_STEPS_KEY, MOBILE_HOME_GROUP_STEPS_V1_KEY } from '@shared/uiPreferences';
import { useI18nStore } from '../i18n';

const STEPS_KEY = MOBILE_HOME_GROUP_STEPS_V1_KEY;
const now = 1_700_000_000_000;

/** 当前 host map 中某个 host 的阶梯快照（v1 envelope）。 */
function stepsOf(host = 'unpaired'): Record<string, number> {
  const envelope = JSON.parse(localStorage.getItem(STEPS_KEY) ?? '{"h":{}}') as {
    h?: Record<string, Record<string, number>>;
  };
  return envelope.h?.[host] ?? {};
}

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
    resetMobileUiPreferencesForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ hostId: '' });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    localStorage.clear();
    resetMobileUiPreferencesForTest();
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
    expect(Object.values(stepsOf())).toEqual([1]);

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
    expect(Object.values(stepsOf())).toContain(0);

    await act(async () => {
      root2.unmount();
    });
  });

  it('第 8 条及之后隐藏段含真实未读时，「展开剩余」胶囊同步亮起未读金点，展开可见后消退；非空闲残留 unread 不误报', async () => {
    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      raceViewModels: {},
      dispatching: {},
      digests: {},
      locallyRead: {},
      sessions: Array.from({ length: 10 }, (_, i) => ({
        id: `s-${i}`,
        title: `会话-${i}`,
        engine: 'codex',
        status: i === 8 ? 'starting' : 'idle',
        unread: i === 8,
        cwd: '/proj',
        chatMode: 'work',
        createdAt: now,
        updatedAt: now - i * 1000,
      })) as never,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });

    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });
    await settle();

    // starting 态残留 unread 不算真实未读：展开按钮不得亮金点
    const moreWhenStarting = findButton('展开剩余 3 条');
    expect(moreWhenStarting).not.toBeNull();
    expect(moreWhenStarting!.querySelector('span.bg-accent')).toBeNull();

    // 第 9 条（索引 8）切回 idle 且未读：折叠尾段提示立即亮出未读金点
    await act(async () => {
      useRemoteStore.setState((s) => ({
        sessions: s.sessions.map((x) => (x.id === 's-8' ? { ...x, status: 'idle' } : x)),
      }));
    });
    const moreWhenUnread = findButton('展开剩余 3 条');
    expect(moreWhenUnread!.querySelector('span.bg-accent')).not.toBeNull();

    // 展开全量后：隐藏段清零，卡片自身展示未读金点
    await act(async () => {
      moreWhenUnread!.click();
    });
    expect(visibleCount()).toBe(10);
    expect(findButton('收起至前 7 条')?.querySelector('span.bg-accent')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('host 切换：先载入新 host 的阶梯快照，旧 host 内存绝不写进新 host', async () => {
    seedSessions(40);
    useRemoteStore.setState({ hostId: 'host-a' });
    // host-b 已有「阶段 2=32 条」；旧无 host key 一并预置，验证新 key 存在时不回退。
    localStorage.setItem(
      STEPS_KEY,
      JSON.stringify({ v: 1, h: { 'host-b': { '/proj': 2 } } }),
    );
    localStorage.setItem(MOBILE_HOME_GROUP_STEPS_KEY, JSON.stringify({ '/proj': 1 }));

    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });
    await settle();
    expect(visibleCount()).toBe(7);
    expect(stepsOf('host-a')).toEqual({});

    // host-a 展开一档
    await act(async () => {
      findButton('展开 10 条（剩余 33 条）')!.click();
    });
    expect(visibleCount()).toBe(17);
    expect(stepsOf('host-a')).toEqual({ '/proj': 1 });

    // 切到 host-b：立即呈现其 32 条快照，且 host-a 的 1 阶段不得被写进 host-b
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-b' });
    });
    await settle();
    expect(visibleCount()).toBe(32);
    expect(stepsOf('host-b')).toEqual({ '/proj': 2 });
    expect(stepsOf('host-a')).toEqual({ '/proj': 1 });

    // 切回 host-a：恢复 17 条
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-a' });
    });
    await settle();
    expect(visibleCount()).toBe(17);

    await act(async () => {
      root.unmount();
    });
  });

  it('热切 host 时读失败：新 host 首次恢复写不写空 override，恢复后可读回原快照', async () => {
    seedSessions(40);
    useRemoteStore.setState({ hostId: 'host-a' });
    localStorage.setItem(STEPS_KEY, JSON.stringify({ v: 1, h: { 'host-b': { '/proj': 2 } } }));
    let root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });
    await settle();
    await act(async () => {
      findButton('展开 10 条（剩余 33 条）')!.click();
    });
    expect(stepsOf('host-a')).toEqual({ '/proj': 1 });

    let blocked = true;
    const originalGetItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key: string) => {
      if (blocked) throw new Error('read blocked');
      return originalGetItem.call(localStorage, key);
    });
    await act(async () => {
      useRemoteStore.setState({ hostId: 'host-b' });
    });
    await settle();
    blocked = false;

    expect(readMobileHomeGroupSteps('host-b')).toEqual({ '/proj': 2 });
    expect(stepsOf('host-a')).toEqual({ '/proj': 1 });
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });
    await settle();
    expect(visibleCount()).toBe(32);
    await act(async () => root.unmount());
  });
});
