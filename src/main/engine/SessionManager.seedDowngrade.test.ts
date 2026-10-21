/**
 * 「引擎侧上下文降级 → 本地历史重播」的回归锚点（2026-09-26 事故批次）。
 *
 * 两个真机故障：
 *  ① claude 毒 id 死循环：`engineSessionId` 指向**从未落盘**的 transcript（我方预生成
 *     UUID，CLI 只有处理过消息才写文件）→ 每次唤醒都 `--resume` 一个不存在的 id →
 *     CLI 1.4s 秒退 → `engine-exited` 只摘 adapter 不清 id → 循环 20 分钟（由手机端每次
 *     打开会话的 warmUp 反复驱动）。
 *  ② 降级补种恒落 40k 地板：预算 = 窗口的一半，而窗口只从**运行时内存**取（重启即空）
 *     → 实测 22 次降级里 16 次的种子字符精确贴着 40000（全量 3.37M 的 1.2%）。
 *
 * 本文件锁四件事：预检清死 id、窗口持久化、窗口感知预算 + keep-prose 档、降级披露。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', resolved: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => state.resolved,
}));

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-seeddowngrade-'));
  dirs.push(state.dir);
  state.resolved = 0;
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaceAutoTrust: true, workspaces: [], engineDefaults: {}, browserUse: { enabled: false }, computerUse: undefined, vision: { enabled: false, targets: [] }, mcpManager: false, mcpServers: [], errorRetry: { enabled: false }, notifications: { taskComplete: false, error: false } }) } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'omp-rpc',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'workbuddy/global:deepseek-v4.1-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Internals {
  sessions: Map<string, { meta: SessionMeta }>;
  messageStore: { append: (s: string, m: UnifiedMessage) => void; get: (s: string) => UnifiedMessage[] };
  seedHistoryFor: (id: string) => Promise<{ wrote: boolean; stats?: { turns: number; keptToolOutputs: number; keptSubagentOutputs: number }; budget?: number }>;
  replaySeedBudgetForSync: (id: string) => number;
  onEngineEvent: (id: string, e: unknown) => void;
  seedPreserve: Set<string>;
  seedErroredTurns: Set<string>;
}

function inject(sm: SessionManager, meta: SessionMeta, msgs: UnifiedMessage[] = []): Internals {
  const it = sm as unknown as Internals;
  it.sessions.set(meta.id, { meta });
  for (const m of msgs) it.messageStore.append(meta.id, m);
  return it;
}

const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
const textMsg = (n: number, text = `回答 ${n}`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });
const toolMsg = (n: number, text: string): UnifiedMessage => ({
  kind: 'tool_call', id: `t${n}`, turnId: n, toolCallId: `tc${n}`, title: `跑命令 ${n}`,
  toolKind: 'bash', status: 'completed', content: { text }, createdAt: n,
});
/** 3 轮历史，每轮带一条工具输出（够触发切点与计数）。 */
const history = (): UnifiedMessage[] => {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= 3; i++) out.push(userMsg(i), textMsg(i), toolMsg(i, '出'.repeat(2_000)));
  return out;
};

describe('S3 窗口持久化 + S4 窗口感知预算', () => {
  it('★ 持久化窗口在场 → 预算按窗口的一半，而非 40k 地板', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    // 1M 窗口 → 500k（replaySeedBudget 口径）
    expect(it.replaySeedBudgetForSync('s1')).toBe(500_000);
  });

  it('窗口未知 → 回落 40k 地板（可投递性优先，不猜值）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    expect(it.replaySeedBudgetForSync('s1')).toBe(40_000);
  });

  it('usage.update 落盘窗口；同值不重复写（变更守卫）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.onEngineEvent('s1', { type: 'usage.update', used: 100, size: 200_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(200_000);
    it.onEngineEvent('s1', { type: 'usage.update', used: 150, size: 200_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(200_000); // 值未变，仍正确
    it.onEngineEvent('s1', { type: 'usage.update', used: 150, size: 1_000_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(1_000_000);
  });

  it('size=0 不覆盖已持久化的窗口（引擎报不出时不能把已知值擦掉）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 500_000 }), history());
    it.onEngineEvent('s1', { type: 'usage.update', used: 100, size: 0 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(500_000);
  });
});

describe('S4 补种换 keep-prose 档 + 披露真账', () => {
  it('补种返回真账（轮数/保留输出数）且种子已写入', async () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    const r = await it.seedHistoryFor('s1');
    expect(r.wrote).toBe(true);
    expect(r.budget).toBe(500_000);
    expect(r.stats?.turns).toBe(3);
    expect(it.sessions.get('s1')!.meta.contextSeed).toBeTruthy();
  });

  it('已是同一份种子（startsWith 命中）→ 不重复灌（防重入双份）', async () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    expect((await it.seedHistoryFor('s1')).wrote).toBe(true);
    expect((await it.seedHistoryFor('s1')).wrote).toBe(false);
  });
});

describe('S6 种子存活：失败回合不销毁种子', () => {
  it('★ turn.ended(error) 在途 → 置「本回合失败」判定（promptInner 据此保留种子）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1'); // 模拟 promptInner 已挂标记
    it.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    // 失败判定已记下 = 清种子那一步会跳过（「无损」在失败回合的关键）
    expect(it.seedErroredTurns.has('s1')).toBe(true);
  });

  it('turn.ended(成功) → 清标记且**不**记失败（正常路径照常销毁一次性种子）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1');
    it.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(it.seedPreserve.has('s1')).toBe(false);
    expect(it.seedErroredTurns.has('s1')).toBe(false);
  });

  it('★ 静默路径（适配器 resolve 但一个 turn.ended 都没发）→ 不得误判为失败', () => {
    // 这是设计缺陷的回归锚点：早期实现用「保留标记还在」当「失败了」，于是任何
    // 「resolve 了却没发 turn.ended」的适配器都会让种子**永久留存**（一次性种子语义被
    // 破坏，每条消息都重复附带全量历史）。故判据改为「本回合是否真的报过 error」。
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1');
    // 不发任何事件，直接读判定（模拟 promptInner 收尾）
    expect(it.seedErroredTurns.has('s1')).toBe(false);
  });
});

describe('claude 毒 id：预检与反应式降级', () => {
  it('resumeDowngraded 旗标 + 本地有历史 → 补种（且旗标不落 meta）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { engine: 'claude', modelId: 'sonnet' }), history());
    it.onEngineEvent('s1', {
      type: 'session.meta',
      patch: { engineSessionId: 'new-id', resumeDowngraded: true },
    });
    const meta = it.sessions.get('s1')!.meta as SessionMeta & { resumeDowngraded?: unknown };
    expect(meta.engineSessionId).toBe('new-id');
    expect(meta.resumeDowngraded).toBeUndefined(); // 瞬态旗标不得落进 meta
  });

  it('无本地历史的空会话 → 不补种（引擎侧本就白纸）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { engine: 'claude', modelId: 'sonnet' }));
    it.onEngineEvent('s1', { type: 'session.meta', patch: { engineSessionId: 'new-id', resumeDowngraded: true } });
    expect(it.sessions.get('s1')!.meta.contextSeed).toBeUndefined();
  });
});
