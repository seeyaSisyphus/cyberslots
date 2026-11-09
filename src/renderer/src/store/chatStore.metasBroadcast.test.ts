// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 主进程台账广播的订阅去重判据（2026-10-17 用户报障：手机端自动命名后
// PC 标题仍停在「新会话」，回合结束后才追上）。根因：rename 只改 meta.title，
// 按设计不刷新 updatedAt（touch 只给真实回合活动）；旧判据只比 id+updatedAt，
// 把这次广播当成「内容未变」整表丢弃，直到下一次无关活动把 updatedAt 顶起来。
// 本用例锚定：任何展示态字段变化（即使 updatedAt 不变）都必须判为变化。

import { describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { sessionMetasEqual, useChatStore } from './chatStore';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: '新会话',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
  pinned: false,
  ...patch,
});

describe('sessionMetasEqual（metas 广播去重判据）', () => {
  it('内容相同（对象身份不同）判为未变 —— 不触发订阅者重渲染', () => {
    expect(sessionMetasEqual([meta('a'), meta('b')], [meta('a'), meta('b')])).toBe(true);
  });

  it('★ 仅标题变化、updatedAt 不变 ⇒ 必须判为变化（手机端自动命名同步到桌面）', () => {
    const prev = [meta('a', { title: '新会话' })];
    const next = [meta('a', { title: '清除 iPad 锁屏密码' })];
    expect(sessionMetasEqual(prev, next)).toBe(false);
  });

  it('归档/置顶/锁定/未读/状态/上下文窗口变化即使 updatedAt 不变也判为变化', () => {
    const base = meta('a');
    const patches: Partial<SessionMeta>[] = [
      { archived: true },
      { pinned: true },
      { locked: true },
      { unread: true },
      { status: 'running' },
      { contextWindow: 128_000 },
    ];
    for (const patch of patches) {
      expect(sessionMetasEqual([base], [meta('a', patch)]), JSON.stringify(patch)).toBe(false);
    }
  });

  it('增删会话 / id 顺序变化判为变化', () => {
    expect(sessionMetasEqual([meta('a')], [meta('a'), meta('b')])).toBe(false);
    expect(sessionMetasEqual([meta('a'), meta('b')], [meta('b'), meta('a')])).toBe(false);
  });

  it('updatedAt 单独变化、跨 IPC clone 的同内容列表都按预期判定', () => {
    // 活动时间戳仍是合法变化信号（touch 只给真实回合活动），不能被字段比较漏掉。
    expect(sessionMetasEqual([meta('a')], [meta('a', { updatedAt: 2 })])).toBe(false);
    // 跨 IPC 每帧都是新对象：同内容必须判未变，否则每次广播都整表重渲染。
    const withNested = meta('a', {
      workspaceRoots: ['/repo', '/lib'],
      worktree: {
        branch: 'task-1',
        entries: [{ sourceRepo: '/repo', repoRoot: '/repo', branch: 'task-1', path: '/wt', managed: true, baseCommit: 'abc' }],
      },
      interrupted: { at: 123 },
    });
    const cloned = structuredClone(withNested);
    expect(cloned).not.toBe(withNested);
    expect(sessionMetasEqual([withNested], [cloned])).toBe(true);
    // 嵌套内容变化仍必须判为变化（不能只比对象存在性）。
    expect(sessionMetasEqual([meta('a', { workspaceRoots: ['/repo'] })], [meta('a', { workspaceRoots: ['/repo', '/lib'] })])).toBe(false);
  });

  it('★ 订阅接线（init）：仅标题变化的广播必须落到 store，同内容保持数组引用', async () => {
    // 只测 sessionMetasEqual 锁不住真正的修复点（chatStore.ts:1855 的调用）：
    // 把调用点改回旧判据、辅助函数留着，纯函数用例仍会全绿。这里驱动真实 init，
    // 捕获主进程广播回调，验证端到端行为。
    const seed = [meta('a')];
    let cb!: (list: SessionMeta[] | undefined) => void;
    const base: Record<string, unknown> = {
      sessionList: async () => seed,
      settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      onSessionMetasChanged: (fn: typeof cb) => {
        cb = fn;
        return () => {};
      },
    };
    // 测试专用边界：jsdom 的 window 类型不含 preload 注入面，先命名再赋值。
    const host = window as unknown as { cyberslots?: unknown };
    host.cyberslots = new Proxy(base, {
      get(t, p) {
        if (typeof p !== 'string') return undefined;
        if (p in t) return t[p];
        // init 会订阅一串 on* 事件、并发起若干目录/探测调用：统一给空实现。
        return p.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });
    await useChatStore.getState().init();
    const before = useChatStore.getState().sessions;
    cb([meta('a')]);
    expect(useChatStore.getState().sessions).toBe(before);
    cb([meta('a', { title: '清除 iPad 锁屏密码' })]);
    expect(useChatStore.getState().sessions[0]!.title).toBe('清除 iPad 锁屏密码');

    cb([meta('a', { title: '手机新标题', titleUpdatedAt: 20, status: 'running' })]);
    cb([meta('a', { title: '迟到旧标题', titleUpdatedAt: 10, status: 'idle' })]);
    expect(useChatStore.getState().sessions[0]).toMatchObject({ title: '手机新标题', titleUpdatedAt: 20, status: 'idle' });
  });
});

/**
 * 其余「整表/整条回包覆盖」路径的标题合并（同一根因的未覆盖出口）：
 * `sessionWorkspaceUpdate` 的 `{...m, ...res.meta}`、通知激活的全量 sessionList、
 * runCronNow 1.2s 后的全量 sessionList。这些路径此前都是**原样覆盖**，主进程
 * 回包里迟到的旧标题会把桌面刚收到的新标题（手机端自动命名）直接打回旧值 ——
 * 与 2026-10-17 的广播去重事故同源，只是入口不同。
 */
describe('sessionList/sessionMeta 覆盖路径的标题版本合并', () => {
  const install = (overrides: Record<string, unknown>): void => {
    const host = window as unknown as { cyberslots?: unknown };
    host.cyberslots = new Proxy(overrides, {
      get(t, p) {
        if (typeof p !== 'string') return undefined;
        if (p in t) return t[p];
        return p.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });
  };

  it('sessionWorkspaceUpdate：回包 meta 的旧标题不覆盖本地更高 titleUpdatedAt', async () => {
    useChatStore.setState({
      sessions: [meta('a', { title: '手机新标题', titleUpdatedAt: 20 })],
      efforts: {},
      settings: {} as never,
    });
    install({
      sessionWorkspaceUpdate: async () => ({
        settings: {},
        meta: meta('a', { title: '旧标题', titleUpdatedAt: 10 }),
      }),
    });
    await useChatStore.getState().sessionWorkspaceUpdate('a', ['/repo']);
    expect(useChatStore.getState().sessions[0]).toMatchObject({ title: '手机新标题', titleUpdatedAt: 20 });
  });

  it('通知激活：回拉 sessionList 的旧标题不覆盖其他会话的本地新标题', async () => {
    useChatStore.setState({
      sessions: [meta('a', { title: '手机新标题', titleUpdatedAt: 20 })],
      efforts: {},
      activeSessionId: 'a',
      ui: {},
    });
    install({
      sessionList: async () => [meta('a', { title: '旧标题', titleUpdatedAt: 10 }), meta('target')],
      sessionMessagesGet: async () => [],
    });
    await useChatStore.getState().activateSessionFromNotification('target');
    expect(useChatStore.getState().sessions.find((m) => m.id === 'a')).toMatchObject({
      title: '手机新标题',
      titleUpdatedAt: 20,
    });
    // 通知目标仍要被定位到（合并只影响标题版本，不吞新会话）。
    expect(useChatStore.getState().activeSessionId).toBe('target');
  });

  it('runCronNow：1.2s 后的全量回拉按标题版本合并', async () => {
    useChatStore.setState({
      sessions: [meta('a', { title: '手机新标题', titleUpdatedAt: 20 })],
      efforts: {},
    });
    install({
      cronRunNow: async () => undefined,
      sessionList: async () => [meta('a', { title: '旧标题', titleUpdatedAt: 10 })],
    });
    vi.useFakeTimers();
    try {
      await useChatStore.getState().runCronNow('t1');
      await vi.advanceTimersByTimeAsync(1300);
    } finally {
      vi.useRealTimers();
    }
    expect(useChatStore.getState().sessions[0]).toMatchObject({ title: '手机新标题', titleUpdatedAt: 20 });
  });
});
