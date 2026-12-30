/**
 * SessionManager 恢复会话用量种子（seedUsageOnStart / usageSnapshotFor）测试 ——
 * 不启动 Electron，直接实例化 SessionManager（tmp userData）。验证：
 * 恢复启动时无在册快照即从消息库最后一条 turn_end 合成 usage.update 种子帧
 * （origin 'resume-seed'，标为非实时读数）；有快照不盖；远端投影回落同源。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';
import type { MessageStartupFacts } from './messageStore';
import { estimateSeedTokens } from './historySeed';
import {
  createTestLiveSession,
  createTestSessionManager,
  installMethodSpy,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-seed-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return createTestSessionManager(state.dir).sm;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, metaPatch?: Partial<SessionMeta>): void {
  const meta = makeTestSessionMeta(id, engine, {
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    createdAt: 1,
    updatedAt: 1,
    ...metaPatch,
  });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(meta, { adapterLastUsedAt: Date.now() }));
}

function turnEnd(contextUsed: number, turnId: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${turnId}`,
    turnId,
    stopReason: 'end_turn',
    usage: { inputTokens: contextUsed, outputTokens: 10, contextUsed },
    createdAt: turnId,
  };
}

function pendingFacts(): {
  reading: Promise<MessageStartupFacts>;
  release: (message: UnifiedMessage | undefined) => void;
} {
  let release!: (message: UnifiedMessage | undefined) => void;
  const reading = new Promise<MessageStartupFacts>((resolve) => {
    release = (message) => resolve({ hasHistory: !!message, maxTurnId: message?.turnId ?? 0, message });
  });
  return { reading, release };
}

describe('SessionManager 恢复会话用量种子', () => {
  it('冷消息库经异步尾查从最后一条 turn_end 合成 resume-seed 帧并转发', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('s1', [turnEnd(12000, 1), turnEnd(45000, 2)]);
    await seam.messageStore.evict('s1');
    const findLast = vi.spyOn(seam.messageStore, 'readStartupFactsAsync');
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    await seam.seedUsageOnStart(seam.sessions.get('s1')!);
    expect(findLast).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(forward).toHaveBeenCalledWith('s1', { type: 'usage.update', used: 45000, size: 200000, origin: 'resume-seed' });
    expect(seam.lastUsageSnapshot.get('s1')).toEqual({ used: 45000, size: 200000 });
  });

  it('已有在册快照（本进程跑过回合）时不播种、不覆盖', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('s1', [turnEnd(45000, 1)]);
    seam.lastUsageSnapshot.set('s1', { used: 60000, size: 200000 });
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    await seam.seedUsageOnStart(seam.sessions.get('s1')!);
    expect(forward).not.toHaveBeenCalled();
    expect(seam.lastUsageSnapshot.get('s1')).toEqual({ used: 60000, size: 200000 });
  });

  it('慢盘读取期间到达真实用量时，迟到的旧种子不得覆盖', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    const { reading, release } = pendingFacts();
    vi.spyOn(seam.messageStore, 'readStartupFactsAsync').mockReturnValue(reading);
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    const pending = seam.seedUsageOnStart(seam.sessions.get('s1')!);
    seam.lastUsageSnapshot.set('s1', { used: 60000, size: 200000 });
    release(turnEnd(12000, 1));
    await pending;
    expect(forward).not.toHaveBeenCalled();
    expect(seam.lastUsageSnapshot.get('s1')).toEqual({ used: 60000, size: 200000 });
  });

  it('慢读期间到达 size=0 的真实帧时，保留新 used 并只补已知窗口', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    const { reading, release } = pendingFacts();
    vi.spyOn(seam.messageStore, 'readStartupFactsAsync').mockReturnValue(reading);
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    const pending = seam.seedUsageOnStart(seam.sessions.get('s1')!);
    seam.lastUsageSnapshot.set('s1', { used: 60000, size: 0 });
    release(turnEnd(12000, 1));
    await pending;
    expect(forward).toHaveBeenCalledWith('s1', { type: 'usage.update', used: 60000, size: 200000, origin: 'resume-seed' });
    expect(seam.lastUsageSnapshot.get('s1')).toEqual({ used: 60000, size: 200000 });
  });

  it('branchSeedTokens 与 size=0 真实帧并存时同样保留真实 used', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'b1', 'kimi', { contextWindow: 200000, branchSeedTokens: 80000 });
    seam.lastUsageSnapshot.set('b1', { used: 60000, size: 0 });
    const findLast = vi.spyOn(seam.messageStore, 'readStartupFactsAsync');
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    await seam.seedUsageOnStart(seam.sessions.get('b1')!);
    expect(findLast).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith('b1', { type: 'usage.update', used: 60000, size: 200000, origin: 'resume-seed' });
  });

  it('慢读期间会话替换或运行世代变化时，迟到种子一律丢弃', async () => {
    for (const mode of ['replace', 'runtimeGen'] as const) {
      const sm = makeSM();
      const seam = sessionManagerSeam(sm);
      injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
      const { reading, release } = pendingFacts();
      vi.spyOn(seam.messageStore, 'readStartupFactsAsync').mockReturnValue(reading);
      const forward = installMethodSpy(sm, 'forward', () => vi.fn());
      const live = seam.sessions.get('s1')!;
      const pending = seam.seedUsageOnStart(live);
      if (mode === 'replace') seam.sessions.delete('s1');
      else live.runtimeGen = (live.runtimeGen ?? 0) + 1;
      release(turnEnd(12000, 1));
      await pending;
      expect(forward, mode).not.toHaveBeenCalled();
      expect(seam.lastUsageSnapshot.has('s1'), mode).toBe(false);
    }
  });

  it('慢读期间窗口更新后使用最新值，合成种子不得回写旧窗口', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    const { reading, release } = pendingFacts();
    vi.spyOn(seam.messageStore, 'readStartupFactsAsync').mockReturnValue(reading);
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    const live = seam.sessions.get('s1')!;
    const pending = seam.seedUsageOnStart(live);
    live.meta.contextWindow = 500000;
    release(turnEnd(12000, 1));
    await pending;
    expect(forward).toHaveBeenCalledWith('s1', { type: 'usage.update', used: 12000, size: 500000, origin: 'resume-seed' });
    seam.onEngineEvent('s1', { type: 'usage.update', used: 12000, size: 200000, origin: 'resume-seed' });
    expect(live.meta.contextWindow).toBe(500000);
  });

  it('无历史（全新会话）不播种', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    await seam.seedUsageOnStart(seam.sessions.get('s1')!);
    expect(forward).not.toHaveBeenCalled();
    expect(seam.lastUsageSnapshot.has('s1')).toBe(false);
  });

  it('usageSnapshotFor：在册快照优先，缺失回落消息库种子，无数据 undefined', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 's1', 'codex', { contextWindow: 200000 });
    injectSession(sm, 's2', 'codex', { contextWindow: 128000 });
    injectSession(sm, 's3', 'codex', { contextWindow: 100000 });
    await sm.saveMessages('s1', [turnEnd(45000, 1)]);
    await sm.saveMessages('s2', [turnEnd(30000, 1)]);
    seam.lastUsageSnapshot.set('s1', { used: 88000, size: 200000 });
    expect(sm.usageSnapshotFor('s1')).toEqual({ used: 88000, size: 200000 }); // 在册优先
    expect(sm.usageSnapshotFor('s2')).toEqual({ used: 30000, size: 128000 }); // 种子回落
    expect(sm.usageSnapshotFor('s3')).toBeUndefined(); // 无历史
    expect(sm.usageSnapshotFor('missing')).toBeUndefined(); // 无会话
  });

  it('usageSnapshotFor：种子按 stamp 记忆化 —— 内容未变时不得重复触发加载', async () => {
    // 性能回归锚点（2026-09-30 事故）：`usageSnapshotFor` 被 `buildRuntimeView` 在
    // **每个可见会话**上调用，而 buildRuntimeView 又在 sessionDigests 的 digestCache
    // 判断**之前**执行（缓存保护不到它）。若种子每次都触发 getMessages 的懒加载
    // （readFileSync + JSON.parse 整份历史），手机端每次 digests 都要把全部可见会话
    // 重读一遍 —— 实测 137 会话 / 458MB → 单次 2.7 秒、主线程同步冻结（最长 15.8s）。
    // 本用例用 spy 计数：没有记忆化时第二次调用仍会加载 → 必红。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'memo', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('memo', [turnEnd(45000, 1)]);
    // 必须清掉在册快照：`usageSnapshotFor` 是「快照优先、缺失才回落种子」，
    // 不清就永远走不到种子分支 —— 本用例会退化成恒真的假绿（实测踩过）。
    seam.lastUsageSnapshot.delete('memo');

    // 数 `SessionManager.getMessages`（usageSnapshotFor 取数组的唯一入口）。
    // 注意别数 messageStore 的 `load`/`get`：前者只在**未驻留**时触发（saveMessages
    // 后会话已驻留 → 恒 0，假绿），后者已驻留时只返回内存副本、根本不是加载点。
    const spy = vi.spyOn(sm, 'getMessages');
    try {
      expect(sm.usageSnapshotFor('memo')).toEqual({ used: 45000, size: 200000 });
      const first = spy.mock.calls.length;
      expect(first).toBeGreaterThan(0); // 首次必须真取（否则本用例会假绿）
      // 内容未变 → 不得再取（否则每次 digests 都会重付全量加载的代价）
      expect(sm.usageSnapshotFor('memo')).toEqual({ used: 45000, size: 200000 });
      expect(sm.usageSnapshotFor('memo')).toEqual({ used: 45000, size: 200000 });
      expect(spy.mock.calls.length).toBe(first);
    } finally {
      spy.mockRestore();
    }
  });

  it('usageSnapshotFor：会话内容变化后记忆化失效，种子随新历史更新', async () => {
    // 反向锚点：只加缓存不加失效，会让上下文环永远停在旧值（比慢更糟）。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'fresh', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('fresh', [turnEnd(45000, 1)]);
    seam.lastUsageSnapshot.delete('fresh'); // 显式走种子分支（同「记忆化」用例的坑）
    expect(sm.usageSnapshotFor('fresh')).toEqual({ used: 45000, size: 200000 });
    // 追加一条更新的 turn_end（stamp 随内容变化）
    await sm.saveMessages('fresh', [turnEnd(45000, 1), turnEnd(90000, 2)]);
    expect(sm.usageSnapshotFor('fresh')).toEqual({ used: 90000, size: 200000 });
  });

  it('usageSnapshotFor：窗口变化但消息未变 → size 必须跟着变（不得被记忆化冻结）', async () => {
    // 正确性锚点：`size` 取自 `meta.contextWindow`，而窗口会被**不改消息**的路径
    // 独立改写（`replaySeedBudgetFor` 直接写 meta.contextWindow、
    // `syncContextWindowForModel`、`usage.update`）—— 消息戳因此变不了。
    // 若把 size 连同 used 一起缓存，这些会话会把旧窗口（常见是 0）冻结住，
    // 消费端把 size<=0 折成 undefined → 上下文环亮不起来。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'win', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('win', [turnEnd(45000, 1)]);
    seam.lastUsageSnapshot.delete('win');
    expect(sm.usageSnapshotFor('win')).toEqual({ used: 45000, size: 200000 });
    // 只改窗口（不动消息、不动 stamp）
    const rec = seam.sessions.get('win')!;
    rec.meta.contextWindow = 500000;
    expect(sm.usageSnapshotFor('win')).toEqual({ used: 45000, size: 500000 });
    // 窗口清成 0（消费端会折成 undefined）也必须如实反映
    rec.meta.contextWindow = 0;
    expect(sm.usageSnapshotFor('win')).toEqual({ used: 45000, size: 0 });
  });

  it('branchSeedTokens：切引擎分支首回合前用交接量当 used（不取父历史读数）', async () => {
    // 2026-10-02 报障配套：分支消息库 = 父历史，尾扫会取父的 contextUsed（旧引擎旧窗口
    // 读数）。branchSeedTokens 存在时必须短路 —— 删掉它（改回纯尾扫）此用例即红。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'b1', 'kimi', { contextWindow: 200000, branchSeedTokens: 80000 });
    // 父历史里是「旧引擎的大读数」（900k），绝不能当分支占用
    await sm.saveMessages('b1', [turnEnd(900000, 1)]);
    const findLast = vi.spyOn(seam.messageStore, 'readStartupFactsAsync');
    const forward = installMethodSpy(sm, 'forward', () => vi.fn());
    await seam.seedUsageOnStart(seam.sessions.get('b1')!);
    expect(findLast).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith('b1', { type: 'usage.update', used: 80000, size: 200000, origin: 'resume-seed' });
    // ★ M1 回归锚（2026-10-03 评审）：合成种子帧（origin:'resume-seed'，used 正是
    // branchSeedTokens）流经 usage.update 处理器时**不得**退役它自己 —— 否则
    // 「首开分支看一眼 → 重启」后保护失效、假超窗复活。删掉退役判据里的
    // `&& event.origin !== 'resume-seed'` 此断言即红。
    expect(seam.sessions.get('b1')!.meta.branchSeedTokens).toBe(80000);
  });

  it('branchSeedTokens：首个回合引擎实报真实占用后清除（此后尾扫取真实读数）', async () => {
    // 生命周期锚点：不清会让交接量估算**永远**盖住分支自己的真实读数。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'b1', 'kimi', { contextWindow: 200000, branchSeedTokens: 80000 });
    await sm.saveMessages('b1', [turnEnd(900000, 1)]);
    // 先填一次 usageSeedCache（旧种子 80k）：退役时必须一并清缓存，否则下面
    // 仍会命中旧种子（branchSeedTokens 已 undefined，但缓存键只含消息戳）。
    expect(sm.usageSnapshotFor('b1')!.used).toBe(80000);
    // 引擎首个回合实报真实占用（size 有值）→ 退役 branchSeedTokens
    seam.onEngineEvent('b1', { type: 'usage.update', used: 51000, size: 200000 });
    expect(seam.sessions.get('b1')!.meta.branchSeedTokens).toBeUndefined();
    // 退役后种子走尾扫（不再短路）
    seam.lastUsageSnapshot.delete('b1');
    expect(sm.usageSnapshotFor('b1')).toEqual({ used: 900000, size: 200000 });
    // 停掉 onEngineEvent 落盘的 200ms 防抖尾巴（否则会在后续用例里写到别人的 tmp 目录）。
    if (seam.persistMetasTimer) {
      clearTimeout(seam.persistMetasTimer);
      seam.persistMetasTimer = null;
    }
  });

  it('fork()：分支继承父会话窗口（否则同引擎 fork 也无上下文环）', async () => {
    // 报障第二半：fork 的显式字段白名单同样漏了 contextWindow → 同引擎分支也无环。
    // fork 不换引擎不换模型，父值即最佳已知（无需目录解析）。删掉 meta 里那行即红。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'src', 'codex', { contextWindow: 200000 });
    // 源会话挂假 adapter：fork 的 ensureRuntime 不真去 spawn（adapter 在即直接返回）。
    seam.sessions.get('src')!.adapter = makeFakeEngineAdapter();
    await sm.saveMessages('src', [turnEnd(45000, 1)]);

    const branch = await sm.fork('src');
    expect(branch.id).not.toBe('src');
    expect(branch.contextWindow).toBe(200000);
    // 同引擎 fork：**文件级**复制不设 branchSeedTokens（父读数即分支准确占用）；
    // 本用例是假 adapter + 无 codex 转录文件 → 走种子档，按种子正文估算 token 数供首回合前占用环。两者都不得漏。
    expect(branch.contextSeed).toBeDefined();
    expect(branch.branchSeedTokens).toBe(estimateSeedTokens(branch.contextSeed!));
    expect(branch.branchSeedTokens!).toBeLessThanOrEqual(200000 * 0.75);
  });

  it('★ 压缩完成但无新实时 usage.update（opencode 等）：清除陈旧占用/branchSeed/缓存并下发 compaction-reset', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'cmp-opencode', 'opencode', { contextWindow: 1_000_000, branchSeedTokens: 2_806_979 });
    await sm.saveMessages('cmp-opencode', [turnEnd(950_000, 1)]);
    const forward = installMethodSpy(sm, 'forward', (orig) =>
      vi.fn((...args: Parameters<typeof orig>) => orig.apply(sm, args)),
    );

    seam.onEngineEvent('cmp-opencode', { type: 'usage.update', used: 2_806_979, size: 1_000_000, origin: 'resume-seed' });
    expect(sm.usageSnapshotFor('cmp-opencode')).toEqual({ used: 2_806_979, size: 1_000_000 });

    seam.onEngineEvent('cmp-opencode', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'compact-1',
      toolKind: 'compact',
      status: 'in_progress',
      title: '正在压缩上下文',
    });
    seam.onEngineEvent('cmp-opencode', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'compact-1',
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文',
    });

    expect(seam.lastUsageSnapshot.get('cmp-opencode')).toBeUndefined();
    expect(seam.sessions.get('cmp-opencode')!.meta.branchSeedTokens).toBeUndefined();
    expect(sm.usageSnapshotFor('cmp-opencode')).toBeUndefined();
    expect(forward).toHaveBeenCalledWith('cmp-opencode', { type: 'usage.update', used: 0, size: 0, origin: 'compaction-reset' });

    // 冷重启读盘时已完成压缩卡必须截断压缩前 950k turn_end（不再复活）
    await seam.messageStore.flush('cmp-opencode');
    await seam.messageStore.evict('cmp-opencode');
    forward.mockClear();
    await seam.seedUsageOnStart(seam.sessions.get('cmp-opencode')!);
    expect(forward).not.toHaveBeenCalled();

    if (seam.persistMetasTimer) {
      clearTimeout(seam.persistMetasTimer);
      seam.persistMetasTimer = null;
    }
  });

  it('★ 压缩进行中已收到新实时 usage.update（如 OMP/DSH 无 before token）：保留新水位，不得误清', () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'cmp-omp', 'omp', { contextWindow: 200_000 });
    const forward = installMethodSpy(sm, 'forward', (orig) =>
      vi.fn((...args: Parameters<typeof orig>) => orig.apply(sm, args)),
    );

    seam.onEngineEvent('cmp-omp', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'compact-omp',
      toolKind: 'compact',
      status: 'in_progress',
      title: '正在压缩上下文',
    });
    seam.onEngineEvent('cmp-omp', { type: 'usage.update', used: 18_000, size: 200_000 });
    seam.onEngineEvent('cmp-omp', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'compact-omp',
      toolKind: 'compact',
      status: 'completed',
      title: '已压缩上下文',
    });

    expect(seam.lastUsageSnapshot.get('cmp-omp')).toEqual({ used: 18_000, size: 200_000 });
    expect(sm.usageSnapshotFor('cmp-omp')).toEqual({ used: 18_000, size: 200_000 });
    expect(forward).not.toHaveBeenCalledWith('cmp-omp', expect.objectContaining({ origin: 'compaction-reset' }));
    if (seam.persistMetasTimer) {
      clearTimeout(seam.persistMetasTimer);
      seam.persistMetasTimer = null;
    }
  });

  it('★ 压缩失败/中止时保留原水位与 branchSeedTokens', () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'cmp-fail', 'opencode', { contextWindow: 1_000_000, branchSeedTokens: 900_000 });
    const forward = installMethodSpy(sm, 'forward', (orig) =>
      vi.fn((...args: Parameters<typeof orig>) => orig.apply(sm, args)),
    );

    seam.onEngineEvent('cmp-fail', { type: 'usage.update', used: 900_000, size: 1_000_000, origin: 'resume-seed' });
    seam.onEngineEvent('cmp-fail', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'compact-fail',
      toolKind: 'compact',
      status: 'failed',
      title: '上下文压缩失败',
    });

    expect(seam.lastUsageSnapshot.get('cmp-fail')).toEqual({ used: 900_000, size: 1_000_000 });
    expect(seam.sessions.get('cmp-fail')!.meta.branchSeedTokens).toBe(900_000);
    expect(forward).not.toHaveBeenCalledWith('cmp-fail', expect.objectContaining({ origin: 'compaction-reset' }));
    if (seam.persistMetasTimer) {
      clearTimeout(seam.persistMetasTimer);
      seam.persistMetasTimer = null;
    }
  });

  it('usageSnapshotFor 双戳缓存：冷态读入驻留后（diskStamp -> r0）及再次驱逐回冷态均零重复冷载', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    injectSession(sm, 'dual', 'codex', { contextWindow: 200000 });
    await sm.saveMessages('dual', [turnEnd(45000, 1)]);
    seam.lastUsageSnapshot.delete('dual');
    await seam.messageStore.evict('dual');
    expect(seam.messageStore.isResident('dual')).toBe(false);

    const spy = vi.spyOn(sm, 'getMessages');
    try {
      expect(sm.usageSnapshotFor('dual')).toEqual({ used: 45000, size: 200000 });
      expect(spy).toHaveBeenCalledTimes(1);
      // 刚冷加载完已处于驻留态（stamp 变为 r0），再次调用必须命中 stampB
      expect(sm.usageSnapshotFor('dual')).toEqual({ used: 45000, size: 200000 });
      expect(spy).toHaveBeenCalledTimes(1);
      // 再次驱逐回磁盘态（stamp 回到 diskStamp），必须仍命中 stamp
      await seam.messageStore.evict('dual');
      expect(seam.messageStore.isResident('dual')).toBe(false);
      expect(sm.usageSnapshotFor('dual')).toEqual({ used: 45000, size: 200000 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
