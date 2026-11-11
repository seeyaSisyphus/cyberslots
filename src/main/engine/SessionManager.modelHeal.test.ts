/**
 * 模型失效自愈的**启动链**集成回归（2026-10-17 实机事故 + 对抗审核）。
 *
 * 事故：用户改 `~/.omp/agent/models.yml` 后 9 个会话落盘 `modelId` 变成不存在的
 * slug，omp 启动 `Model "…" not found` → exit 1，ACP 层只报 `ACP connection closed`，
 * 会话永久打不开。纯判据见 `modelHeal.test.ts`；**本文件钉的是编排层**：
 *
 *  ① 引擎原文命中 → 改写 meta + 重试**恰好一次**，成功后状态回 idle；
 *  ② 非模型错误 / 空目录 → 不自愈，照常走失败上报（绝不编造模型）；
 *  ③ 替代模型也失效 → 只重试一次就收手（不循环）；
 *  ④ 目录拉取在途时 close/undo → 不重试、不回写 error（世代号闸口，2026-10-17
 *     对抗审核 P0：递归会重新取世代号，入口闸口届时恒等失效）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dir: '',
  /** 目录拉取实现（用例可换成可控 promise，模拟慢目录）。 */
  fetchImpl: async (_force?: boolean): Promise<{ models: { slug: string }[] }> => ({ models: [] }),
  /** 每次拉取的 force 实参（钉「必须强制重拉」）。 */
  forceArgs: [] as boolean[],
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 窗口真源整模块替换（同 engineSwitch 套件：避免目录解析拖进真实 FS/CLI）。
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 1_000_000 }));
// 目录拉取唯一入口：本文件所有用例都走这里，禁止真实 spawn omp CLI。
vi.mock('./ompShared/resolveOmp', () => ({
  fetchOmpCatalogCached: (force?: boolean) => {
    state.forceArgs.push(!!force);
    return state.fetchImpl(force);
  },
}));

import type { EngineEvent, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { ompSessionFileName, ompSessionSlug, uuidv7At } from './codec/ompCodec';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const priv = sm as unknown as {
    persistMetasTimer: ReturnType<typeof setTimeout> | null;
    persistUsageCacheTimer: ReturnType<typeof setTimeout> | null;
    warmupUsageRowCacheTimer: ReturnType<typeof setTimeout> | null;
    metaWriteChain: Promise<void>;
    persistUsageCacheChain: Promise<void>;
  };
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) {
      clearTimeout(priv[key]!);
      priv[key] = null;
    }
  }
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-heal-'));
  dirs.push(state.dir);
  // logger 落盘目录（缺省会刷 ENOENT 噪音，与断言无关）。
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  state.forceArgs = [];
  state.fetchImpl = async () => ({ models: [] });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(engineDefaults: Record<string, { modelId?: string }> = {}): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults,
    browserUse: { enabled: false },
    computerUse: undefined,
    mcpManager: false,
    mcpServers: [],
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

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    // scratch 纯聊天目录：跳过信任门与工作区存在性预检（本文件不测那两条）。
    cwd: join(state.dir, 'scratch', id),
    chatMode: 'chat',
    modelId: 'base-model',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterEpoch: number;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterEpoch: 0, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

/** 最小适配器：启动链只要求 start/dispose（能力投影按成员存在性判，缺省即可）。 */
function fakeAdapter(engineSessionId: string): unknown {
  return {
    start: async () => ({ engineSessionId }),
    dispose: async () => undefined,
    setContextWindow: () => undefined,
  };
}

const NOT_FOUND = (slug: string): Error =>
  new Error(`ACP connection closed\nModel "${slug}" not found. Run "omp models" to see available models.`);

const start = (sm: SessionManager, live: Live): Promise<void> =>
  (sm as unknown as { startRuntime(s: Live): Promise<void> }).startRuntime(live);

const setBuildAdapter = (
  sm: SessionManager,
  impl: (epoch?: number) => Promise<unknown>,
): { calls: number } => {
  const counter = { calls: 0 };
  (sm as unknown as { buildAdapter: () => Promise<unknown> }).buildAdapter = async (
    _meta?: unknown,
    _resume?: unknown,
    _facts?: unknown,
    epoch?: number,
  ) => {
    counter.calls += 1;
    return impl(epoch);
  };
  return counter;
};

/** 捕获**全部**外发事件：`reportRuntimeStartFailure` 直接走 `forward`（不经
 *  `onEngineEvent` 的 emitLocal），故用 forward 探针而不是 `subscribe`。 */
const eventsOf = (sm: SessionManager): EngineEvent[] => {
  const out: EngineEvent[] = [];
  const priv = sm as unknown as { forward: (id: string, e: EngineEvent) => void };
  const orig = priv.forward.bind(sm);
  priv.forward = (id: string, e: EngineEvent) => {
    out.push(e);
    orig(id, e);
  };
  return out;
};

describe('启动链的模型失效自愈', () => {
  it('★ 引擎原文命中 → 改写 meta 并重试一次，成功后 idle（强制重拉目录）', async () => {
    state.fetchImpl = async () => ({ models: [{ slug: 'wb/g:deepseek-flash' }, { slug: 'wb/glm-5.3' }] });
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/global:deepseek-v4.1-flash' }));
    const events = eventsOf(sm);
    const built = setBuildAdapter(sm, async () => {
      if (built.calls === 1) throw NOT_FOUND('wb/global:deepseek-v4.1-flash');
      return fakeAdapter('engine-1');
    });

    await start(sm, live);

    expect(built.calls).toBe(2); // 恰好重试一次
    expect(live.meta.modelId).toBe('wb/g:deepseek-flash'); // 引擎默认（且目录内）
    expect(live.meta.status).toBe('idle');
    // 必须 force 重拉：事故就是整族改名，陈旧缓存里全是死 slug。
    expect(state.forceArgs).toEqual([true]);
    // 模型选择器随事件同步（走统一事件入口 → 双端可见），且没有红错。
    expect(events.some((e) => e.type === 'models.update' && e.current === 'wb/g:deepseek-flash')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('★ adapter.start() 抛 Model not found 且同栈 engine-exited → 自愈重试仍执行', async () => {
    // W5 P0-1 回归：omp 的 `Model "…" not found` 是 start() 拒绝 + 同一调用栈里
    // 先发 closed/engine-exited。onEngineEvent 的微任务会推进 adapterEpoch；旧实现
    // 用开工时捕获的 epochAtStart 比较 → 恒判「已复位」，自愈重试永不执行。
    state.fetchImpl = async () => ({ models: [{ slug: 'wb/g:deepseek-flash' }, { slug: 'wb/glm-5.3' }] });
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const events = eventsOf(sm);
    let firstEpoch: number | undefined;
    let retryEpoch: number | undefined;
    const built = setBuildAdapter(sm, async (epoch) => {
      if (built.calls === 1) {
        firstEpoch = epoch;
        return {
          start: async () => {
            // 真实 omp：进程/握手层在 start() 里同步发 closed/engine-exited。
            (sm as unknown as {
              onEngineEvent: (id: string, event: EngineEvent, epoch?: number) => void;
            }).onEngineEvent(
              's1',
              { type: 'session.status', status: 'closed', detail: 'engine-exited' },
              epoch,
            );
            throw NOT_FOUND('wb/old');
          },
          dispose: async () => undefined,
        };
      }
      retryEpoch = epoch;
      return fakeAdapter('engine-1');
    });

    await start(sm, live);

    expect(built.calls).toBe(2); // 回退模型的重试**真正执行**
    expect(live.meta.modelId).toBe('wb/g:deepseek-flash');
    expect(live.meta.status).toBe('idle');
    expect(events.some((e) => e.type === 'models.update' && e.current === 'wb/g:deepseek-flash')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    // 首代 epoch 已被 engine-exited 推进；重试代用新世代建 sink。
    expect(retryEpoch).toBeGreaterThan(firstEpoch ?? 0);
    expect(live.adapterEpoch).toBe(retryEpoch);
  });

  it('★ 重试代仍 engine-exited → 只重试一次，第二次失败正常上报 error 而非静默吞掉', async () => {
    state.fetchImpl = async () => ({ models: [{ slug: 'wb/g:deepseek-flash' }, { slug: 'wb/glm-5.3' }] });
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const events = eventsOf(sm);
    const built = setBuildAdapter(sm, async (epoch) => ({
      start: async () => {
        (sm as unknown as {
          onEngineEvent: (id: string, event: EngineEvent, epoch?: number) => void;
        }).onEngineEvent(
          's1',
          { type: 'session.status', status: 'closed', detail: 'engine-exited' },
          epoch,
        );
        throw NOT_FOUND('wb/whatever');
      },
      dispose: async () => undefined,
    }));

    await expect(start(sm, live)).rejects.toThrow('not found');

    expect(built.calls).toBe(2); // 首次 + 唯一一次重试，不循环
    expect(live.meta.status).toBe('error');
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('非模型错误 → 不自愈，照常失败上报（不猜）', async () => {
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const events = eventsOf(sm);
    const built = setBuildAdapter(sm, async () => {
      throw new Error('ACP connection closed');
    });

    await expect(start(sm, live)).rejects.toThrow('ACP connection closed');
    expect(built.calls).toBe(1);
    expect(state.forceArgs).toEqual([]); // 根本没去拉目录
    expect(live.meta.modelId).toBe('wb/old');
    expect(live.meta.status).toBe('error');
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('目录为空 → 不自愈（绝不编造模型）', async () => {
    state.fetchImpl = async () => ({ models: [] });
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const built = setBuildAdapter(sm, async () => {
      throw NOT_FOUND('wb/old');
    });

    await expect(start(sm, live)).rejects.toThrow('Model "wb/old" not found');
    expect(built.calls).toBe(1);
    expect(live.meta.modelId).toBe('wb/old');
    expect(live.meta.status).toBe('error');
  });

  it('替代模型也失效 → 只重试一次就收手（不循环）', async () => {
    state.fetchImpl = async () => ({ models: [{ slug: 'wb/g:deepseek-flash' }, { slug: 'wb/glm-5.3' }] });
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const built = setBuildAdapter(sm, async () => {
      throw NOT_FOUND('wb/whatever');
    });

    await expect(start(sm, live)).rejects.toThrow('not found');
    expect(built.calls).toBe(2); // 首次 + 唯一一次重试
    expect(state.forceArgs).toEqual([true]); // 第二次失败不再拉目录
    expect(live.meta.status).toBe('error');
  });

  it('★ 目录拉取在途时 close → 不重试、不写 error（世代号闸口）', async () => {
    let release!: (v: { models: { slug: string }[] }) => void;
    state.fetchImpl = () => new Promise((resolve) => (release = resolve));
    const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
    const live = injectSession(sm, metaOf('s1', 'omp', { modelId: 'wb/old' }));
    const events = eventsOf(sm);
    const built = setBuildAdapter(sm, async () => {
      throw NOT_FOUND('wb/old');
    });

    const running = start(sm, live);
    // 等 heal 真正进入目录拉取（forceArgs 由 mock 同步记录）。
    await vi.waitFor(() => expect(state.forceArgs.length).toBe(1));
    await sm.close('s1'); // 用户此刻点回退/关闭
    release({ models: [{ slug: 'wb/g:deepseek-flash' }] });
    await running;

    expect(built.calls).toBe(1); // 不得复活重试
    expect(live.meta.status).toBe('closed'); // close 写的状态不被 error/idle 覆盖
    expect(live.meta.modelId).toBe('wb/old'); // 已复位会话不被改写
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'models.update')).toBe(false);
  });
});

/** 往 messageStore 写历史（不落盘）：误判降级时「本地有历史」是补种的前置条件。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}
const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
const textMsg = (n: number): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text: `回答 ${n}`, streaming: false, createdAt: n });

describe('原生交接的会话引用判据（resume 降级误判）', () => {
  it('★ 落盘 id 与适配器回报的会话文件路径是同一会话 → 不得重播历史', async () => {
    // 2026-10-17 实测事故：claude → omp 原生交接后，meta.engineSessionId 是
    // codec 合成的**引擎会话 id**，适配器恢复成功回报的是**会话文件路径** ——
    // 旧的 `prior !== current` 把成功恢复误判成降级：弹「未能恢复自己的会话记录」
    // 并把 125k 字符历史重播进已恢复的会话（上下文翻倍超窗）。
    const cwd = join(state.dir, 'scratch', 's1');
    mkdirSync(cwd, { recursive: true });
    const agentDir = join(state.dir, 'omp-agent');
    const ms = 1_700_000_000_000;
    const id = uuidv7At(ms);
    const sessionDir = join(agentDir, 'sessions', ompSessionSlug(cwd, homedir(), tmpdir()));
    mkdirSync(sessionDir, { recursive: true });
    const file = join(sessionDir, ompSessionFileName(id, ms));
    writeFileSync(file, '{"type":"session"}\n', 'utf8');
    // 解算走 process.env（SessionManager 调用时不传 env）→ 临时改道到本用例目录。
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const sm = makeSM({ 'omp': { modelId: 'wb/g:deepseek-flash' } });
      const live = injectSession(
        sm,
        metaOf('s1', 'omp', {
          cwd,
          modelId: 'wb/g:deepseek-flash',
          engineSessionId: id, // 原生交接落盘的是 id
          parentId: 'parent',
          chained: true, // fork 分支：无待注入种子时允许补种（正是误判会命中的形态）
        }),
      );
      seedMessages(sm, 's1', [userMsg(1), textMsg(1)]);
      // 适配器恢复成功：回报的是**同一会话的路径**。
      setBuildAdapter(sm, async () => fakeAdapter(file));

      await start(sm, live);

      expect(live.meta.contextSeed).toBeUndefined(); // 不重播（否则历史进两遍）
      expect(live.meta.engineSessionId).toBe(file); // 此后按路径续接
      expect(live.meta.status).toBe('idle');
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });
});
