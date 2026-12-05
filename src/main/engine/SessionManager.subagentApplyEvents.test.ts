/**
 * 子代理配置「生效时点」事件接线测试（2026-09-16）。
 *
 * 与 SessionManager.subagentApply.test.ts 分工：那份测「分流判定」，本份测
 * **事件接线** —— 真走 onEngineEvent（session.status idle/closed、background
 * 归零）与公开入口（mark / requestSubagentApply / pushSubagentApplyStatus），
 * 不手调私有 flush。把 SessionManager 里那条接线（回合收尾 / 后台 drain 触发
 * flush）删掉，本文件必须变红，否则「排队的那批自动落地」只是口号。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta, SubagentApplyStatus } from '@shared/types';
import { SessionManager } from './SessionManager';
import type { LiveSession } from './session/sessionTypes';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
  type FakeKapHost,
  type FakeSettingsStore,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-subapply-ev-'));
  dirs.push(state.dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(opts?: { kimiExternal?: boolean }): {
  sm: SessionManager;
  kapHost: FakeKapHost;
  settings: FakeSettingsStore;
  /** 触发 host 的「归属变化」观察者（外部实例接管 / 自有进程接管）。 */
  fireOwnership: () => void;
} {
  const { sm, kapHost, settings } = createTestSessionManager(state.dir);
  if (opts?.kimiExternal === true) kapHost.fakeAdoptedExternal = true;
  sm.attachHostConfigProviders();
  vi.spyOn(kapHost, 'stop');
  const fireOwnership = (): void => {
    const notify = Reflect.get(kapHost, 'notifyOwnershipChange') as (() => void) | undefined;
    notify?.call(kapHost);
  };
  return { sm, kapHost, settings, fireOwnership };
}

function metaOf(id: string, engine: EngineId, status: SessionMeta['status'], over?: Partial<SessionMeta>): SessionMeta {
  return makeTestSessionMeta(id, engine, {
    chatMode: 'work',
    status,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  });
}

function injectAlive(
  sm: SessionManager,
  meta: SessionMeta,
  disposed: string[],
  disposeImpl?: () => Promise<void>,
): LiveSession {
  const live = createTestLiveSession(meta, {
    adapter: makeFakeEngineAdapter({
      dispose: disposeImpl ?? (async () => { disposed.push(meta.id); }),
    }),
    adapterLastUsedAt: 0,
  });
  sessionManagerSeam(sm).sessions.set(meta.id, live);
  return live;
}

function injectPending(sm: SessionManager, engine: EngineId, ids: string[]): void {
  sessionManagerSeam(sm).subagentApplyPending.set(engine, new Set(ids));
}

const pendingOf = (sm: SessionManager, engine: EngineId): Set<string> | undefined =>
  sessionManagerSeam(sm).subagentApplyPending.get(engine);

const emit = (sm: SessionManager, id: string, event: EngineEvent): void =>
  sessionManagerSeam(sm).onEngineEvent(id, event);

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('子代理配置生效的事件接线', () => {
  it('session.status:idle 真实事件路径 → 排队的那批自动挂起并清空', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'running'), disposed);
    injectPending(sm, 'omp', ['a']);

    emit(sm, 'a', { type: 'session.status', status: 'running' });
    await flush();
    expect(disposed).toEqual([]);

    emit(sm, 'a', { type: 'session.status', status: 'idle' });
    await flush();
    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'omp')).toBeUndefined();
  });

  it('session.status:closed（进程已退出）→ 队列摘干净，不误 dispose 死进程', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'idle'), disposed);
    injectPending(sm, 'omp', ['a']);

    emit(sm, 'a', { type: 'session.status', status: 'closed', detail: 'engine-exited' });
    await flush();

    // 进程已经没了：不再 dispose（engine-exited 分支已摘 adapter），但待生效集
    // 必须摘干净 —— 否则设置页会永远挂着「N 个对话执行结束后自动生效」。
    expect(pendingOf(sm, 'omp')).toBeUndefined();
  });

  it('已 closed 的会话不挡共享 server 换代', () => {
    const { sm, kapHost } = makeSM();
    const live = createTestLiveSession(metaOf('k', 'kimi', 'closed'), {
      adapter: makeFakeEngineAdapter(),
      adapterLastUsedAt: 0,
    });
    sessionManagerSeam(sm).sessions.set('k', live);

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).toHaveBeenCalledTimes(1); // 已退出的进程不挡换代
  });

  it('background.status 归零（后台子代理跑完）→ 补挂起（不再拖到下一个回合）', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    const live = injectAlive(sm, metaOf('a', 'codex', 'idle'), disposed);
    live.bgAlive = 1;
    injectPending(sm, 'codex', ['a']);

    // 回合已 idle 但后台子代理还在跑：此刻不该被挂起
    emit(sm, 'a', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    await flush();
    expect(disposed).toEqual([]);

    emit(sm, 'a', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    await flush();
    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'codex')).toBeUndefined();
  });

  it('markSubagentApplyPending 入口：空闲会话立即挂起且不留残余', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'idle'), disposed);

    sessionManagerSeam(sm).markSubagentApplyPending('omp');
    await flush();

    expect(disposed).toEqual(['a']);
    expect(pendingOf(sm, 'omp')).toBeUndefined();
  });

  it('会话级覆盖只挂被改的会话：同引擎其它空闲会话进程保留', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'idle'), disposed);
    injectAlive(sm, metaOf('b', 'omp', 'idle'), disposed);

    sessionManagerSeam(sm).markSubagentApplyPending('omp', 'a');
    await flush();

    expect(disposed).toEqual(['a']);
    const sessions = sessionManagerSeam(sm).sessions;
    expect(sessions.get('b')?.adapter).toBeDefined();
  });

  it('赛马 / sidechat 会话不入队：pending 不因它们永不归零', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('race', 'omp', 'idle', { raceId: 'r1' }), disposed);
    injectAlive(sm, metaOf('side', 'omp', 'idle', { sidechat: true }), disposed);
    injectAlive(sm, metaOf('normal', 'omp', 'idle'), disposed);

    sessionManagerSeam(sm).markSubagentApplyPending('omp');
    await flush();

    expect(disposed).toEqual(['normal']); // 只有普通会话被挂起
    expect(pendingOf(sm, 'omp')).toBeUndefined(); // race/sidechat 不占着 pending
  });

  it('共享 server：启动窗口（starting、尚无 adapter）挡着换代，且 pending 如实报数', () => {
    const { sm, kapHost } = makeSM();
    const live = createTestLiveSession(metaOf('k', 'kimi', 'starting'), {
      adapterLastUsedAt: 0,
      starting: Promise.resolve(),
    });
    sessionManagerSeam(sm).sessions.set('k', live);
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => seen.push(s));

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).not.toHaveBeenCalled(); // 正在握手，绝不停
    expect(seen.at(-1)).toMatchObject({ engine: 'kimi', pending: 1 });
  });

  it('kimi 外部实例接管：不谎报已生效（stop 不调用 + degraded 推送）', () => {
    const { sm, kapHost, settings } = makeSM({ kimiExternal: true });
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => seen.push(s));
    // 必须真配了模型才算降级：inherit（没有要写的东西）不是「未应用」。
    settings.get().kimiSubagentModel = { model: 'probe-model', force: false };

    sm.requestSubagentApply('kimi');

    expect(kapHost.stop).not.toHaveBeenCalled();
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
  });

  it('挂起后 dispose 未落地：下一次 spawn 前的串行等待真的等它', async () => {
    const { sm } = makeSM();
    let release: (() => void) | undefined;
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'idle'), disposed, () => new Promise<void>((r) => { release = r; }));
    injectPending(sm, 'omp', ['a']);

    sessionManagerSeam(sm).flushSubagentApplyPending('omp');
    await flush();

    let waited = false;
    const wait = sessionManagerSeam(sm)
      .awaitAdapterDisposal('a')
      .then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false); // dispose 未落地 → 不放行

    release?.();
    await wait;
    expect(waited).toBe(true);
  });

  it('窗口重开后的状态回放：pushSubagentApplyStatus 推当前待生效', () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    injectAlive(sm, metaOf('a', 'omp', 'running'), disposed);
    injectPending(sm, 'omp', ['a']);
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => seen.push(s));

    sm.pushSubagentApplyStatus();

    expect(seen).toEqual([{ engine: 'omp', pending: 1, degraded: false }]);
  });

  it('kimi 晚 adopt：外部实例在「改设置之后」才接管 → 立刻推 degraded', () => {
    const { sm, kapHost, settings, fireOwnership } = makeSM();
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => seen.push(s));
    settings.get().kimiSubagentModel = { model: 'probe-model', force: false };

    // 改设置那一刻 host 还没 adopt（此刻还没有 kimi 会话）→ 判为已生效
    sm.requestSubagentApply('kimi');
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: false });

    // 之后首个 kimi 会话启动，adopt 了用户自跑的 web 实例：配置写不进去，
    // 必须立刻改口（原先只在 flush 那一刻判一次 → 这条时序静默丢提示）。
    kapHost.fakeAdoptedExternal = true;
    fireOwnership();
    // 成因也一并下发：两端据此给「停自启实例」而不是「手改 config.toml」的指引。
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });
  });

  it('kimi 外部实例退出、自有 server 接管 → degraded 自愈归 false', () => {
    const { sm, kapHost, settings, fireOwnership } = makeSM({ kimiExternal: true });
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => seen.push(s));
    settings.get().kimiSubagentModel = { model: 'probe-model', force: false };

    sm.requestSubagentApply('kimi');
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: true, degradedReason: 'external' });

    // 用户停掉自跑实例 → 自有 server 起来并按新配置 PATCH → 标记必须消失，
    // 否则设置页会一直挂着「写不进去」的假警告。
    kapHost.fakeAdoptedExternal = false;
    fireOwnership();
    expect(seen.at(-1)).toEqual({ engine: 'kimi', pending: 0, degraded: false });
  });
});

describe('子代理下发证据档（ack / assumed）—— 主进程 SSOT', () => {
  const evidenceOf = (sm: SessionManager, engine: EngineId): string | undefined =>
    sm.subagentApplyStatusSnapshot().find((s) => s.engine === engine)?.evidence;

  it('subagents.update(applied) 真实事件路径 → 快照带证据档；degraded → assumed；pending 帧不动档', () => {
    const { sm } = makeSM();
    injectAlive(sm, metaOf('a', 'claude', 'idle'), []);
    expect(evidenceOf(sm, 'claude')).toBeUndefined();
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1' });
    expect(evidenceOf(sm, 'claude')).toBe('ack');
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k2', degraded: true });
    expect(evidenceOf(sm, 'claude')).toBe('assumed');
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k3' });
    expect(evidenceOf(sm, 'claude')).toBe('assumed');
  });

  it('★ Claude subagents.update(applied: false → true) 独立跟踪 pending 真值且不挂起适配器（契约 632）', async () => {
    const { sm } = makeSM();
    const disposed: string[] = [];
    const seen: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((s) => {
      if (s.engine === 'claude') seen.push(s);
    });
    injectAlive(sm, metaOf('a', 'claude', 'running'), disposed);

    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k-pend' });
    await flush();
    expect(disposed).toEqual([]);
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(true);
    expect(seen.at(-1)).toMatchObject({ engine: 'claude', pending: 1 });
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.pending).toBe(1);

    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k-pend' });
    await flush();
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(false);
    expect(seen.at(-1)).toMatchObject({ engine: 'claude', pending: 0 });
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.pending).toBe(0);
  });

  it('P1-1: codex（!hotApply）emit subagents.update(applied:false) 不得污染 adapterSubagentApplyPending', async () => {
    const { sm } = makeSM();
    injectAlive(sm, metaOf('c', 'codex', 'idle'), []);
    emit(sm, 'c', { type: 'subagents.update', applied: false, key: 'k-codex' });
    await flush();
    expect(sm.subagentApplyPendingFor('codex', 'c')).toBe(false);
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'codex')?.pending ?? 0).toBe(0);
  });

  it('P1-2/P1-3: reverted 清挂起不动证据档；旧配置 K1 ACK 不提前清 K2 pending', async () => {
    const { sm } = makeSM();
    injectAlive(sm, metaOf('a', 'claude', 'running'), []);
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1', degraded: true });
    expect(evidenceOf(sm, 'claude')).toBe('assumed');

    // k2 挂起后未发 prompt 前撤回 → 清 pending，但保留原 assumed 证据档不误升 ack
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k2' });
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(true);
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k2', reverted: true });
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(false);
    expect(evidenceOf(sm, 'claude')).toBe('assumed');

    // k3 挂起期间收到迟到的旧配置 k1 ACK → 忽略，保持 k3 pending 且保留原证据档
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k3' });
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1', degraded: false });
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(true);
    expect(evidenceOf(sm, 'claude')).toBe('assumed');

    // k3 真正回执到达 → 清 pending 并升为 ack
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k3', degraded: false });
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(false);
    expect(evidenceOf(sm, 'claude')).toBe('ack');
  });

  it('P1-5: SessionManager.setMode 按会话串行并防乱序覆盖（A→B 即使 A 较慢也不得回写 A）', async () => {
    const { sm } = makeSM();
    const live = injectAlive(sm, metaOf('m1', 'codex', 'idle', { permissionMode: 'default' }), []);
    const wireLog: string[] = [];
    let releaseFirst: (() => void) | undefined;
    live.adapter!.setMode = async (mode) => {
      wireLog.push(`start:${mode}`);
      if (mode === 'auto') {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      wireLog.push(`end:${mode}`);
    };

    const pAuto = sm.setMode('m1', 'auto');
    const pYolo = sm.setMode('m1', 'yolo');
    await flush();
    expect(wireLog).toEqual(['start:auto']); // B 严格串行等待 A

    releaseFirst?.();
    await Promise.all([pAuto, pYolo]);
    expect(wireLog).toEqual(['start:auto', 'end:auto', 'start:yolo', 'end:yolo']);
    expect(sm.list().find((m) => m.id === 'm1')?.permissionMode).toBe('yolo');
  });

  it('P1-2: SessionManager.setMode 在 default→auto(成功但被 yolo 超越)→yolo(失败) 时提交 auto，不得停在 default', async () => {
    const { sm } = makeSM();
    const live = injectAlive(sm, metaOf('m2', 'codex', 'idle', { permissionMode: 'default' }), []);
    let releaseAuto!: () => void;
    let markAutoEntered!: () => void;
    const autoEntered = new Promise<void>((r) => {
      markAutoEntered = r;
    });
    const wireLog: string[] = [];
    live.adapter!.setMode = async (mode) => {
      wireLog.push(`start:${mode}`);
      if (mode === 'auto') {
        markAutoEntered();
        await new Promise<void>((r) => {
          releaseAuto = r;
        });
      } else if (mode === 'yolo') {
        throw new Error('yolo rejected');
      }
      wireLog.push(`end:${mode}`);
    };

    const pAuto = sm.setMode('m2', 'auto');
    await autoEntered;
    const pYolo = sm.setMode('m2', 'yolo');
    expect(wireLog).toEqual(['start:auto']);

    releaseAuto();
    await expect(pAuto).resolves.toBe('auto');
    await expect(pYolo).rejects.toThrow('yolo rejected');
    expect(wireLog).toEqual(['start:auto', 'end:auto', 'start:yolo']);
    expect(live.meta.permissionMode).toBe('auto');
    expect(sm.list().find((m) => m.id === 'm2')?.permissionMode).toBe('auto');
  });

  it('P2-2: subagents.update reverted=true 透传到 SubagentApplyStatus 且保留原 evidence，后续变更与 idle setSubagentModel 清除 reverted', async () => {
    const { sm, settings } = makeSM();
    settings.set({
      subagentRoles: {
        ...settings.get().subagentRoles,
        claude: [
          {
            slug: 'reviewer',
            displayName: 'Reviewer',
            description: 'review code',
            prompt: 'review',
            model: 'sonnet',
            tools: [],
          },
        ],
      },
    });
    const live = injectAlive(sm, metaOf('a', 'claude', 'running'), []);
    live.adapter!.setSubagentModels = async () => undefined;

    const pushed: SubagentApplyStatus[] = [];
    sm.domainEvents.onSubagentApplied((st) => {
      if (st.engine === 'claude') pushed.push(st);
    });

    // 先确立过一次真实 ack 证据，再进入 k1 挂起并回合前恢复原值触发 reverted
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k0' });
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k1' });
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1', reverted: true });

    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(false);
    expect(evidenceOf(sm, 'claude')).toBe('ack');
    const revertedFrame = pushed.at(-1);
    expect(revertedFrame).toMatchObject({ engine: 'claude', pending: 0, degraded: false, evidence: 'ack', reverted: true });
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.reverted).toBe(true);

    // 新一轮 k2 挂起清除 reverted；过期 k1 的 reverted 回执不得清除 k2 或重写 reverted
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k2' });
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.reverted).toBeUndefined();
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k1', reverted: true });
    expect(sm.subagentApplyPendingFor('claude', 'a')).toBe(true);
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.reverted).toBeUndefined();

    // k2 真正生效归零：reverted 保持未置位
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k2' });
    expect(pushed.at(-1)?.reverted).toBeUndefined();

    // 若再次因 revert 标记了 reverted=true，后续在 idle/cold 会话调用 setSubagentModel 也必须先清除旧 reverted
    emit(sm, 'a', { type: 'subagents.update', applied: false, key: 'k3' });
    emit(sm, 'a', { type: 'subagents.update', applied: true, key: 'k3', reverted: true });
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.reverted).toBe(true);

    await sm.setSubagentModel('a', 'claude', 'reviewer', 'haiku');
    expect(sm.subagentApplyStatusSnapshot().find((s) => s.engine === 'claude')?.reverted).toBeUndefined();
  });
});
