/**
 * 会话窗口下发接线（`EngineAdapter.setContextWindow`）回归锚点。
 *
 * 背景（2026-09-20 实测）：部分引擎的窗口只从协议帧里拿，而那条链路上反向代理会剥掉
 * 这些字段 → 适配器恒不知窗口 → ① 它自己的 `usage.update` 只能发 `size=0`（被下游当
 * 无数据丢弃，占用指示不动）；② 压缩卡片算不出百分比。
 * 主进程侧知道窗口（模型目录 / 习得表），故由 `syncContextWindowForModel` 下发。
 *
 * 本文件独立于 checkpoint 套件：那里的用例同样会走这条路径，共用 mock 会互相干扰。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', resolved: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 只被 SessionManager 单点 import，整模块替换最省事。
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => state.resolved,
}));

import type { EngineAdapter } from './EngineAdapter';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';
import type { MessageStartupFacts } from './messageStore';

function writeMessages(id: string, messages: unknown[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.disposeAll().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ctxwin-'));
  dirs.push(state.dir);
  state.resolved = 0;
});

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionMeta;
}

function makeSM(): SessionManager {
  const sm = new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

/** 桩适配器：只记录窗口下发（其余成员本路径零调用）。 */
function stubAdapter(sink: number[]): EngineAdapter {
  return {
    setContextWindow: (size: number) => sink.push(size),
    setModel: async () => undefined,
    dispose: async () => undefined,
  } as unknown as EngineAdapter;
}

function injectSession(sm: SessionManager, id: string, adapter: EngineAdapter): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, 'claude'),
    adapter,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const seedUsage = (sm: SessionManager, id: string, used: number, size: number): void => {
  (sm as unknown as { lastUsageSnapshot: Map<string, { used: number; size: number }> }).lastUsageSnapshot.set(id, { used, size });
};

const syncWindow = (sm: SessionManager, id: string, modelId: string): void => {
  (sm as unknown as { syncContextWindowForModel: (s: string, m: string) => void }).syncContextWindowForModel(id, modelId);
};

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('上下文窗口下发到适配器', () => {
  it('★ 解析到窗口 → 下发给适配器（适配器据此发 size 与压缩卡百分比）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    seedUsage(sm, 's1', 794_600, 0);
    state.resolved = 1_000_000;
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([1_000_000]);
  });

  it('解析不到窗口 → 不下发（不拿 0 值污染适配器读数）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    seedUsage(sm, 's1', 794_600, 0);
    state.resolved = 0;
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([]);
  });

  it('★ 重复调用仍会再下发一次（适配器可能在首次之后重建，快照守卫不能挡住它）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    state.resolved = 1_000_000;
    // 第二条：快照里窗口已等于解析值 —— 快照分支会 `cur.size === size` 早退，
    // 但适配器下发必须排在那之前（否则重建后的适配器永远拿不到窗口）。
    seedUsage(sm, 's1', 794_600, 1_000_000);
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([1_000_000]);
  });

  it('适配器未实现该可选成员时不炸（多数引擎自报窗口，无需兜底）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', { dispose: async () => undefined } as unknown as EngineAdapter);
    seedUsage(sm, 's1', 1, 0);
    state.resolved = 500_000;
    expect(() => syncWindow(sm, 's1', 'sonnet')).not.toThrow();
    await tick();
  });

  it('★ 无实时快照但有 branchSeedTokens：setModel 用种子量发 model-switch 桥接帧（手机行条随新窗口消失）', async () => {
    const sm = makeSM();
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.branchSeedTokens = 287_000;
    live.meta.contextWindow = 200_000;
    state.resolved = 1_000_000;

    await sm.setModel('s1', 'sonnet-1m');
    await tick();
    await tick();

    expect(live.meta.contextWindow).toBe(1_000_000);
    expect(forward).toHaveBeenCalledWith('s1', {
      type: 'usage.update',
      used: 287_000,
      size: 1_000_000,
      origin: 'model-switch',
    });
    expect((sm as unknown as { lastUsageSnapshot: Map<string, unknown> }).lastUsageSnapshot.get('s1')).toEqual({
      used: 287_000,
      size: 1_000_000,
    });
  });

  it('★ 目录未声明窗口：回退同 engine+model 的已学窗口并桥接（契约 285）', async () => {
    const sm = makeSM();
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.branchSeedTokens = 287_000;
    live.meta.contextWindow = 200_000;
    // 已学窗口：另一条同 engine+model 的会话（updatedAt 更新 → 取它）
    injectSession(sm, 'peer', stubAdapter([]));
    const peer = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('peer')!;
    peer.meta.modelId = 'sonnet-1m';
    peer.meta.contextWindow = 1_000_000;
    peer.meta.updatedAt = 9;
    // 生产里 fork/回合刚刷新，本会话 updatedAt 通常**最新**；不排除自己就会把
    // 「旧模型窗口」当成新模型的已学窗口（自匹配）。这里刻意让本会话更新。
    live.meta.updatedAt = 10;
    state.resolved = 0;

    await sm.setModel('s1', 'sonnet-1m');
    await tick();
    await tick();

    expect(live.meta.contextWindow).toBe(1_000_000);
    expect(forward).toHaveBeenCalledWith('s1', {
      type: 'usage.update',
      used: 287_000,
      size: 1_000_000,
      origin: 'model-switch',
    });
  });

  it('★ 目录 miss 且无其它已学会话：不把本会话旧窗口当新模型窗口（自匹配防线）', async () => {
    const sm = makeSM();
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.branchSeedTokens = 287_000;
    live.meta.contextWindow = 200_000;
    live.meta.updatedAt = 10;
    live.meta.modelId = 'sonnet-1m';
    state.resolved = 0;

    syncWindow(sm, 's1', 'sonnet-1m');
    await tick();
    await tick();

    // 旧窗口 200k 不是新模型的已学值：不发桥接帧、也不改窗口（诚实未知）。
    expect(forward).not.toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'usage.update' }));
    expect(live.meta.contextWindow).toBe(200_000);
  });

  it('★ 无快照无种子：不发 usage.update，但解析到的窗口仍落盘（下次冷启动用）', async () => {
    const sm = makeSM();
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.contextWindow = 200_000;
    live.meta.modelId = 'sonnet-1m';
    state.resolved = 1_000_000;

    syncWindow(sm, 's1', 'sonnet-1m');
    await tick();
    await tick();

    expect(forward).not.toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'usage.update' }));
    expect(live.meta.contextWindow).toBe(1_000_000);
  });

  it('★ 桥接不读消息库（防退回 usageSnapshotFor 的整库懒加载）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.branchSeedTokens = 287_000;
    live.meta.contextWindow = 200_000;
    live.meta.modelId = 'sonnet-1m';
    state.resolved = 1_000_000;
    const getMessages = vi.spyOn(sm as unknown as { getMessages: (id: string) => unknown }, 'getMessages');

    syncWindow(sm, 's1', 'sonnet-1m');
    await tick();
    await tick();

    expect(getMessages).not.toHaveBeenCalled();
  });

  it('★ A→B→A 竞态：解析期间又切了模型 → 丢弃过期结果、不发帧', async () => {
    const sm = makeSM();
    const forward = vi
      .spyOn(sm as unknown as { forward: (id: string, ev: unknown) => void }, 'forward')
      .mockImplementation(() => undefined);
    injectSession(sm, 's1', stubAdapter([]));
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.branchSeedTokens = 287_000;
    live.meta.contextWindow = 200_000;
    live.meta.modelId = 'sonnet-1m';
    state.resolved = 1_000_000;

    syncWindow(sm, 's1', 'sonnet-1m');
    // 解析 promise 还没结算，用户又切到别的模型
    live.meta.modelId = 'other';
    await tick();
    await tick();

    expect(forward).not.toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'usage.update' }));
    expect(live.meta.contextWindow).toBe(200_000);
  });
});

/**
 * 冷启动窗口下发（2026-09-27 实测事故）回归锚点。
 *
 * 现象：会话空闲被 idle-sweep 收口 → 重新唤醒 → **立刻** /compact，压缩卡片退化成
 * 「1020k → 10.0k tokens · 释放 1010k」，百分比整块消失（占用环随后自愈，只有这张
 * 卡永久缺）。
 *
 * 根因不是「没有窗口」，而是**时序**：适配器每次唤醒都重建，窗口字段（claude
 * `lastContextSize`）是实例内存、重建即 0；而卡片文案在 `compact_boundary` 处理器里
 * 当场用该字段算，比引擎自报 / `usage.update` 的 size=0 补齐回灌**早一个事件**。
 * 主进程一直知道窗口（内存快照 → 持久化 meta），只是没人在唤醒时推给新实例。
 *
 * 修法：`startRuntimeInner` 在 `adapter.start()`（下达通道开启）之前下发。
 */
describe('冷启动/唤醒后窗口下发（时序锚点）', () => {
  /** 直接驱动 startRuntime：走真实 startRuntimeInner（含 buildAdapter 接线）。 */
  async function runStart(sm: SessionManager, live: unknown): Promise<void> {
    await (sm as unknown as { startRuntime: (s: unknown) => Promise<void> }).startRuntime(live);
  }

  /** 假 buildAdapter：返回带 setContextWindow 探针的适配器。 */
  function stubBuildAdapter(sm: SessionManager, sink: number[]): void {
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: async () => ({ engineSessionId: 'eng-1' }),
      dispose: async () => undefined,
      setContextWindow: (size: number) => sink.push(size),
    }));
  }

  /** 会话 + 历史（chatMode:'chat' + cwd:'' → 自管 scratch 目录，跳过信任门）。 */
  function liveFor(sm: SessionManager, id: string, meta: Partial<SessionMeta>): unknown {
    const live = {
      meta: { ...metaOf(id, 'claude'), ...meta },
      adapter: undefined,
      adapterLastUsedAt: 0,
      bgAlive: 0,
      bgPending: 0,
      starting: false,
    };
    (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, live);
    return live;
  }

  it('★ 唤醒时内存快照有窗口 → start() 之前即下发（压缩卡片算得出百分比）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    const live = liveFor(sm, 'c1', {});
    seedUsage(sm, 'c1', 1_020_000, 1_000_000);
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('★ 内存快照为空（进程重启后首次唤醒）→ 回落持久化 meta.contextWindow 仍能下发', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    // 进程重启：lastUsageSnapshot 是内存 Map，重启即空；meta 是落盘真值。
    const live = liveFor(sm, 'c2', { contextWindow: 1_000_000 } as Partial<SessionMeta>);
    expect((sm as unknown as { lastUsageSnapshot: Map<string, unknown> }).lastUsageSnapshot.get('c2')).toBeUndefined();
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('两源都无窗口 → 不下发（不拿 0 值污染适配器，维持纯 token 降级）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    const live = liveFor(sm, 'c3', {});
    await runStart(sm, live);
    expect(seen).toEqual([]);
  });

  it('启动事实慢读期间事件循环仍推进，释放后 engine idle', async () => {
    const sm = makeSM();
    stubBuildAdapter(sm, []);
    const live = liveFor(sm, 'slow', { contextWindow: 200_000 } as Partial<SessionMeta>);
    let release!: (facts: MessageStartupFacts) => void;
    const reading = new Promise<MessageStartupFacts>((resolve) => { release = resolve; });
    const internals = sm as unknown as {
      messageStore: {
        readStartupFactsAsync(id: string, accept: (message: UnifiedMessage) => boolean): Promise<MessageStartupFacts>;
      };
      forward(id: string, event: unknown): void;
    };
    vi.spyOn(internals.messageStore, 'readStartupFactsAsync').mockReturnValue(reading);
    const forward = vi.spyOn(internals, 'forward').mockImplementation(() => undefined);
    const getMessages = vi.spyOn(sm, 'getMessages');
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 0);
    const starting = runStart(sm, live);
    const message: UnifiedMessage = {
      kind: 'turn_end', id: 'te-2', turnId: 2, stopReason: 'end_turn', createdAt: 2,
      usage: { inputTokens: 45000, outputTokens: 10, contextUsed: 45000 },
    };
    try {
      await vi.waitFor(() => expect(ticked).toBe(true));
      expect(forward).not.toHaveBeenCalledWith('slow', { type: 'session.status', status: 'idle' });
      release({ hasHistory: true, maxTurnId: 2, message });
      await expect(starting).resolves.toBeUndefined();
      expect(forward).toHaveBeenCalledWith('slow', { type: 'session.status', status: 'idle' });
      expect(forward).toHaveBeenCalledWith('slow', { type: 'usage.update', used: 45000, size: 200000, origin: 'resume-seed' });
      expect(getMessages).not.toHaveBeenCalled();
    } finally {
      release({ hasHistory: false, maxTurnId: 0 });
      clearTimeout(timer);
      await starting.catch(() => undefined);
    }
  });

  it('内存快照优先于持久化 meta（引擎实报值比落盘的旧值可信）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    // meta 是旧的 200k（历史残留），快照是本次引擎实报的 1M → 必须用快照。
    const live = liveFor(sm, 'c4', { contextWindow: 200_000 } as Partial<SessionMeta>);
    seedUsage(sm, 'c4', 5_000, 1_000_000);
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('适配器未实现该可选成员时不炸（多数引擎自报窗口，无需兜底）', async () => {
    const sm = makeSM();
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: async () => ({ engineSessionId: 'eng-1' }),
      dispose: async () => undefined,
    }));
    const live = liveFor(sm, 'c5', { contextWindow: 1_000_000 } as Partial<SessionMeta>);
    await expect(runStart(sm, live)).resolves.toBeUndefined();
  });
});

/**
 * 切模型超窗提示「状态化」回归锚点（2026-09-30 用户报障收口）。
 *
 * 报障：切到短上下文模型后对话区出现「⚠ 当前上下文占用 571k 已超过新模型窗口
 * 200k」；改回大模型后**这段话还在**（它是被 appendSystemNote 永久写进消息流的
 * 系统消息，不是随状态显隐的提示），造成「我不是换了大模型吗」的误导。
 *
 * 契约：超窗是派生状态（used > size），由双端输入框上方行条按
 * `@shared/contextWindowNotice` 的 `isContextOverflow` 实时显隐 ——
 * ① 切模型路径**绝不写消息**（本组用例锚住）；
 * ② 历史遗留的那些行由加载期收敛剥离（isLegacyContextOverflowNote）。
 */
describe('切模型超窗不落消息（状态化契约）', () => {
  /** 事件探针：收集所有 forward 出去的信封（含 session.noteAppended）。 */
  function collectEvents(sm: SessionManager): string[] {
    const seen: string[] = [];
    sm.setEngineEventTap((batch) => {
      for (const env of batch) seen.push(env.event.type);
    });
    return seen;
  }

  /** 等过合批窗口（BATCH_WINDOW_MS=16）后事件才会经 tap 出站。 */
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

  it('★ 切到更小窗口且已超窗 → 只发 usage.update，绝不追加系统公告', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    const events = collectEvents(sm);
    // 占用 571k（超过 200k 的新窗口）。
    seedUsage(sm, 's1', 571_000, 1_000_000);
    state.resolved = 200_000;
    syncWindow(sm, 's1', 'sonnet');
    await flush();
    // 桥接帧照发（ContextRing 立即按新窗口显示占比）……
    expect(seen).toEqual([200_000]);
    // ……且必须**经 forward 出站**（删掉这行 forward，ContextRing 即时性会静默回归；
    // 只断言适配器 sink / noteAppended 缺席都拦不住 —— 契约 203 的出口覆盖）。
    expect(events).toContain('usage.update');
    // ……但绝不写消息：noteAppended 缺席（旧实现正是靠它把警告永久写进历史）。
    expect(events).not.toContain('session.noteAppended');
    // 消息库也没有任何系统消息落进去。
    expect(sm.getMessages('s1')).toEqual([]);
  });

  it('★ 切回大窗口（不再超窗）同样不写消息 —— 状态翻转由行条呈现，历史零残留', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    const events = collectEvents(sm);
    seedUsage(sm, 's1', 571_000, 200_000);
    state.resolved = 1_000_000;
    syncWindow(sm, 's1', 'sonnet');
    await flush();
    expect(seen).toEqual([1_000_000]);
    expect(events).toContain('usage.update'); // 桥接帧仍出站（同上）
    expect(events).not.toContain('session.noteAppended');
    expect(sm.getMessages('s1')).toEqual([]);
  });
});

describe('历史遗留超窗公告的加载期剥离', () => {
  it('★ 已落盘的超窗系统消息在读取时被剥离（换回大模型后历史不再残留误导）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', stubAdapter([]));
    // 模拟旧实现写下的消息流：用户提问 + 超窗公告 + 回答。
    const legacy = [
      { kind: 'user', id: 'u1', turnId: 1, text: '继续', createdAt: 1 },
      {
        kind: 'system',
        id: 'n1',
        turnId: -1,
        text: '⚠ 当前上下文占用 571k 已超过新模型窗口 200k，继续使用可能报错，建议先压缩。',
        createdAt: 2,
      },
      { kind: 'text', id: 'a1', turnId: 1, text: '好的', createdAt: 3 },
    ];
    writeMessages('s1', legacy as never);
    // 读取触发加载期收敛：公告行被剥掉，其余原样保留。
    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('英文历史公告同样剥离，且不误伤正常系统消息', () => {
    const sm = makeSM();
    injectSession(sm, 's1', stubAdapter([]));
    const mixed = [
      { kind: 'system', id: 'n1', turnId: -1, text: '⚠ Current context (300k) exceeds the new model window (200k) — compact before continuing.', createdAt: 1 },
      { kind: 'system', id: 'n2', turnId: -1, text: '后台任务已完成：跑测试', createdAt: 2 },
    ];
    writeMessages('s1', mixed as never);
    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['n2']);
  });
});
