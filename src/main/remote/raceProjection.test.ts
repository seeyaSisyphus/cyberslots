/**
 * raceProjection 投影测试：RaceGroup → RemoteRaceGroup 的摘要口径
 * （状态/活动/冲线判定/等待决策位图；方案全文不外发）。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('../engine/claude/resolveClaude', () => ({
  // 可控 SSOT stub：真实 readClaudeAliasModelMap 读 ~/.claude/settings.json。
  readClaudeAliasModelMap: vi.fn(() => MOCK_CLAUDE_MAP),
}));

import type { RaceGroup } from '@shared/race';
import type { SessionMeta, UnifiedMessage } from '@shared/types';

const MOCK_CLAUDE_MAP: Record<string, { actualId: string; label?: string }> = {
  sonnet: { actualId: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
  opus: { actualId: 'opus' },
};

import type { SessionManager } from '../engine/SessionManager';
import { buildRaceContextSeed, clearRaceProjectionCacheForTest, toRemoteRaceGroup } from './raceProjection';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'build a thing',
    cwd: 'C:/work',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    stage: 'planning',
    sessions: { racerA: 'sA', racerB: 'sB' },
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function meta(id: string, status: SessionMeta['status']): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: 'C:/work',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: true,
    status,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

function msg(overrides: Partial<UnifiedMessage>): UnifiedMessage {
  return overrides as UnifiedMessage;
}

function sessionsMock(
  messages: Record<string, UnifiedMessage[]>,
  metas: SessionMeta[],
  /** 角色会话累计费用（缺省 0 = 无费用可投影；与真实 `sessionUsageCost` 同出口）。 */
  costs: Record<string, { costUsd: number; costPartial?: boolean }> = {},
): SessionManager {
  return {
    list: () => metas,
    metaOf: (id: string) => metas.find((m) => m.id === id),
    getMessages: (id: string) => messages[id] ?? [],
    sessionUsageCost: (id: string) => ({
      costUsd: costs[id]?.costUsd ?? 0,
      costPartial: costs[id]?.costPartial ?? false,
    }),
  } as unknown as SessionManager;
}

describe('raceProjection · toRemoteRaceGroup', () => {
  it('planning：A 有产物/正文活动，B 无产物且 idle → finished/stopped 口径', () => {
    const g = makeRace({ artifacts: { planA: '# plan A' } });
    const sessions = sessionsMock(
      {
        sA: [
          msg({ kind: 'text', id: 'a1', turnId: 1, text: '方案 A 正文', streaming: false, createdAt: 1 }),
        ],
      },
      [meta('sA', 'idle'), meta('sB', 'idle')],
    );
    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.racerA?.finished).toBe(true);
    expect(r.roleViews.racerA?.activity).toBe('方案 A 正文');
    expect(r.roleViews.racerB?.finished).toBe(false);
    expect(r.roleViews.racerB?.active).toBe(true);
    expect(r.artifacts?.planA).toBe(true);
    expect(r.hasFinalPlan).toBe(false);
    expect(r.awaitingDecision).toBe(false);
  });

  it('judging：等待决策 / 待定稿位图正确；方案全文不进投影', () => {
    const decision = makeRace({ stage: 'judging' });
    const waiting = toRemoteRaceGroup(decision, sessionsMock({}, []));
    expect(waiting.awaitingDecision).toBe(true);
    expect(waiting.awaitingFinalize).toBe(false);

    const finalize = makeRace({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '# very long plan that must not be sent'.repeat(10),
    });
    const ready = toRemoteRaceGroup(finalize, sessionsMock({}, []));
    expect(ready.awaitingDecision).toBe(false);
    expect(ready.awaitingFinalize).toBe(true);
    expect(ready.hasFinalPlan).toBe(true);
    expect(JSON.stringify(ready)).not.toContain('very long plan');
  });

  it('工具活动/turn_end token 进入角色视图', () => {
    const g = makeRace();
    const sessions = sessionsMock(
      {
        sA: [
          msg({
            kind: 'tool_call',
            id: 't1',
            turnId: 1,
            toolCallId: 'c1',
            title: 'Bash',
            toolName: 'glob',
            toolKind: 'search',
            status: 'completed',
            createdAt: 2,
          }),
          msg({
            kind: 'turn_end',
            id: 'e1',
            turnId: 1,
            stopReason: 'completed',
            createdAt: 3,
            usage: { inputTokens: 120, outputTokens: 30 },
          }),
        ],
      },
      [meta('sA', 'running')],
    );
    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.racerA?.activity).toBe('⚙ glob');
    expect(r.roleViews.racerA?.inputTokens).toBe(120);
    expect(r.roleViews.racerA?.outputTokens).toBe(30);
  });

  it('角色卡预估费用：按角色会话主进程算价投影（仅 >0 下发，部分无价标高下限）', () => {
    // 费用只在收场后投影（done / interrupted）—— 生成期不进这条热路径。
    const g = makeRace({ stage: 'done' });
    const sessions = sessionsMock(
      {},
      [meta('sA', 'idle'), meta('sB', 'running')],
      { sA: { costUsd: 12.2 }, sB: { costUsd: 0.3, costPartial: true } },
    );
    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.racerA?.costUsd).toBeCloseTo(12.2, 6);
    // 全部回合都匹配费率 → 不是下限，展示可报确定值。
    expect(r.roleViews.racerA?.costPartial).toBeUndefined();
    expect(r.roleViews.racerB?.costUsd).toBeCloseTo(0.3, 6);
    expect(r.roleViews.racerB?.costPartial).toBe(true);
  });

  it('无费用 / 未匹配费率的角色不下发 costUsd（不把「价目未知」谎报成免费）', () => {
    const g = makeRace({ stage: 'done' });
    const sessions = sessionsMock({}, [meta('sA', 'idle'), meta('sB', 'idle')]);
    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.racerA?.costUsd).toBeUndefined();
    expect(r.roleViews.racerB?.costUsd).toBeUndefined();
    expect(r.roleViews.racerA?.costPartial).toBeUndefined();
  });

  it('赛马仍在进行时不取角色费用（收场后才投影，避开生成期热路径）', () => {
    const sessions = sessionsMock({}, [meta('sA', 'idle'), meta('sB', 'idle')], {
      sA: { costUsd: 0.8 },
      sB: { costUsd: 0.9 },
    });
    const live = toRemoteRaceGroup(makeRace({ stage: 'auditing' }), sessions);
    expect(live.roleViews.racerA?.costUsd).toBeUndefined();
    expect(live.roleViews.racerB?.costUsd).toBeUndefined();
    // 同一份会话数据：收场态（done）才投影。
    const ended = toRemoteRaceGroup(makeRace({ stage: 'done' }), sessions);
    expect(ended.roleViews.racerA?.costUsd).toBeCloseTo(0.8, 6);
  });

  it('进行中被中途叫停（interrupted）同样投影费用 —— 定格态也要能看账', () => {
    const g = makeRace({ stage: 'auditing', interrupted: true });
    const sessions = sessionsMock({}, [meta('sA', 'idle'), meta('sB', 'idle')], { sA: { costUsd: 1.25 } });
    expect(toRemoteRaceGroup(g, sessions).roleViews.racerA?.costUsd).toBeCloseTo(1.25, 6);
  });

  it('在飞工具补「…」（桌面口径；投影此前漏了该后缀）', () => {
    const g = makeRace();
    const sessions = sessionsMock(
      {
        sA: [
          msg({
            kind: 'tool_call',
            id: 't1',
            turnId: 1,
            toolCallId: 'c1',
            title: 'Bash',
            toolName: 'glob',
            toolKind: 'search',
            status: 'in_progress',
            createdAt: 2,
          }),
        ],
      },
      [meta('sA', 'running')],
    );
    expect(toRemoteRaceGroup(g, sessions).roleViews.racerA?.activity).toBe('⚙ glob…');
  });

  it('done：所有角色按冲线显示（桌面口径，不要求角色有会话）', () => {
    const g = makeRace({
      stage: 'done',
      sessions: { racerA: 'sA', racerB: 'sB', judge: 'sJ', builder: 'sBld', auditor: 'sAud' },
    });
    const r = toRemoteRaceGroup(g, sessionsMock({}, []));
    expect(r.roleViews.racerA?.finished).toBe(true);
    expect(r.roleViews.racerB?.finished).toBe(true);
    expect(r.roleViews.judge?.finished).toBe(true);
    expect(r.roleViews.builder?.finished).toBe(true);
    expect(r.roleViews.auditor?.finished).toBe(true);
    expect(r.roleViews.preJudge).toBeUndefined();
  });

  it('done 无角色会话也恒冲线（与桌面 RacePitWall 同口径；旧投影要求有会话）', () => {
    const g = makeRace({ stage: 'done', sessions: {} });
    const r = toRemoteRaceGroup(g, sessionsMock({}, []));
    expect(r.roleViews.racerA?.finished).toBe(true);
    expect(r.roleViews.builder?.finished).toBe(true);
    expect(r.roleViews.auditor?.finished).toBe(true);
  });

  it('AI 初审开启时投影 preJudge 配置与实时视图（手机端初审直播数据源）', () => {
    const g = makeRace({
      stage: 'judging',
      preJudgeMode: 'suggest',
      roles: {
        ...makeRace().roles,
        preJudge: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: { racerA: 'sA', racerB: 'sB', preJudge: 'sP' },
    });
    const sessions = sessionsMock(
      {
        sP: [
          msg({ kind: 'thinking', id: 'p1', turnId: 1, text: '正在对比方案 A/B 的取舍…', streaming: false, createdAt: 1 }),
        ],
      },
      [meta('sP', 'running')],
    );
    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roles.preJudge?.engine).toBe('codex');
    expect(r.roleViews.preJudge?.active).toBe(true);
    expect(r.roleViews.preJudge?.activity).toContain('正在对比方案');
  });

  it('AI 初审失败降级：failed=true 且 finished=false（不挂冲线旗）', () => {
    // preJudgeFailed = preJudgeSettled && !preJudgeRecommendation。失败降级与成功
    // 收场共用 preJudgeSettled，只看收场标记会把失败洗成冲线。
    // 删掉 raceProjection.roleView 里的 `failed: role === 'preJudge' && preJudgeFailed(g)`
    // → failed 为 undefined，红；删掉 raceRoleFinished 顶部的 preJudgeFailed 早退
    // → finished 变 true，红。
    const base = makeRace();
    const failed = makeRace({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: { ...base.roles, preJudge: { engine: 'codex', modelId: 'gpt-5' } },
      sessions: { racerA: 'sA', racerB: 'sB', preJudge: 'sP' },
    });
    const failedView = toRemoteRaceGroup(failed, sessionsMock({}, []));
    expect(failedView.roleViews.preJudge?.failed).toBe(true);
    expect(failedView.roleViews.preJudge?.finished).toBe(false);
    // 失败已收场：不再算「评审中」，也不再活跃。
    expect(failedView.roleViews.preJudge?.active).toBe(false);
    expect(failedView.preJudgeReviewing).toBe(false);

    // 反例（防 failed 恒真）：成功产出推荐 → failed 不下发、finished=true。
    const ok = makeRace({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      preJudgeRecommendation: { strategy: 'adoptA', summary: '选 A', detail: '# 选 A' },
      roles: { ...base.roles, preJudge: { engine: 'codex', modelId: 'gpt-5' } },
      sessions: { racerA: 'sA', racerB: 'sB', preJudge: 'sP' },
    });
    const okView = toRemoteRaceGroup(ok, sessionsMock({}, []));
    expect(okView.roleViews.preJudge?.failed).toBeUndefined();
    expect(okView.roleViews.preJudge?.finished).toBe(true);
  });

  it('preJudgeMode=designate 不投影 roles.preJudge、roleViews.preJudge，且 pitRoles 不含 preJudge', () => {
    const g = makeRace({
      stage: 'judging',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
      sessions: { racerA: 'sA', racerB: 'sB', judge: 'sJ' },
    });
    const r = toRemoteRaceGroup(g, sessionsMock({}, [meta('sJ', 'running')]));
    expect(r.roles.preJudge).toBeUndefined();
    expect(r.roleViews.preJudge).toBeUndefined();
    expect(r.viewModel?.roles.preJudge).toBeUndefined();
    expect(r.viewModel?.roleViews.preJudge).toBeUndefined();
    expect(r.viewModel?.pitRoles).not.toContain('preJudge');
    expect(r.viewModel?.availableRoles).not.toContain('preJudge');
  });

  it('active 的 false 位：planning 阶段裁判不活跃、building 阶段审计员不活跃', () => {
    // 防「active 判据放宽」：把 planning 分支写成 return true，或把 building 分支
    // 照抄 repairing 的 `builder || auditor`，都会让这两条 false 断言当场红。
    const planning = toRemoteRaceGroup(makeRace({ stage: 'planning' }), sessionsMock({}, []));
    expect(planning.roleViews.racerA?.active).toBe(true);
    expect(planning.roleViews.judge?.active).toBe(false);

    const building = toRemoteRaceGroup(makeRace({ stage: 'building' }), sessionsMock({}, []));
    expect(building.roleViews.builder?.active).toBe(true);
    expect(building.roleViews.auditor?.active).toBe(false);
  });

  it('repairing：执行者活跃、审计员进入等待复审（active=false, finished=false），不因历史 FAIL 假冲线或误报已停止', () => {
    const g = makeRace({
      stage: 'repairing',
      repairRound: 1,
      audit: { passed: false, issues: ['x'] },
      sessions: { builder: 'sBld', auditor: 'sAud' },
    });
    const r = toRemoteRaceGroup(g, sessionsMock({}, [meta('sBld', 'running'), meta('sAud', 'idle')]));
    expect(r.roleViews.builder?.active).toBe(true);
    expect(r.roleViews.builder?.finished).toBe(false);
    expect(r.roleViews.auditor?.active).toBe(false);
    expect(r.roleViews.auditor?.finished).toBe(false);
  });

  it('二次审计（stage=auditing, repairRound=1, 保留旧 FAIL audit）：auditor finished=false 且 active=true，继续实时计时', () => {
    const now = Date.now();
    const g = makeRace({
      stage: 'auditing',
      repairRound: 1,
      audit: { passed: false, issues: ['历史问题'], body: '# 一审报告' },
      sessions: { builder: 'sBld', auditor: 'sAud' },
      stats: {
        auditing: { durationMs: 874_000, inputTokens: 100, outputTokens: 20, roleDurations: { auditor: 874_000 } },
      },
      stageAt: now - 54_000,
      roleAt: { auditor: now - 54_000 },
    });
    const sessions = {
      ...sessionsMock({}, [meta('sBld', 'idle'), meta('sAud', 'running')]),
      turnElapsedFor: (sid: string) => (sid === 'sAud' ? { id: 'sAud:2', ms: 54_000 } : undefined),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.builder?.finished).toBe(true);
    expect(r.roleViews.builder?.active).toBe(false);
    expect(r.roleViews.auditor?.finished).toBe(false);
    expect(r.roleViews.auditor?.active).toBe(true);
    expect(r.roleViews.auditor?.turnElapsedMs).toBeGreaterThanOrEqual(53_000);
    expect(r.roleViews.auditor?.stageRoleDurationMs).toBeGreaterThanOrEqual(927_000);
  });

  it('preparingRoles 在健康 auditing 下投影 roleViews.auditor.preparing=true；打断与 done 终态不投影', () => {
    const sessions = sessionsMock({}, [meta('sBld', 'idle'), meta('sAud', 'idle')]);
    const livePrep = toRemoteRaceGroup(
      makeRace({
        stage: 'auditing',
        repairRound: 1,
        preparingRoles: ['auditor'],
        sessions: { builder: 'sBld', auditor: 'sAud' },
      }),
      sessions,
    );
    expect(livePrep.roleViews.auditor?.preparing).toBe(true);
    expect(livePrep.roleViews.builder?.preparing).toBeUndefined();

    const interruptedPrep = toRemoteRaceGroup(
      makeRace({
        stage: 'auditing',
        repairRound: 1,
        interrupted: true,
        preparingRoles: ['auditor'],
        sessions: { builder: 'sBld', auditor: 'sAud' },
      }),
      sessions,
    );
    expect(interruptedPrep.roleViews.auditor?.preparing).toBeUndefined();

    const donePrep = toRemoteRaceGroup(
      makeRace({
        stage: 'done',
        preparingRoles: ['auditor'],
        sessions: { builder: 'sBld', auditor: 'sAud' },
      }),
      sessions,
    );
    expect(donePrep.roleViews.auditor?.preparing).toBeUndefined();
  });

  it('forkSeedCount 后的角色产出才进入活动与 token，交接回执原样投影', () => {
    const receipt = { channel: 'text' as const, turns: 2, seedCount: 2, chars: 100, droppedToolOutputs: 3 };
    const roleMeta = { ...meta('sA', 'running'), forkSeedCount: 2, raceHandoverReceipt: receipt };
    const sessions = sessionsMock({
      sA: [
        msg({ kind: 'text', id: 'host', turnId: 1, text: 'HOST_MUST_HIDE', streaming: false, createdAt: 1 }),
        msg({ kind: 'turn_end', id: 'host-end', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 999, outputTokens: 999 }, createdAt: 2 }),
        msg({ kind: 'text', id: 'new', turnId: 2, text: '角色新产出', streaming: false, createdAt: 3 }),
        msg({ kind: 'turn_end', id: 'new-end', turnId: 2, stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 7 }, createdAt: 4 }),
      ],
    }, [roleMeta]);
    const view = toRemoteRaceGroup(makeRace(), sessions).roleViews.racerA;
    expect(view?.activity).toBe('角色新产出');
    expect(view?.inputTokens).toBe(5);
    expect(view?.outputTokens).toBe(7);
    expect(view?.contextHandover).toEqual(receipt);
  });

  it('buildRaceContextSeed：仅用户原话按条目序列化（助手正文不进，超限按条目截断）', () => {
    const seed = buildRaceContextSeed([
      msg({ kind: 'user', id: 'u1', turnId: 1, text: '任务是什么', createdAt: 1 }),
      msg({ kind: 'text', id: 'a1', turnId: 1, text: '我来做', streaming: false, createdAt: 2 }),
      msg({ kind: 'thinking', id: 't1', turnId: 1, text: '略过思考', streaming: false, createdAt: 3 }),
      msg({ kind: 'user', id: 'u2', turnId: 1, text: '不要动 X 模块', createdAt: 4 }),
    ]);
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 任务是什么');
    expect(seed).toContain('2. 不要动 X 模块');
    expect(seed).not.toContain('我来做');
    expect(seed).not.toContain('略过思考');

    // 超限：按条目边界截断（绝不尾部截断丢掉早期约束）。
    const long = buildRaceContextSeed([
      msg({ kind: 'user', id: 'u3', turnId: 1, text: 'y'.repeat(9000), createdAt: 1 }),
      msg({ kind: 'user', id: 'u4', turnId: 1, text: 'z'.repeat(9000), createdAt: 2 }),
    ]);
    expect(long).toContain('y'.repeat(100));
    expect(long).not.toContain('z'.repeat(100));
    expect(long).toContain('已省略');
  });
});

describe('raceProjection · claude 别名映射投影', () => {
  it('角色里有 claude 时下发 modelLabels（别名槽位 → 真实模型名）', () => {
    const g = makeRace({
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'claude', modelId: 'sonnet' },
        judge: { engine: 'claude', modelId: 'sonnet' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'claude', modelId: 'sonnet' },
      },
    });
    const r = toRemoteRaceGroup(g, sessionsMock({}, []));
    // 只带被转接的槽位（opus 未映射不出条目），手机端据此把 sonnet 显示成
    // deepseek-v4-pro —— 少了这份投影手机只能显示裸别名。
    expect(r.modelLabels).toEqual({ sonnet: 'deepseek-v4-pro' });
    // 下发值仍是别名槽位（展示专用，绝不参与路由）。
    expect(r.roles.racerB?.modelId).toBe('sonnet');
  });

  it('角色里没有 claude 时不投影 modelLabels（不白读盘）', () => {
    const r = toRemoteRaceGroup(makeRace(), sessionsMock({}, []));
    expect(r.modelLabels).toBeUndefined();
  });
});

describe('raceProjection · activeAt（手机端家族冒泡信号）', () => {
  it('取各角色会话 updatedAt 最大值：builder 在跑把宿主家族时间顶起', () => {
    // 场景回归：角色会话不进手机端 session.list，宿主自身 updatedAt 不随角色
    // 回合刷新（实测宿主 09:48、builder 11:25，宿主因此沉底）。activeAt 是
    // 手机端补全「角色 -> 宿主」家族边的唯一数据源。
    const g = makeRace({ sessions: { racerA: 'sA', racerB: 'sB', builder: 'sBuild' } });
    const sessions = sessionsMock({}, [
      { ...meta('sA', 'idle'), updatedAt: 500 },
      { ...meta('sB', 'idle'), updatedAt: 900 },
      { ...meta('sBuild', 'running'), updatedAt: 1200 },
    ]);
    expect(toRemoteRaceGroup(g, sessions).activeAt).toBe(1200);
  });

  it('角色会话不在册 / 无角色会话时不伪造活动时间（缺省不下发）', () => {
    const g = makeRace({ sessions: { racerA: 'ghost' } });
    expect(toRemoteRaceGroup(g, sessionsMock({}, [])).activeAt).toBeUndefined();
    expect(toRemoteRaceGroup(makeRace({ sessions: {} }), sessionsMock({}, [])).activeAt).toBeUndefined();
  });
});

describe('raceProjection · backgroundPending（后台挂起等 drain）', () => {
  it('idle 会话处于 bgDrainSessions / awaitingBgDrain / 后台计数 / 活跃台账时投影 backgroundPending=true', () => {
    const gDrain = makeRace({ stage: 'building', sessions: { builder: 'sBuild' }, bgDrainSessions: ['sBuild'] });
    const gPlain = makeRace({ stage: 'building', sessions: { builder: 'sBuild' } });
    const idleMeta = [meta('sBuild', 'idle')];

    expect(toRemoteRaceGroup(gDrain, sessionsMock({}, idleMeta)).roleViews.builder?.backgroundPending).toBe(true);
    expect(
      toRemoteRaceGroup(gPlain, sessionsMock({}, idleMeta), (sid) => sid === 'sBuild').roleViews.builder?.backgroundPending,
    ).toBe(true);

    const sessionsWithCounts = {
      ...sessionsMock({}, idleMeta),
      remoteBackgroundCounts: (sid: string) => (sid === 'sBuild' ? { alive: 1, pending: 0 } : { alive: 0, pending: 0 }),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];
    expect(toRemoteRaceGroup(gPlain, sessionsWithCounts).roleViews.builder?.backgroundPending).toBe(true);

    const sessionsWithTask = {
      ...sessionsMock({}, idleMeta),
      backgroundTasksSnapshot: (sid: string) =>
        sid === 'sBuild'
          ? { sessionId: sid, tasks: [{ status: 'running' }], updatedAt: 1 }
          : { sessionId: sid, tasks: [], updatedAt: 1 },
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];
    expect(toRemoteRaceGroup(gPlain, sessionsWithTask).roleViews.builder?.backgroundPending).toBe(true);
  });

  it('无后台工作或处于 interrupted / done 终态时不投影 backgroundPending', () => {
    const sessions = {
      ...sessionsMock({}, [meta('sBuild', 'idle')]),
      remoteBackgroundCounts: () => ({ alive: 1, pending: 1 }),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    expect(
      toRemoteRaceGroup(makeRace({ stage: 'building', sessions: { builder: 'sBuild' } }), sessionsMock({}, [meta('sBuild', 'idle')]))
        .roleViews.builder?.backgroundPending,
    ).toBeUndefined();
    expect(
      toRemoteRaceGroup(makeRace({ stage: 'building', interrupted: true, bgDrainSessions: ['sBuild'], sessions: { builder: 'sBuild' } }), sessions)
        .roleViews.builder?.backgroundPending,
    ).toBeUndefined();
    expect(
      toRemoteRaceGroup(makeRace({ stage: 'done', bgDrainSessions: ['sBuild'], sessions: { builder: 'sBuild' } }), sessions)
        .roleViews.builder?.backgroundPending,
    ).toBeUndefined();
  });
});

describe('raceProjection · 角色与阶段单调计时投影', () => {
  it('活跃角色投影 TurnClock 的 turnElapsedMs/turnClockId 及累加 stageRoleDurationMs', () => {
    const g = makeRace({
      stage: 'building',
      sessions: { builder: 'sBuild', racerA: 'sA' },
      stats: {
        building: {
          durationMs: 90_000,
          inputTokens: 100,
          outputTokens: 50,
          roleDurations: { builder: 90_000 },
        },
      },
      stageAt: Date.now() - 12_000,
    });
    const sessions = {
      ...sessionsMock({}, [meta('sBuild', 'running'), meta('sA', 'idle')]),
      turnElapsedFor: (sid: string) => (sid === 'sBuild' ? { id: 'sBuild:2', ms: 12_500 } : undefined),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.builder?.turnElapsedMs).toBe(12_500);
    expect(r.roleViews.builder?.turnClockId).toBe('sBuild:2');
    expect(r.roleViews.builder?.stageRoleDurationMs).toBe(102_500);
    expect(r.stageClockId).toBe(`${g.id}:building`);
    expect(r.stageElapsedMs).toBeGreaterThanOrEqual(101_900);
    expect(r.stageElapsedMs).toBeLessThan(105_000);
  });

  it('停表或非活跃阶段（done/interrupted）不外发 live turnElapsedMs，保留本阶段已落账时长', () => {
    const g = makeRace({
      stage: 'building',
      interrupted: true,
      sessions: { builder: 'sBuild' },
      stats: {
        building: {
          durationMs: 45_000,
          inputTokens: 10,
          outputTokens: 5,
          roleDurations: { builder: 45_000 },
        },
      },
      stageAt: Date.now() - 8_000,
    });
    const sessions = {
      ...sessionsMock({}, [meta('sBuild', 'idle')]),
      turnElapsedFor: () => ({ id: 'sBuild:1', ms: 8_000 }),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const r = toRemoteRaceGroup(g, sessions);
    expect(r.roleViews.builder?.turnElapsedMs).toBeUndefined();
    expect(r.roleViews.builder?.turnClockId).toBeUndefined();
    expect(r.roleViews.builder?.stageRoleDurationMs).toBe(45_000);
    // interrupted 停表，stageElapsedMs 只保留已结算值
    expect(r.stageElapsedMs).toBe(45_000);
  });

  it('★ 后台挂起等 drain（session idle + TurnClock 已清空）与自起接续回合期间，优先按 g.roleAt 持续投影角色级用时（不丢表、不归零）', () => {
    const now = Date.now();
    // 复现真实故障：交叉反驳已跑 16m42s（1_002_000ms），选手 A（antigravity）前台子回合先收尾
    // 进入 bgDrainSessions（session.status='idle'，TurnClock 已清空返回 undefined），
    // 选手 B（claude）仍在单回合运行中。两名选手都必须持续投影 16m42s 耗时。
    const gDrain = makeRace({
      stage: 'rebuttal',
      sessions: { racerA: 'sA', racerB: 'sB' },
      bgDrainSessions: ['sA'],
      stageAt: now - 1_002_000,
      roleAt: { racerA: now - 1_002_000, racerB: now - 1_002_000 },
    });
    const sessionsDrain = {
      ...sessionsMock({}, [meta('sA', 'idle'), meta('sB', 'running')]),
      turnElapsedFor: (sid: string) => (sid === 'sB' ? { id: 'sB:1', ms: 1_002_000 } : undefined),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const rDrain = toRemoteRaceGroup(gDrain, sessionsDrain);
    expect(rDrain.roleViews.racerA?.backgroundPending).toBe(true);
    expect(rDrain.roleViews.racerA?.stageRoleDurationMs).toBeGreaterThanOrEqual(1_002_000);
    expect(rDrain.roleViews.racerA?.stageRoleDurationMs).toBeLessThan(1_005_000);
    expect(rDrain.roleViews.racerA?.turnElapsedMs).toBeGreaterThanOrEqual(1_002_000);
    expect(rDrain.roleViews.racerA?.turnClockId).toContain('racerA:');
    expect(rDrain.roleViews.racerB?.stageRoleDurationMs).toBeGreaterThanOrEqual(1_002_000);

    // 子代理回传后自起接续第 2 子回合：TurnClock 从 5s 重新盖章，而 runTurn 尚未落账 roleDurations；
    // 投影必须保持 roleAt 整轮时长（~10m05s），绝不能跌回 5s。
    const gCont = makeRace({
      stage: 'rebuttal',
      sessions: { racerA: 'sA', racerB: 'sB' },
      stageAt: now - 605_000,
      roleAt: { racerA: now - 605_000, racerB: now - 605_000 },
    });
    const sessionsCont = {
      ...sessionsMock({}, [meta('sA', 'running'), meta('sB', 'running')]),
      turnElapsedFor: (sid: string) =>
        sid === 'sA' ? { id: 'sA:cont-2', ms: 5_000 } : { id: 'sB:1', ms: 605_000 },
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const rCont = toRemoteRaceGroup(gCont, sessionsCont);
    expect(rCont.roleViews.racerA?.stageRoleDurationMs).toBeGreaterThanOrEqual(605_000);
  });

  it('interrupted=true 但会话真实在飞（running）：保留 live turnElapsedMs，且跳过热路径 sessionUsageCost', () => {
    const costSpy = vi.fn(() => ({ costUsd: 9.9, costPartial: false }));
    const g = makeRace({
      stage: 'building',
      interrupted: true,
      sessions: { builder: 'sBuild' },
      stats: {
        building: { durationMs: 30_000, inputTokens: 100, outputTokens: 20, roleDurations: { builder: 30_000 } },
      },
    });
    const sessions = {
      ...sessionsMock({}, [meta('sBuild', 'running')]),
      sessionUsageCost: costSpy,
      turnElapsedFor: (sid: string) => (sid === 'sBuild' ? { id: 'sBuild:5', ms: 4_200 } : undefined),
    } as unknown as Parameters<typeof toRemoteRaceGroup>[1];

    const r = toRemoteRaceGroup(g, sessions);
    expect(costSpy).not.toHaveBeenCalled();
    expect(r.roleViews.builder?.turnElapsedMs).toBe(4_200);
    expect(r.roleViews.builder?.turnClockId).toBe('sBuild:5');
    expect(r.roleViews.builder?.stageRoleDurationMs).toBe(34_200);
  });
});

describe('raceProjection · 角色消息摘要缓存（防 race.list 轮询重复读盘）', () => {
  it('stamp 未变（含淘汰后从 resident 退回磁盘 mtime:size 的双签名）不重调 getMessages；stamp/forkSeedCount 变化才失效', () => {
    clearRaceProjectionCacheForTest();
    let stamp = '1000:4096';
    let forkSeedCount: number | undefined = 2;
    let msgs: UnifiedMessage[] = [
      msg({ kind: 'text', id: 'h1', turnId: 1, text: 'HOST', streaming: false, createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 99, outputTokens: 9 }, createdAt: 2 }),
      msg({ kind: 'text', id: 'm1', turnId: 2, text: '初版方案中', streaming: false, createdAt: 3 }),
      msg({ kind: 'turn_end', id: 'e2', turnId: 2, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 20 }, createdAt: 4 }),
    ];
    const getMessagesSpy = vi.fn(() => {
      // 模拟 getMessages 触发 MessageStore 驻留加载，签名从磁盘 stamp 切为 resident r0
      if (stamp === '1000:4096') stamp = 'r0';
      return msgs;
    });
    const g = makeRace({ stage: 'done', sessions: { racerA: 's-cache-1' } });
    const sessions = {
      list: () => [{ ...meta('s-cache-1', 'idle'), forkSeedCount }],
      metaOf: () => ({ ...meta('s-cache-1', 'idle'), forkSeedCount }),
      messageStampForRemote: () => stamp,
      getMessages: getMessagesSpy,
      sessionUsageCost: () => ({ costUsd: 0, costPartial: false }),
    } as unknown as SessionManager;

    try {
      // 第 1 次（miss）：读一次盘，缓存记住 stampA='1000:4096' 与 stampB='r0'
      const first = toRemoteRaceGroup(g, sessions);
      expect(getMessagesSpy).toHaveBeenCalledTimes(1);
      expect(first.roleViews.racerA?.activity).toBe('初版方案中');
      expect(first.roleViews.racerA?.inputTokens).toBe(10);
      expect(first.roleViews.racerA?.outputTokens).toBe(20);

      // 第 2 次（resident 'r0' 命中）：零读盘
      const second = toRemoteRaceGroup(g, sessions);
      expect(getMessagesSpy).toHaveBeenCalledTimes(1);
      expect(second.roleViews.racerA?.activity).toBe('初版方案中');

      // 第 3 次（模拟被 MessageStore 淘汰回磁盘，stamp 退回 '1000:4096'）：仍命中 stampA，零读盘！
      stamp = '1000:4096';
      const third = toRemoteRaceGroup(g, sessions);
      expect(getMessagesSpy).toHaveBeenCalledTimes(1);
      expect(third.roleViews.racerA?.inputTokens).toBe(10);

      // 第 4 次（新消息写入，stamp -> 'r1'）：立即失效重算
      msgs = [
        ...msgs,
        msg({ kind: 'text', id: 'm2', turnId: 3, text: '补充优化', streaming: false, createdAt: 5 }),
        msg({ kind: 'turn_end', id: 'e3', turnId: 3, stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 40 }, createdAt: 6 }),
      ];
      stamp = 'r1';
      const fourth = toRemoteRaceGroup(g, sessions);
      expect(getMessagesSpy).toHaveBeenCalledTimes(2);
      expect(fourth.roleViews.racerA?.activity).toBe('补充优化');
      expect(fourth.roleViews.racerA?.inputTokens).toBe(40);
      expect(fourth.roleViews.racerA?.outputTokens).toBe(60);

      // 第 5 次（forkSeedCount 变化）：立即失效重算
      forkSeedCount = 0;
      const fifth = toRemoteRaceGroup(g, sessions);
      expect(getMessagesSpy).toHaveBeenCalledTimes(3);
      expect(fifth.roleViews.racerA?.inputTokens).toBe(139);
    } finally {
      clearRaceProjectionCacheForTest();
    }
  });
});
