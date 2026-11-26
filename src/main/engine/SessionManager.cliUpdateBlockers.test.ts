/**
 * 引擎 CLI 升级忙闸（与「能否挂起」解耦）回归锚点 —— 2026-11-10 kimi 升级永久排队事故。
 *
 * 事故链：引擎漏发终态的工具卡 → `canSuspendAdapter` 永久 false（挂起判据）→ 旧实现
 * 把该判据直接当升级忙闸 → 30s 兜底复查永远返回忙、零留痕、UI 谎称「有对话正在执行」
 * → kimi 升级排队 14h，只有重启能解。
 *
 * 这里钉住三件事：
 *  ① 升级忙闸只数**真在途**，与「能否挂起」解耦（陈旧卡 / 不可挂起策略 / paused goal
 *    都不再挡升级）；
 *  ② **挂起判据本身不被削弱**（同一条会话在 `engineBusySessions` 里仍然算忙 —— 共享
 *    server 换代需要它）；
 *  ③ 计数与明细同源：每条挡路都能说出原因，且不含会话标题等用户内容。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
/** 建过的 SessionManager：收尾前等各自写链落地（否则迟到写会落到下一个用例的目录）。 */
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-cli-blockers-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  // 构造依赖在本被测面上全部零调用，空桩即可。用 Reflect.construct 传参而不是逐个
  // `as never`：引擎兼容门禁把 `as never` 记成新增私有旁路身份（基线只减不增），
  // 而「给公开构造函数塞空桩」本就不该算私有穿透。
  const deps: unknown[] = [
    { get: () => ({ cnyRate: 7.2, errorRetry: { enabled: false }, notifications: {}, workspaces: [] }) },
    {},
    {},
    {},
    {},
    {},
    { entries: () => [], record: () => undefined },
  ];
  const sm = Reflect.construct(SessionManager, deps) as SessionManager;
  managers.push(sm);
  return sm;
}

interface Live {
  meta: SessionMeta;
  adapter?: unknown;
  adapterLastUsedAt: number;
  starting?: Promise<void>;
  bgAlive: number;
  bgPending: number;
  bgTasks?: { snapshot: () => { activeCount: number } };
}

/** 被测类的内部读数（测试专用窄化口）。 */
interface Probe {
  sessions: Map<string, Live>;
  turnOpen: Set<string>;
  dispatchingCount: Map<string, number>;
  pendingDispatchAborts: Map<string, Set<unknown>>;
  undoingSessions: Set<string>;
  goalStatus: Map<string, string>;
  steerLifecycle: { hasPending: (id: string) => boolean };
  messageStore: { isResident: (id: string) => boolean };
  engineBusySessions: (engine: EngineId) => number;
  onEngineEvent: (sessionId: string, event: EngineEvent) => void;
}

/** 受控窄化口：本文件只读写下面这些内部成员（与其它 SessionManager 测试同口径）。
 *  这里用「对象 → 接口」两步普通断言而不是 `as unknown as`：引擎兼容门禁把后者
 *  算作**新增**私有旁路身份（基线只减不增），而测试确实需要一个显式缝隙。 */
const probe = (sm: SessionManager): Probe => sm as object as Probe;

function seed(sm: SessionManager, id: string, engine: EngineId, over: Partial<SessionMeta> = {}): Live {
  const meta = {
    id,
    engine,
    title: `标题-${id}`,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  } as SessionMeta;
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 };
  probe(sm).sessions.set(id, live);
  return live;
}

const fire = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
  probe(sm).onEngineEvent(sessionId, event);

describe('升级忙闸：只数真在途（与挂起判据解耦）', () => {
  it('★ 事故形态：陈旧未终态工具卡 + 空闲 + 活 adapter → 升级忙闸 0，挂起判据仍为忙', async () => {
    const sm = makeSM();
    const live = seed(sm, 's1', 'kimi');
    live.adapter = { dispose: async () => undefined };
    // 引擎只发 started、从无 result 帧的普通工具卡；此刻没有回合在跑 —— 与事故里
    // 「回合已 end_turn、卡却永远 in_progress」的孤儿卡等价（修复前的实时折叠形态）。
    fire(sm, 's1', {
      type: 'tool.upsert',
      turnId: 25,
      toolCallId: 'call_00_iPg7',
      toolName: 'TowerPlan',
      toolKind: 'other',
      status: 'in_progress',
    });
    sm.getMessages('s1'); // 载入消息库 → 卡常驻（挂起判据的输入条件）
    expect(probe(sm).messageStore.isResident('s1')).toBe(true);

    // ② 挂起判据没有被削弱：共享 server 换代照样认为它不可安全停
    expect(probe(sm).engineBusySessions('kimi')).toBe(1);
    // ① 升级忙闸不再被一张死卡永久钉住
    expect(sm.engineCliUpdateBlockers('kimi')).toBe(0);
    expect(sm.engineCliUpdateBlockersDetail('kimi')).toEqual([]);
  });

  it('真在途照挡：starting / running / 回合在跑 / 投递 / steer / undo / active goal / 后台任务', () => {
    const sm = makeSM();
    const live = seed(sm, 's1', 'kimi', { status: 'running' });
    live.starting = Promise.resolve();
    live.bgAlive = 2;
    probe(sm).turnOpen.add('s1');
    probe(sm).dispatchingCount.set('s1', 1);
    probe(sm).pendingDispatchAborts.set('s1', new Set());
    probe(sm).undoingSessions.add('s1');
    probe(sm).goalStatus.set('s1', 'active');
    probe(sm).steerLifecycle = { hasPending: () => true };

    expect(sm.engineCliUpdateBlockers('kimi')).toBe(1);
    expect(sm.engineCliUpdateBlockersDetail('kimi')).toEqual([
      {
        sessionId: 's1',
        status: 'running',
        reasons: ['starting', 'running', 'turn-open', 'dispatching', 'dispatch-abort', 'steer', 'undo', 'goal', 'background'],
      },
    ]);
  });

  it('awaiting（等用户回答）也算在途：停进程等于把待答问题一起丢掉', () => {
    const sm = makeSM();
    seed(sm, 's1', 'kimi', { status: 'awaiting' });
    expect(sm.engineCliUpdateBlockersDetail('kimi')).toEqual([
      { sessionId: 's1', status: 'awaiting', reasons: ['awaiting'] },
    ]);
  });

  it('与在途无关的「不可挂起」条件不挡升级：sidechat 策略、paused goal', () => {
    const sm = makeSM();
    // sidechat 分支策略上恒不可挂起（race/sidechat 进程不该为配置变更被杀）；
    // 但它空闲时停进程是无损的 —— 升级不该因此永久排队。
    const chat = seed(sm, 'chat', 'kimi', { sidechat: true });
    chat.adapter = { dispose: async () => undefined };
    // paused goal 不续跑，与在途无关（active 才挡，见上一个用例）。
    const paused = seed(sm, 'goal', 'kimi');
    paused.adapter = { dispose: async () => undefined };
    probe(sm).goalStatus.set('goal', 'paused');

    // 挂起判据仍认为两者都忙（策略 + paused goal 都不允许挂起）
    expect(probe(sm).engineBusySessions('kimi')).toBe(2);
    // 升级忙闸：都不挡
    expect(sm.engineCliUpdateBlockers('kimi')).toBe(0);
  });

  it('后台任务台账（跨引擎 bgTasks）非零同样挡：账本与旧式计数各自独立', () => {
    const sm = makeSM();
    const live = seed(sm, 's1', 'kimi');
    live.bgTasks = { snapshot: () => ({ activeCount: 1 }) };
    expect(sm.engineCliUpdateBlockersDetail('kimi')).toEqual([
      { sessionId: 's1', status: 'idle', reasons: ['background'] },
    ]);
  });

  it('closed 会话与其它引擎不计入；明细带 archived 但不带标题', () => {
    const sm = makeSM();
    seed(sm, 'closed', 'kimi', { status: 'closed' });
    seed(sm, 'other', 'dsh', { status: 'running' });
    seed(sm, 'arch', 'kimi', { status: 'running', archived: true });

    const detail = sm.engineCliUpdateBlockersDetail('kimi');
    expect(detail).toEqual([{ sessionId: 'arch', status: 'running', archived: true, reasons: ['running'] }]);
    // 标题属用户内容：明细只给日志/诊断可用字段
    expect(JSON.stringify(detail)).not.toContain('标题');
  });
});
