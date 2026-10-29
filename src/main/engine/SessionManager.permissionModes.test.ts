/**
 * Pi 权限档投影的主进程回归（M9）。
 *
 * 背景（M6 独立审查）：全局 `defaultPermissionMode=auto/yolo` 时，新建/恢复且
 * adapter 尚未启动的 Pi 会话会带着 auto/yolo 进入 meta；手机端 runtime 投影
 * 直接读 meta，于是权限菜单显示 auto/yolo，用户点了才被 PiAdapter 拒绝。
 *
 * 本文件钉死四条主进程路径 + 对照：
 *  1. 创建：全局 auto/yolo / 显式请求 auto → Pi meta 必须是 default；
 *  2. 恢复：旧盘 Pi meta 残留 auto/yolo → 载入即收敛并落盘；
 *  3. fork / 切引擎：分支/目标会话按**目标引擎**值域收敛（codex auto → Pi default）；
 *  4. 写入口：未启动 adapter 时 setMode(auto/yolo) 也必须显式拒绝（不能先写 meta）；
 *  5. 切引擎的带档口径：源引擎无审批轴（Pi 只有 default）时不得把能力下限当成
 *     用户偏好带到目标会话 —— 必须回落 `settings.defaultPermissionMode`。
 *
 * 对照用例保证其他引擎行为不变（codex/kimi 仍可用 auto/yolo，antigravity 仍 auto）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 目录解析不可用：本文件只考权限档，窗口恒 0（fork/切引擎走「诚实未知」分支）。
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 0 }));

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-perm-modes-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  // 200ms 防抖落盘：先停定时器、排空写链，再删目录（否则 rename 报 ENOENT 噪音）。
  for (const sm of managers.splice(0)) {
    const priv = sm as unknown as {
      persistMetasTimer: ReturnType<typeof setTimeout> | null;
      metaWriteChain: Promise<void>;
    };
    if (priv.persistMetasTimer) {
      clearTimeout(priv.persistMetasTimer);
      priv.persistMetasTimer = null;
    }
    await priv.metaWriteChain.catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface LiveSessionLike {
  meta: SessionMeta;
  adapter?: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
  starting?: Promise<void>;
}

interface Internals {
  sessions: Map<string, LiveSessionLike>;
  startRuntime: (s: LiveSessionLike) => Promise<void>;
}

const internals = (sm: SessionManager): Internals => sm as unknown as Internals;

/** 只考 meta 组装/迁移：create 的后台 spawn 一律 stub，绝不真起引擎。 */
function stubNoSpawn(sm: SessionManager): void {
  internals(sm).startRuntime = async () => undefined;
}

function makeSM(overrides: Record<string, unknown> = {}): SessionManager {
  const values: Record<string, unknown> = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [], deadlineMs: 90_000, timeoutMs: 45_000 },
    mcpManager: false,
    mcpServers: [],
    errorRetry: { enabled: false },
    notifications: { taskComplete: false, error: false },
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    ...overrides,
  };
  const settings = {
    get: () => values,
    set: (patch: Record<string, unknown>) => {
      Object.assign(values, patch);
      return values;
    },
  };
  const sm = new SessionManager(
    settings as never,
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

function metaOf(id: string, engine: SessionMeta['engine'], partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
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

function injectSession(sm: SessionManager, meta: SessionMeta, adapter?: unknown): LiveSessionLike {
  const live: LiveSessionLike = { meta, adapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 };
  internals(sm).sessions.set(meta.id, live);
  return live;
}

/** 历史直接写进 messageStore（不落盘、不跑 reconcile）：带历史切引擎走新建分支路径。 */
function seedMessages(sm: SessionManager, id: string, messages: UnifiedMessage[]): void {
  const store = (sm as unknown as { messageStore: { append: (s: string, m: UnifiedMessage) => void } }).messageStore;
  for (const m of messages) store.append(id, m);
}

describe('创建：全局 auto/yolo 下的 Pi 会话', () => {
  // 原始事故场景：**不传** permissionMode，纯走 settings.defaultPermissionMode。
  // 不能把显式参数混进来 —— 那会遮蔽全局默认，让回归失去意义（R1 P2）。
  it.each(['auto', 'yolo'] as const)(
    '全局 defaultPermissionMode=%s 且不传 permissionMode → Pi meta 收敛为 default',
    async (defaultMode) => {
      const sm = makeSM({ defaultPermissionMode: defaultMode });
      stubNoSpawn(sm);

      const meta = await sm.create({ engine: 'pi', cwd: '' });

      expect(meta.permissionMode).toBe('default');
      expect(sm.list().find((m) => m.id === meta.id)?.permissionMode).toBe('default');
    },
  );

  it('全局 defaultPermissionMode=yolo + 显式 permissionMode=auto → 仍收敛为 default', async () => {
    const sm = makeSM({ defaultPermissionMode: 'yolo' });
    stubNoSpawn(sm);

    const meta = await sm.create({ engine: 'pi', cwd: '', permissionMode: 'auto' });

    expect(meta.permissionMode).toBe('default');
  });

  it('对照：其他引擎保持全局默认（codex auto / kimi yolo）', async () => {
    const smAuto = makeSM({ defaultPermissionMode: 'auto' });
    stubNoSpawn(smAuto);
    expect((await smAuto.create({ engine: 'codex', cwd: '' })).permissionMode).toBe('auto');

    const smYolo = makeSM({ defaultPermissionMode: 'yolo' });
    stubNoSpawn(smYolo);
    expect((await smYolo.create({ engine: 'kimi', cwd: '' })).permissionMode).toBe('yolo');
  });

  it('对照：antigravity 冻结行为不变（无显式档时仍 auto）', async () => {
    const sm = makeSM({ defaultPermissionMode: 'default' });
    stubNoSpawn(sm);

    expect((await sm.create({ engine: 'antigravity', cwd: '' })).permissionMode).toBe('auto');
  });
});

describe('写入口：未启动 adapter 也不得写入不支持的档', () => {
  it('Pi：setMode(auto/yolo) 显式拒绝，meta 不变；default 通过', async () => {
    const sm = makeSM();
    stubNoSpawn(sm);
    const meta = await sm.create({ engine: 'pi', cwd: '' });

    await expect(sm.setMode(meta.id, 'auto')).rejects.toThrow(/不支持权限模式 auto/);
    await expect(sm.setMode(meta.id, 'yolo')).rejects.toThrow(/不支持权限模式 yolo/);
    expect(internals(sm).sessions.get(meta.id)?.meta.permissionMode).toBe('default');

    await expect(sm.setMode(meta.id, 'default')).resolves.toBe('default');
  });

  it('对照：codex 未启动 adapter 时 setMode(auto) 仍可用', async () => {
    const sm = makeSM();
    stubNoSpawn(sm);
    const meta = await sm.create({ engine: 'codex', cwd: '' });

    await expect(sm.setMode(meta.id, 'auto')).resolves.toBe('auto');
    expect(internals(sm).sessions.get(meta.id)?.meta.permissionMode).toBe('auto');
  });
});

describe('恢复：旧盘残留档在载入时收敛', () => {
  it('Pi auto/yolo → default；codex auto 保持不变（对照）；并落盘', async () => {
    writeFileSync(
      join(state.dir, 'sessions.json'),
      JSON.stringify([
        metaOf('pi-auto', 'pi', { permissionMode: 'auto' }),
        metaOf('pi-yolo', 'pi', { permissionMode: 'yolo' }),
        metaOf('codex-auto', 'codex', { permissionMode: 'auto' }),
      ]),
      'utf8',
    );

    const sm = makeSM();
    const list = sm.list();
    expect(list.find((m) => m.id === 'pi-auto')?.permissionMode).toBe('default');
    expect(list.find((m) => m.id === 'pi-yolo')?.permissionMode).toBe('default');
    expect(list.find((m) => m.id === 'codex-auto')?.permissionMode).toBe('auto');

    // 迁移必须随防抖落盘：否则下次启动又从旧盘读到 auto。
    await new Promise((r) => setTimeout(r, 350));
    await (sm as unknown as { metaWriteChain: Promise<void> }).metaWriteChain;
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'sessions.json'), 'utf8')) as SessionMeta[];
    expect(onDisk.find((m) => m.id === 'pi-auto')?.permissionMode).toBe('default');
    expect(onDisk.find((m) => m.id === 'pi-yolo')?.permissionMode).toBe('default');
    expect(onDisk.find((m) => m.id === 'codex-auto')?.permissionMode).toBe('auto');
  });
});

describe('fork / 切引擎：按目标引擎值域收敛', () => {
  it('旧盘 Pi 源会话（meta.auto）fork 后分支为 default', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'pi', { permissionMode: 'auto', modelId: 'pi/model' }), {
      dispose: async () => undefined,
    });

    const forked = await sm.fork('s1');

    expect(forked.permissionMode).toBe('default');
  });

  it('对照：codex(auto) fork 后分支仍为 auto', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }), {
      dispose: async () => undefined,
    });

    const forked = await sm.fork('s1');

    expect(forked.permissionMode).toBe('auto');
  });

  it('空白会话 codex(auto) → Pi：原地切换后 meta 为 default', async () => {
    const sm = makeSM({ engineDefaults: { pi: { modelId: 'pi/model' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }));

    const switched = await sm.forkToEngine('s1', 'pi');

    expect(switched.id).toBe('s1');
    expect(switched.permissionMode).toBe('default');
  });

  it('对照：空白会话 codex(auto) → kimi 仍保留 auto', async () => {
    const sm = makeSM({ engineDefaults: { kimi: { modelId: 'kimi-k2' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }));

    const switched = await sm.forkToEngine('s1', 'kimi');

    expect(switched.id).toBe('s1');
    expect(switched.permissionMode).toBe('auto');
  });

  it('带历史 codex(auto) → Pi：新建分支（非原地）且 permissionMode=default', async () => {
    const sm = makeSM({ engineDefaults: { pi: { modelId: 'pi/model' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }));
    seedMessages(sm, 's1', [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一答', streaming: false, createdAt: 2 },
    ]);

    const switched = await sm.forkToEngine('s1', 'pi');

    // 有历史 → 必须走新建分支路径；空白会话的原地换引擎分支不覆盖这段权限归一。
    expect(switched.id).not.toBe('s1');
    expect(switched.parentId).toBe('s1');
    expect(switched.engine).toBe('pi');
    expect(switched.permissionMode).toBe('default');
  });

  it('对照：带历史 codex(auto) → kimi 新建分支仍保留 auto', async () => {
    const sm = makeSM({ engineDefaults: { kimi: { modelId: 'kimi-k2' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }));
    seedMessages(sm, 's1', [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一答', streaming: false, createdAt: 2 },
    ]);

    const switched = await sm.forkToEngine('s1', 'kimi');

    expect(switched.id).not.toBe('s1');
    expect(switched.engine).toBe('kimi');
    expect(switched.permissionMode).toBe('auto');
  });
});

describe('切引擎：源引擎无审批轴 → 回落全局默认（不把能力下限带成目标档）', () => {
  // 用户实证：通用设置 defaultPermissionMode=yolo，Pi 会话切到 codex 后，新会话
  // 恒为「手动审批」—— Pi 的 default 只是能力下限，不是用户在该对话的选择。
  it('空白 Pi 会话 → codex（全局 yolo）：原地切换后 meta 为 yolo', async () => {
    const sm = makeSM({ defaultPermissionMode: 'yolo', engineDefaults: { codex: { modelId: 'gpt-x' } } });
    injectSession(sm, metaOf('s1', 'pi', { permissionMode: 'default', modelId: 'pi/model' }));

    const switched = await sm.forkToEngine('s1', 'codex');

    expect(switched.id).toBe('s1');
    expect(switched.engine).toBe('codex');
    expect(switched.permissionMode).toBe('yolo');
  });

  it('带历史 Pi 会话 → codex（全局 yolo）：新建分支 permissionMode=yolo', async () => {
    const sm = makeSM({ defaultPermissionMode: 'yolo', engineDefaults: { codex: { modelId: 'gpt-x' } } });
    injectSession(sm, metaOf('s1', 'pi', { permissionMode: 'default', modelId: 'pi/model' }));
    seedMessages(sm, 's1', [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一答', streaming: false, createdAt: 2 },
    ]);

    const switched = await sm.forkToEngine('s1', 'codex');

    expect(switched.id).not.toBe('s1');
    expect(switched.parentId).toBe('s1');
    expect(switched.engine).toBe('codex');
    expect(switched.permissionMode).toBe('yolo');
  });

  it('对照：codex(auto) → kimi（全局 yolo）仍按源档 auto，不被全局默认覆盖', async () => {
    const sm = makeSM({ defaultPermissionMode: 'yolo', engineDefaults: { kimi: { modelId: 'kimi-k2' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'auto', modelId: 'gpt-x' }));

    const switched = await sm.forkToEngine('s1', 'kimi');

    expect(switched.permissionMode).toBe('auto');
  });

  it('对照：codex(yolo) → Pi（全局 yolo）仍按目标值域收敛为 default', async () => {
    const sm = makeSM({ defaultPermissionMode: 'yolo', engineDefaults: { pi: { modelId: 'pi/model' } } });
    injectSession(sm, metaOf('s1', 'codex', { permissionMode: 'yolo', modelId: 'gpt-x' }));

    const switched = await sm.forkToEngine('s1', 'pi');

    expect(switched.permissionMode).toBe('default');
  });
});
