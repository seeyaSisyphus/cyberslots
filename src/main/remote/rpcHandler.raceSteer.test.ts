/**
 * race.steer（手机端泳道「人工补充指令」）RPC 契约回归 —— 2026-10-16。
 *
 * 契约：手机端只在**引擎确认注入**后收到 `{delivery:'steered'}`；不受理
 * （引擎无 steer 能力 / 环节已不在运行 / 角色不是当前在飞角色 / 已打断）
 * 一律 4xxx 显式拒绝，绝不「排队到下一条」假成功（执行/审计常常没有下一条）。
 *
 * 本文件驱动真实链路：RpcHandler.handle('race.steer') 的参数闸、角色白名单
 * （只有 builder/auditor，选手/裁判没有引导通道）、图片闸（张数按角色引擎、
 * 体积按会话 7MiB 口径 —— 与手机端 imageDraftIssue 同源）、落图期间的状态
 * 重检（TOCTOU）、错误码映射，底层接**真实 RaceOrchestrator**（仅把 host 换成
 * 可控假体，resume() 把回合推到在飞），断言到引擎侧 steer 实参为止。
 *
 * 唯一落盘替身是 saveRemoteAttachments（临时目录 IO）；mime 白名单 / 张数 /
 * 体积 / 状态判据全部走 rpcHandler 生产实现，替身同时充当「拒绝必须先于落盘」
 * 与「落图期间状态变化」的探针。
 */

import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: 'C:/cyberslots-test-data' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
    getName: () => 'CyberSlots',
    getVersion: () => '0.1.0',
    on: () => undefined,
    whenReady: () => Promise.resolve(),
  },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./attachmentStore', async (importOriginal) => {
  const actual = await importOriginal<typeof attachmentStoreModule>();
  return {
    ...actual,
    saveRemoteAttachments: vi.fn(async (_root: string, _sessionId: string, items: Array<{ mime: string; dataBase64: string }>) =>
      items.map((_item, i) => `C:/tmp/saved-${i}.png`)),
  };
});

import { MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type { RaceGroup, RaceStage } from '@shared/race';
import type { EngineId } from '@shared/types';
import { RaceOrchestrator, type RaceSessionHost } from '../race/RaceOrchestrator';
import { saveRemoteAttachments } from './attachmentStore';
import type * as attachmentStoreModule from './attachmentStore';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

const RACE_ID = 'race-steer-1';
const BUILDER_SID = 'role-builder-1';
const AUDITOR_SID = 'role-auditor-1';
const FINAL_PLAN = '## 目标\n把 X 改成 Y。\n## 实施步骤\n1. 改 a.ts；\n2. 改 b.ts。\n## 验收标准\n单测全绿。';
const PASS_AUDIT = '## 审计结论\n实现与方案一致。\nVERDICT: PASS';

type TurnEnded = Parameters<RaceSessionHost['onTurnEnded']>[1];

interface FakeHost {
  host: RaceSessionHost;
  prompts: Array<{ sessionId: string; text: string }>;
  steers: Array<{ sessionId: string; text: string; attachments?: string[] }>;
  endTurn(sessionId: string, stopReason?: string): void;
}

/** 同 RaceOrchestrator.steer.test.ts 的驱动器：hold 里的会话回合挂住不交卷。 */
function makeHost(opts: { hold?: string[]; steer?: boolean | 'absent'; canned?: Record<string, string> } = {}): FakeHost {
  const listeners = new Map<string, TurnEnded>();
  const held = new Set(opts.hold ?? []);
  const lastTranscript = new Map<string, string>();
  const prompts: FakeHost['prompts'] = [];
  const steers: FakeHost['steers'] = [];
  const host: RaceSessionHost = {
    spawn: async () => 'role-spawned',
    prompt: async (sessionId, text) => {
      prompts.push({ sessionId, text });
      lastTranscript.set(sessionId, opts.canned?.[sessionId] ?? '已按方案实施完毕。');
      if (!held.has(sessionId)) listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: () => undefined,
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb);
      return () => listeners.delete(sessionId);
    },
    emit: () => undefined,
    persist: () => undefined,
    steerCapabilities: () => ({ confirmable: true, cancellable: true }),
    cancelSteer: async () => 'cancelled',
  };
  const mode = opts.steer ?? true;
  if (mode !== 'absent') {
    host.steer = async (sessionId, text, attachments) => {
      steers.push({ sessionId, text, attachments });
      return mode;
    };
  }
  return {
    host,
    prompts,
    steers,
    endTurn: (sessionId, stopReason = 'end_turn') => {
      listeners.get(sessionId)?.(stopReason, undefined, false, undefined);
    },
  };
}

async function flush(times = 120): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** 一整套「RpcHandler → RaceManager 面（get/sendSteering 直通）→ 真编排器」。 */
function makeRig(opts: {
  stage?: RaceStage;
  builderEngine?: EngineId;
  auditorEngine?: EngineId;
  interrupted?: boolean;
  sessions?: RaceGroup['sessions'];
  steer?: boolean | 'absent';
  hold?: string[];
  canned?: Record<string, string>;
} = {}) {
  const h = makeHost({ steer: opts.steer, hold: opts.hold, canned: opts.canned });
  const group: RaceGroup = {
    id: RACE_ID,
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: {
      racerA: { engine: 'codex', modelId: 'm' },
      racerB: { engine: 'codex', modelId: 'm' },
      judge: { engine: 'codex', modelId: 'm' },
      builder: { engine: opts.builderEngine ?? 'codex', modelId: 'm' },
      auditor: { engine: opts.auditorEngine ?? 'codex', modelId: 'm' },
    },
    stage: opts.stage ?? 'building',
    sessions: opts.sessions ?? { builder: BUILDER_SID, auditor: AUDITOR_SID, racerA: 'role-racer-a' },
    finalPlan: FINAL_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...(opts.interrupted ? { interrupted: true } : {}),
  };
  const orch = new RaceOrchestrator(h.host, [group]);
  // RaceManager 在 RPC 侧暴露 get + steer/cancel/dismiss/attachment 复用直通。
  const facade = {
    get: (id: string) => (id === RACE_ID ? group : null),
    sendSteering: vi.fn(
      (
        raceId: string,
        sessionId: string,
        text: string,
        attachments: string[] = [],
        opts?: { clientId?: string; replaceSteerId?: string },
      ) => orch.sendSteering(raceId, sessionId, text, attachments, opts),
    ),
    cancelSteering: vi.fn((raceId: string, role: 'builder' | 'auditor', steerId: string) =>
      orch.cancelSteering(raceId, role, steerId),
    ),
    dismissSteering: vi.fn((raceId: string, role: 'builder' | 'auditor', steerId: string) =>
      orch.dismissSteering(raceId, role, steerId),
    ),
    getPendingSteerAttachments: vi.fn((raceId: string, role: 'builder' | 'auditor', steerId: string) =>
      orch.getPendingSteerAttachments(raceId, role, steerId),
    ),
  };
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'], remote: { enabled: false } }) },
    sessions: { list: () => [], getMessages: () => [] },
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { promptEffort: vi.fn(() => undefined) },
    webPush: {},
    onSettingsChanged: vi.fn(),
    race: facade,
  } as never);
  return {
    rpc,
    group,
    orch,
    facade,
    h,
    /** 用 resume() 把当前阶段链推到「角色回合在飞」（与桌面/手机点「继续」同路径）。 */
    startLive: async (): Promise<void> => {
      orch.resume(group.id);
      await flush();
    },
  };
}

function images(count: number): Array<{ mime: string; dataBase64: string }> {
  return Array.from({ length: count }, () => ({ mime: 'image/png', dataBase64: 'a' }));
}

/** 断言必须 reject，并取回 code/message（RemoteError 的 message 不可枚举）。 */
async function rpcError(promise: Promise<unknown>): Promise<{ code: number | undefined; message: string }> {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  expect(rejected).toBe(true);
  const e = caught as { code?: number; message?: string } | undefined;
  return { code: e?.code, message: e?.message ?? String(caught) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('race.steer · 受理路径（真实编排器 + 引擎侧实参）', () => {
  it('M1 在飞 builder：文本 + 图片 → steered；落盘路径传给引擎，正文 trim 后下发', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    const res = await rig.rpc.handle(
      'race.steer',
      { raceId: RACE_ID, role: 'builder', text: '  请补充空态处理  ', images: images(1) },
      ctx,
    );
    expect(res).toEqual({ delivery: 'steered' });

    // 图片落在 userData/remote-attachments/<sessionId>/，同一批路径进引擎 steer。
    const [root, sessionId, items] = vi.mocked(saveRemoteAttachments).mock.calls[0]!;
    expect(root).toBe(join(state.dir, 'remote-attachments'));
    expect(sessionId).toBe(BUILDER_SID);
    expect(items).toEqual([{ mime: 'image/png', dataBase64: 'a' }]);
    expect(rig.h.steers).toEqual([
      { sessionId: BUILDER_SID, text: '请补充空态处理', attachments: ['C:/tmp/saved-0.png'] },
    ]);
  });

  it('M2 仅图片（空白文本）放行；文本与图片皆空 → invalid_params: text，不落盘不委托', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    await expect(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: '   ', images: images(1) }, ctx),
    ).resolves.toEqual({ delivery: 'steered' });
    expect(rig.h.steers[0]).toEqual({ sessionId: BUILDER_SID, text: '', attachments: ['C:/tmp/saved-0.png'] });

    const err = await rpcError(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: '   ' }, ctx),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('invalid_params: text');
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1); // 仅上面成功那次
    expect(rig.h.steers).toHaveLength(1);
  });

  it('M3 在飞 auditor：审计阶段可引导', async () => {
    const rig = makeRig({ stage: 'auditing', hold: [AUDITOR_SID] });
    await rig.startLive();

    await expect(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'auditor', text: '这条改动还需覆盖 B 路径' }, ctx),
    ).resolves.toEqual({ delivery: 'steered' });
    expect(rig.h.steers).toEqual([
      { sessionId: AUDITOR_SID, text: '这条改动还需覆盖 B 路径', attachments: [] },
    ]);
  });
});

describe('race.steer · 拒绝路径（不假成功、不排队）', () => {
  it('M4 角色白名单：选手/裁判/垃圾值 → invalid_params: role，不落盘不委托（无引导选手的通道）', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    for (const role of ['racerA', 'racerB', 'judge', 'preJudge', 'builder2', undefined, 7]) {
      const err = await rpcError(rig.rpc.handle('race.steer', { raceId: RACE_ID, role, text: 'x' }, ctx));
      expect(err.code).toBe(-32602);
      expect(err.message).toBe('invalid_params: role');
    }
    expect(rig.h.steers).toEqual([]);
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
  });

  it('M5 状态闸：阶段错配 / 已打断 / 会话缺失 / done / 未知赛马 → 4xxx 且不落盘不委托', async () => {
    // auditing 阶段引导 builder（角色不是当前在飞角色）。
    const mismatched = makeRig({ stage: 'auditing', hold: [AUDITOR_SID] });
    await mismatched.startLive();
    const mismatchErr = await rpcError(
      mismatched.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x' }, ctx),
    );
    expect(mismatchErr.code).toBe(4009);
    expect(mismatchErr.message).toBe('race_invalid_state');
    expect(mismatched.h.steers).toEqual([]);

    // 已打断。
    const interrupted = makeRig({ interrupted: true });
    const intErr = await rpcError(
      interrupted.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x' }, ctx),
    );
    expect(intErr.code).toBe(4009);
    expect(intErr.message).toBe('race_invalid_state');

    // 角色会话缺失（builder 尚未 spawn）。
    const missing = makeRig({ sessions: { auditor: AUDITOR_SID } });
    const missErr = await rpcError(
      missing.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x' }, ctx),
    );
    expect(missErr.code).toBe(4009);
    expect(missErr.message).toBe('race_invalid_state');

    // done 阶段。
    const done = makeRig({ stage: 'done' });
    const doneErr = await rpcError(done.rpc.handle('race.steer', { raceId: RACE_ID, role: 'auditor', text: 'x' }, ctx));
    expect(doneErr.code).toBe(4009);
    expect(doneErr.message).toBe('race_invalid_state');

    // 未知赛马。
    const unknown = await rpcError(rig404().rpc.handle('race.steer', { raceId: 'ghost', role: 'builder', text: 'x' }, ctx));
    expect(unknown.code).toBe(4004);
    expect(unknown.message).toBe('race_not_found');

    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(mismatched.h.steers).toEqual([]);
  });

  it('M6 阶段对了但回合不在飞（重启后未恢复）→ 4009 race_not_steerable，不排队', async () => {
    const rig = makeRig(); // 不调 startLive：pendingTurns 为空
    const err = await rpcError(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'MARKER-未在飞', images: images(1) }, ctx),
    );
    expect(err.code).toBe(4009);
    expect(err.message).toBe('race_not_steerable');
    // 编排器拒绝前就完成了落图，但**绝不**许诺后续补发 —— 引擎侧无 steer。
    expect(rig.h.steers).toEqual([]);
    expect(rig.h.prompts).toEqual([]);
  });

  it('M7 引擎不受理（无 steer 能力 / 返回 false）→ 4009 race_steer_unsupported；被拒文本不随下一条 prompt 复活', async () => {
    for (const steer of ['absent', false] as const) {
      const rig = makeRig({ hold: [BUILDER_SID], steer, canned: { [AUDITOR_SID]: PASS_AUDIT } });
      await rig.startLive();

      const err = await rpcError(
        rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'MARKER-未受理' }, ctx),
      );
      expect(err.code).toBe(4009);
      expect(err.message).toBe('race_steer_unsupported');
      expect(rig.h.steers).toHaveLength(steer === 'absent' ? 0 : 1);

      // 回合照常收尾 → 赛马推进收官；被拒文本不在任何后续 prompt 里复活。
      rig.h.endTurn(BUILDER_SID);
      await flush();
      expect(rig.group.stage).toBe('done');
      expect(rig.h.prompts.every((p) => !p.text.includes('MARKER-未受理'))).toBe(true);
      expect(rig.h.steers).toHaveLength(steer === 'absent' ? 0 : 1);
    }
  });
});

describe('race.steer · 图片闸（拒收先于落盘）', () => {
  it('M8 张数按角色引擎：omp 5 张放 / 6 张拒；codex 10 张放 / 11 张拒', async () => {
    const omp = makeRig({ builderEngine: 'omp', hold: [BUILDER_SID] });
    await omp.startLive();

    await expect(
      omp.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images: images(5) }, ctx),
    ).resolves.toEqual({ delivery: 'steered' });
    const ompErr = await rpcError(
      omp.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images: images(6) }, ctx),
    );
    expect(ompErr.code).toBe(-32602);
    expect(ompErr.message).toBe('invalid_params: too many attachments');
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);
    expect(omp.h.steers).toHaveLength(1);

    const codex = makeRig({ hold: [BUILDER_SID] });
    await codex.startLive();
    await expect(
      codex.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images: images(10) }, ctx),
    ).resolves.toEqual({ delivery: 'steered' });
    const codexErr = await rpcError(
      codex.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images: images(11) }, ctx),
    );
    expect(codexErr.message).toBe('invalid_params: too many attachments');
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(2);
    expect(codex.h.steers).toHaveLength(1);
  });

  it('M9 体积按会话口径：单张恰 7MiB 放行，7MiB+1 拒 attachment_too_large（先于落盘）', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    await expect(
      rig.rpc.handle(
        'race.steer',
        { raceId: RACE_ID, role: 'builder', text: 'x', images: [{ mime: 'image/png', dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX) }] },
        ctx,
      ),
    ).resolves.toEqual({ delivery: 'steered' });

    const err = await rpcError(
      rig.rpc.handle(
        'race.steer',
        {
          raceId: RACE_ID,
          role: 'builder',
          text: 'x',
          images: [{ mime: 'image/png', dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX + 1) }],
        },
        ctx,
      ),
    );
    expect(err.code).toBe(-32602);
    expect(err.message).toBe('attachment_too_large');
    expect(saveRemoteAttachments).toHaveBeenCalledTimes(1);
    expect(rig.h.steers).toHaveLength(1);
  });

  it('M10 非法载荷（非数组 / 未知类型 / 空 base64）→ invalid_params，不落盘不委托', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    const cases: Array<[unknown, string]> = [
      ['not-an-array', 'invalid_params: attachments'],
      // 2026-10-21 起 race.steer 同时收文档（text/plain 是合法文档 MIME），
      // 故这里用真正的未知类型（zip）验证类型闸仍然有效。
      [[{ mime: 'application/zip', dataBase64: 'a' }], 'invalid_params: attachment'],
      [[{ mime: 'image/png', dataBase64: '' }], 'invalid_params: attachment'],
    ];
    for (const [images, message] of cases) {
      const err = await rpcError(rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images }, ctx));
      expect(err.code).toBe(-32602);
      expect(err.message).toBe(message);
    }
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(rig.h.steers).toEqual([]);
  });

  it('M11 落图期间状态变化（interrupted）→ 4009 race_invalid_state，重检后不委托', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();
    // 落盘是异步的：字节写入期间用户中止/阶段推走 → 不许把图与文本交给已失效的回合。
    vi.mocked(saveRemoteAttachments).mockImplementationOnce(async () => {
      rig.group.interrupted = true;
      return ['C:/tmp/saved-0.png'];
    });

    const err = await rpcError(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'x', images: images(1) }, ctx),
    );
    expect(err.code).toBe(4009);
    expect(err.message).toBe('race_invalid_state');
    expect(rig.facade.sendSteering).not.toHaveBeenCalled();
    expect(rig.h.steers).toEqual([]);
  });
});

describe('race.cancelSteer & race.dismissSteer & fromSteerId 附件复用', () => {
  it('M12 clientId 入队列 → race.cancelSteer → 退回后 fromSteerId 复用附件重发 → dismiss 清理', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    await rig.startLive();

    await rig.rpc.handle(
      'race.steer',
      { raceId: RACE_ID, role: 'builder', text: '带图追加', images: images(1), clientId: 'rpc-s1' },
      ctx,
    );
    expect(rig.group.pendingSteers?.builder?.map((s) => s.id)).toEqual(['rpc-s1']);

    // cancelSteer 走 orch.cancelSteering，结果透出且保留退回附件路径
    const cancelRes = await rig.rpc.handle(
      'race.cancelSteer',
      { raceId: RACE_ID, role: 'builder', steerId: 'rpc-s1' },
      ctx,
    );
    expect(cancelRes).toEqual({ result: 'cancelled' });
    expect(rig.group.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'rpc-s1',
      status: 'returned',
      returnReason: 'user',
    });

    // 重发时传 fromSteerId 且不重传图片：服务端自动复用已落盘附件路径并替换旧项
    vi.mocked(saveRemoteAttachments).mockClear();
    await rig.rpc.handle(
      'race.steer',
      { raceId: RACE_ID, role: 'builder', text: '', fromSteerId: 'rpc-s1', clientId: 'rpc-s2' },
      ctx,
    );
    expect(saveRemoteAttachments).not.toHaveBeenCalled();
    expect(rig.h.steers[1]).toEqual({
      sessionId: BUILDER_SID,
      text: '',
      attachments: ['C:/tmp/saved-0.png'],
    });
    expect(rig.group.pendingSteers?.builder?.map((s) => s.id)).toEqual(['rpc-s2']);

    // 退回后 dismiss 清除
    rig.orch.onSteerReturned(BUILDER_SID, 'rpc-s2', 'engine');
    const dismissRes = await rig.rpc.handle(
      'race.dismissSteer',
      { raceId: RACE_ID, role: 'builder', steerId: 'rpc-s2' },
      ctx,
    );
    expect(dismissRes).toEqual({ ok: true });
    expect(rig.group.pendingSteers?.builder).toBeUndefined();
  });

  it('M13 非法 cancelSteer / dismissSteer 参数 → -32602 invalid_params', async () => {
    const rig = makeRig({ hold: [BUILDER_SID] });
    const e1 = await rpcError(
      rig.rpc.handle('race.cancelSteer', { raceId: RACE_ID, role: 'racerA', steerId: 'x' }, ctx),
    );
    expect(e1.code).toBe(-32602);
    const e2 = await rpcError(
      rig.rpc.handle('race.dismissSteer', { raceId: RACE_ID, role: 'builder', steerId: '' }, ctx),
    );
    expect(e2.code).toBe(-32602);
  });

  it('M14 race.steer 支持 mode=after_turn（不依赖原生 steer）、promoteSteerId 提速打断与非法 mode 拒绝', async () => {
    const rig = makeRig({ hold: [BUILDER_SID], steer: 'absent', builderEngine: 'antigravity', canned: { [AUDITOR_SID]: PASS_AUDIT } });
    await rig.startLive();

    // 非法 mode 显式 32602 拒绝
    const badMode = await rpcError(
      rig.rpc.handle('race.steer', { raceId: RACE_ID, role: 'builder', text: 'hi', mode: 'bogus' }, ctx),
    );
    expect(badMode.code).toBe(-32602);

    // after_turn 即使引擎无原生 steer 能力也可成功排队
    const qRes = await rig.rpc.handle(
      'race.steer',
      { raceId: RACE_ID, role: 'builder', text: '本轮后补测', mode: 'after_turn', clientId: 'rpc-q1' },
      ctx,
    );
    expect(qRes).toEqual({ delivery: 'queued_after_turn' });
    expect(rig.group.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'rpc-q1',
      status: 'queued_after_turn',
      mode: 'after_turn',
    });

    // promoteSteerId 允许空 text 直接触发打断接管
    const pRes = await rig.rpc.handle(
      'race.steer',
      { raceId: RACE_ID, role: 'builder', mode: 'interrupt', promoteSteerId: 'rpc-q1' },
      ctx,
    );
    expect(pRes).toEqual({ delivery: 'interrupted_and_sent' });
  });
});

/** 无赛马的 handler（race 管理器可用但 get 恒空）。 */
function rig404() {
  const rpc = new RpcHandler({
    settings: { get: () => ({ language: 'zh', titleGen: undefined, engineOrder: ['codex'], remote: { enabled: false } }) },
    sessions: { list: () => [], getMessages: () => [] },
    notifications: {},
    cron: {},
    registry: {},
    tracker: {},
    service: { promptEffort: vi.fn(() => undefined) },
    webPush: {},
    onSettingsChanged: vi.fn(),
    race: { get: () => null },
  } as never);
  return { rpc };
}
