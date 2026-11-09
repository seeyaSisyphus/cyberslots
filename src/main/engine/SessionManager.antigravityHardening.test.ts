/**
 * SessionManager · Antigravity 会话层加固回归锚点。
 *
 * 覆盖六件事：
 *  1. 引擎回写标题不得覆盖用户改名（未改名会话仍接受引擎标题并打版本）；
 *  2. 存在未终态工具卡时 idle-sweep 不得挂起适配器（进程一 dispose 就丢在途产出）；
 *  3. 重播/降级种子预算与全量交接共用按引擎收敛的 handoverSeedBudget（antigravity
 *     单条投递上限 57.6k，窗口未知也不得落回 40k）；
 *  4. 同引擎 fork / forkToEngine 继承 antigravityAccountSlot（父槽 2 → 分支槽 2）；
 *  5. worktree 合流/迁移换 cwd 前钉住旧 engineSessionCwd，使 resume 被跳过、改走
 *     「新会话 + contextSeed 重播」；
 *  6. 引擎报告 cwd 变化时锚点跟随新目录（不再误判失配）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 窗口解析不探真目录：本套件只关心预算上限与分支 meta，窗口未知 / 已知都无妨。
vi.mock('./modelContextWindow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modelContextWindow')>();
  return { ...actual, resolveModelContextWindow: async () => 0 };
});

import type { EngineAdapter } from './EngineAdapter';
import { handoverSeedBudget, replaySeedBudget } from './historySeed';
import { cwdBoundResumeBlocked } from './sessionCwdBinding';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

interface Live {
  meta: SessionMeta;
  adapter?: Partial<EngineAdapter>;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

interface Internals {
  sessions: Map<string, Live>;
  messageStore: { append: (sessionId: string, message: UnifiedMessage) => void; get: (sessionId: string) => UnifiedMessage[] };
  changes: { rebindRoot: (...args: unknown[]) => Promise<void> };
  onEngineEvent: (sessionId: string, event: unknown) => void;
  sweepIdleAdapters: () => void;
  pinEngineSessionCwd: (s: Live) => void;
  replaySeedBudgetForSync: (sessionId: string) => number;
  seedHistoryFor: (sessionId: string) => Promise<{ wrote: boolean; budget?: number }>;
  persistMetasTimer: ReturnType<typeof setTimeout> | null;
  persistUsageCacheTimer: ReturnType<typeof setTimeout> | null;
  warmupUsageRowCacheTimer: ReturnType<typeof setTimeout> | null;
  idleAdapterSweep?: ReturnType<typeof setInterval>;
  usageCheckpointSweep?: ReturnType<typeof setInterval>;
  metaWriteChain: Promise<void>;
  persistUsageCacheChain: Promise<void>;
}

const privOf = (sm: SessionManager): Internals => sm as unknown as Internals;

async function quiesce(sm: SessionManager): Promise<void> {
  const priv = privOf(sm);
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) clearTimeout(priv[key]!);
    priv[key] = null;
  }
  if (priv.idleAdapterSweep) clearInterval(priv.idleAdapterSweep);
  if (priv.usageCheckpointSweep) clearInterval(priv.usageCheckpointSweep);
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-agy-hardening-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(managers.splice(0).map(quiesce));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    mcpManager: false,
    mcpServers: [],
    errorRetry: { enabled: false },
    notifications: { taskComplete: false, error: false },
    antigravityAutoSwitch: false,
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'antigravity',
    title: id,
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'gemini-3.8-flash-low',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

function inject(
  sm: SessionManager,
  meta: SessionMeta,
  opts: { adapter?: Partial<EngineAdapter>; adapterLastUsedAt?: number } = {},
): Live {
  const live: Live = {
    meta,
    adapter: opts.adapter,
    adapterLastUsedAt: opts.adapterLastUsedAt ?? Date.now(),
    bgAlive: 0,
    bgPending: 0,
  };
  privOf(sm).sessions.set(meta.id, live);
  return live;
}

const userMsg = (turnId = 1): UnifiedMessage => ({
  kind: 'user', id: `u${turnId}`, turnId, text: `提问 ${turnId}`, createdAt: turnId,
});
const textMsg = (turnId = 1): UnifiedMessage => ({
  kind: 'text', id: `a${turnId}`, turnId, text: `回答 ${turnId}`, streaming: false, createdAt: turnId,
});
const toolCard = (status: 'in_progress' | 'pending' | 'completed'): UnifiedMessage => ({
  kind: 'tool_call', id: 'tool-1', turnId: 1, toolCallId: 'call-1', title: '后台任务',
  toolKind: 'task', status, content: { background: true }, createdAt: 2,
});

describe('SessionManager · 标题回写保护', () => {
  it('★ 用户改名后引擎回写旧标题不得覆盖；从未改名的会话仍接受引擎标题并产生版本', () => {
    const sm = makeSM();
    const meta = metaOf('s1', { title: '原标题' });
    inject(sm, meta);
    const priv = privOf(sm);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    // 从未改名（titleUpdatedAt 缺省）→ 接受引擎标题并打版本。
    priv.onEngineEvent('s1', { type: 'session.meta', patch: { title: '引擎标题' } });
    expect(meta.title).toBe('引擎标题');
    expect(meta.titleUpdatedAt).toBe(1_000);

    // 用户改名 → 版本递增；此后引擎回写不得覆盖。
    sm.rename('s1', '用户标题');
    expect(meta.titleUpdatedAt).toBe(1_001);
    priv.onEngineEvent('s1', { type: 'session.meta', patch: { title: '引擎旧标题' } });
    expect(meta.title).toBe('用户标题');
    expect(meta.titleUpdatedAt).toBe(1_001);

    now.mockRestore();
  });
});

describe('SessionManager · 未终态工具卡阻止空闲挂起', () => {
  it('★ 有 running 工具卡的会话保持适配器；无未终态卡 / 已判结果未知的会话照常被挂起', () => {
    const sm = makeSM();
    const disposeBusy = vi.fn(async () => undefined);
    const busy = inject(sm, metaOf('busy'), { adapter: { dispose: disposeBusy }, adapterLastUsedAt: 0 });
    privOf(sm).messageStore.append('busy', toolCard('in_progress'));
    const disposeIdle = vi.fn(async () => undefined);
    const idle = inject(sm, metaOf('idle'), { adapter: { dispose: disposeIdle }, adapterLastUsedAt: 0 });
    // 加载收敛已把「正常收尾但没等到终态」的卡标成结果未知（bgFallbackSettled）：
    // 它不再拥有在途产出，不应永久阻止空闲回收。
    const disposeUnknown = vi.fn(async () => undefined);
    const unknown = inject(sm, metaOf('unknown'), { adapter: { dispose: disposeUnknown }, adapterLastUsedAt: 0 });
    const recoveredUnknown: UnifiedMessage = {
      kind: 'tool_call', id: 'tool-unknown', turnId: 1, toolCallId: 'call-unknown',
      title: '后台任务', toolKind: 'task', status: 'in_progress',
      content: { background: true, bgFallbackSettled: true }, createdAt: 2,
    };
    privOf(sm).messageStore.append('unknown', recoveredUnknown);

    privOf(sm).sweepIdleAdapters();

    expect(disposeBusy).not.toHaveBeenCalled();
    expect(busy.adapter).toBeTruthy();
    expect(disposeIdle).toHaveBeenCalledTimes(1);
    expect(idle.adapter).toBeUndefined();
    expect(disposeUnknown).toHaveBeenCalledTimes(1);
    expect(unknown.adapter).toBeUndefined();
  });
});

describe('SessionManager · 降级/账号交接种子预算', () => {
  it('★ antigravity 重播预算与全量交接同一上限（按引擎封顶），且低于窗口半窗口径', async () => {
    const sm = makeSM();
    const priv = privOf(sm);
    inject(sm, metaOf('known', { contextWindow: 1_000_000 }));
    inject(sm, metaOf('unknown'));
    for (const m of [userMsg(), textMsg()]) priv.messageStore.append('known', m);

    const knownBudget = handoverSeedBudget(1_000_000, 'antigravity');
    expect(priv.replaySeedBudgetForSync('known')).toBe(knownBudget);
    // 封顶生效：1M 窗口下低于 replay 的半窗口径（500k），与全量交接逐字同值。
    expect(knownBudget).toBeLessThan(replaySeedBudget(1_000_000));
    // 窗口未知时两条路径同源（不再有「replay 一套 / handover 一套」的分叉）。
    expect(priv.replaySeedBudgetForSync('unknown')).toBe(handoverSeedBudget(undefined, 'antigravity'));

    const seeded = await priv.seedHistoryFor('known');
    expect(seeded.wrote).toBe(true);
    expect(seeded.budget).toBe(knownBudget);
  });

  it('非封顶引擎保持原 replay 口径（omp 1M 窗口仍为半窗 500k）', () => {
    const sm = makeSM();
    inject(sm, metaOf('omp', { engine: 'omp', modelId: 'workbuddy/global:deepseek-v4.1-flash', contextWindow: 1_000_000 }));
    expect(privOf(sm).replaySeedBudgetForSync('omp')).toBe(replaySeedBudget(1_000_000));
    expect(privOf(sm).replaySeedBudgetForSync('omp')).toBe(500_000);
  });
});

describe('SessionManager · 账号槽位继承', () => {
  it('★ 同引擎 fork：父槽 2 → 分支槽 2', async () => {
    const sm = makeSM();
    // 源 running = 忙源，fork 不冷唤醒、走「复制快照 + 种子」路径（本用例只验 meta）。
    inject(sm, metaOf('p1', { status: 'running', antigravityAccountSlot: 2, contextWindow: 200_000 }));
    privOf(sm).messageStore.append('p1', userMsg());

    const branch = await sm.fork('p1');

    expect(branch.antigravityAccountSlot).toBe(2);
  });

  it('★ forkToEngine：父槽 2 → 分支槽 2', async () => {
    const sm = makeSM();
    inject(sm, metaOf('s1', { antigravityAccountSlot: 2, contextWindow: 1_000_000 }));
    privOf(sm).messageStore.append('s1', userMsg());
    privOf(sm).messageStore.append('s1', textMsg());

    const branch = await sm.forkToEngine('s1', 'antigravity', { modelId: 'gemini-3.8-flash-low' });

    expect(branch.antigravityAccountSlot).toBe(2);
  });
});

describe('SessionManager · antigravity cwd 绑定', () => {
  it('★ 换 cwd 前钉住旧锚点 → resume 判定失配（adapter 走新会话 + 种子）', () => {
    const sm = makeSM();
    const meta = metaOf('s1', { cwd: '/repo/.cyberslots-worktrees/wt-1', engineSessionId: 'conversation-1' });
    const live = inject(sm, meta);

    privOf(sm).pinEngineSessionCwd(live);
    expect(meta.engineSessionCwd).toBe('/repo/.cyberslots-worktrees/wt-1');

    // worktree 合流回源 / 迁移换目录后：锚点仍指旧目录 → cwdBoundResumeBlocked 命中。
    meta.cwd = '/repo';
    expect(cwdBoundResumeBlocked(meta, meta.engineSessionId)).toBe(true);
  });

  it('引擎报告 cwd 变化时 antigravity 的 engineSessionCwd 跟随新目录', () => {
    const sm = makeSM();
    const meta = metaOf('s1', { cwd: '/old', engineSessionCwd: '/old', engineSessionId: 'conversation-1' });
    inject(sm, meta);
    const priv = privOf(sm);
    priv.changes.rebindRoot = vi.fn(async () => undefined);

    priv.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: '/new' } });

    expect(meta.cwd).toBe('/new');
    expect(meta.engineSessionCwd).toBe('/new');
    expect(cwdBoundResumeBlocked(meta, meta.engineSessionId)).toBe(false);
  });
});
