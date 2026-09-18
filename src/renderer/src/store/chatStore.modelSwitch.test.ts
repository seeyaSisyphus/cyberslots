// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineEventEnvelope, SessionMeta } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

let setModelCalls: string[];
let appendNoteCalls: string[];

const meta = (sid: string, modelId: string): SessionMeta => ({
  id: sid,
  engine: 'codex',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId,
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

/** 每个用例用独立 sessionId：manualModelPicks 等模块级台账不跨用例泄漏。 */
function seed(sid: string, current: string, usage: { used: number; size: number }): void {
  useChatStore.setState({
    sessions: [...useChatStore.getState().sessions.filter((m) => m.id !== sid), meta(sid, current)],
    settings: {
      autoCompactRatio: 90,
      contextFallbackRules: [{ match: 'short', to: 'long' }],
      language: 'zh',
    } as AppSettings,
    codexCatalog: [
      { slug: 'short', contextWindow: 128_000 },
      { slug: 'long', contextWindow: 1_000_000 },
    ],
    ui: {
      ...useChatStore.getState().ui,
      [sid]: {
        messages: [],
        models: { current, available: ['short', 'long'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        usage,
      },
    },
  });
}

function feed(sid: string, event: EngineEventEnvelope['event']): void {
  applyEnvelope(
    (fn) => useChatStore.setState(fn),
    () => useChatStore.getState(),
    { sessionId: sid, event, ts: Date.now() },
  );
}

const OVER = { used: 120_000, size: 128_000 }; // 93.75% ≥ 90% 阈值

beforeEach(() => {
  setModelCalls = [];
  appendNoteCalls = [];
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: async () => undefined,
    sessionSetModel: async (_sid: string, modelId: string) => {
      setModelCalls.push(modelId);
    },
    sessionAppendNote: async (_sid: string, text: string) => {
      appendNoteCalls.push(text);
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('usage.update origin=model-switch（主进程切模型窗口桥接帧）', () => {
  it('只刷占比，不触发满窗降切', () => {
    const sid = 'ms-origin';
    seed(sid, 'short', { used: 120_000, size: 1_000_000 }); // 切前旧窗口
    feed(sid, { type: 'usage.update', used: 120_000, size: 128_000, origin: 'model-switch' });
    expect(setModelCalls).toHaveLength(0);
    expect(useChatStore.getState().ui[sid]?.usage).toMatchObject({ used: 120_000, size: 128_000 });
  });

  it('无 origin 的真实用量帧照常触发降切并走主进程公告', () => {
    const sid = 'ms-fallback';
    seed(sid, 'short', OVER);
    feed(sid, { type: 'usage.update', ...OVER });
    expect(setModelCalls).toEqual(['long']);
    expect(useChatStore.getState().ui[sid]?.models.current).toBe('long');
    // 公告经 sessionAppendNote 落盘（双端可见），不再渲染层本地插条
    expect(appendNoteCalls).toHaveLength(1);
    expect(appendNoteCalls[0]).toContain('已自动切换模型');
    expect(useChatStore.getState().ui[sid]?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });
});

describe('手动切模型宽限（满窗降切不得立刻顶回用户选择）', () => {
  it('桌面选择器切换后宽限期内不降切，过期恢复', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const sid = 'ms-grace-desktop';
    seed(sid, 'long', { used: 60_000, size: 1_000_000 });

    await useChatStore.getState().setModel('short', sid); // 用户显式切到小窗口
    expect(setModelCalls).toEqual(['short']);

    // 宽限期内：占用越阈也不降切
    feed(sid, { type: 'usage.update', used: 120_000, size: 128_000 });
    expect(setModelCalls).toEqual(['short']);

    // 宽限过期：自动化恢复兜底
    vi.setSystemTime(1_000_000 + 16 * 60_000);
    feed(sid, { type: 'usage.update', used: 120_000, size: 128_000 });
    expect(setModelCalls).toEqual(['short', 'long']);
  });

  it('手机端切换（models.update 差分登记）同样享受宽限', () => {
    const sid = 'ms-grace-mobile';
    seed(sid, 'long', { used: 60_000, size: 1_000_000 });

    // 手机 RPC 切换的引擎回声：ui 仍是旧模型，差分登记宽限
    feed(sid, { type: 'models.update', current: 'short', available: ['short', 'long'] });
    expect(useChatStore.getState().ui[sid]?.models.current).toBe('short');

    feed(sid, { type: 'usage.update', used: 120_000, size: 128_000 });
    expect(setModelCalls).toHaveLength(0);
  });

  it('引擎回声与当前值一致时不误登记（降切自身回声不阻断后续自动化）', () => {
    const sid = 'ms-echo';
    seed(sid, 'short', OVER);
    feed(sid, { type: 'usage.update', ...OVER }); // 降切 short → long
    expect(setModelCalls).toEqual(['long']);

    // 降切的 models.update 回声：ui.current 已乐观为 long → 不登记宽限
    feed(sid, { type: 'models.update', current: 'long', available: ['short', 'long'] });

    // 规则表换成匹配 long → 立即可降切回 short（无宽限阻挡）
    useChatStore.setState({
      settings: {
        autoCompactRatio: 90,
        contextFallbackRules: [{ match: 'long', to: 'short' }],
        language: 'zh',
      } as AppSettings,
    });
    feed(sid, { type: 'usage.update', used: 950_000, size: 1_000_000 });
    expect(setModelCalls).toEqual(['long', 'short']);
  });
});
