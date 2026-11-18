// @vitest-environment jsdom
/**
 * RaceStatusPill 纯函数测试：
 * - 归属过滤（宿主会话 / 角色会话）、done/config 跳过、updatedAt 排序
 * - 色调/标题/操作键优先级：error > interrupted > 待决策/待定稿 > running
 * - 成员 chip 状态：运行 / 冲线 / 等待 / 停止
 * - 活动行：当前阶段角色中取最新一条非 turn_end 消息
 */

import { describe, expect, it } from 'vitest';

import type { RaceGroup, RaceRole } from '@shared/race';
import type { SessionMeta, UnifiedMessage } from '@shared/types';

import {
  activeComposerRace,
  pillActionKeyForRace,
  pillActivityForRace,
  pillMemberStatus,
  pillShortActionKeyForRace,
  pillTitleKeyForRace,
  pillToneForRace,
  racesForComposer,
  getRaceArtifactEntries,
} from './RaceStatusPill';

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

function makeMeta(status: SessionMeta['status']): SessionMeta {
  return {
    id: 'sA',
    engine: 'codex',
    title: 'A',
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

describe('RaceStatusPill · 归属过滤', () => {
  it('宿主会话与任一角色会话都归属对应会话，按 updatedAt 降序', () => {
    const a = makeRace({ id: 'a', parentSessionId: 'host', updatedAt: 3 });
    const b = makeRace({ id: 'b', sessions: { racerA: 'role-session' }, updatedAt: 9 });
    expect(racesForComposer([a, b], 'host').map((r) => r.id)).toEqual(['a']);
    expect(racesForComposer([a, b], 'role-session').map((r) => r.id)).toEqual(['b']);
    const newest = makeRace({ id: 'newest', parentSessionId: 'host', updatedAt: 10 });
    expect(racesForComposer([a, newest], 'host').map((r) => r.id)).toEqual(['newest', 'a']);
  });

  it('activeComposerRace 跳过 done/config，返回最近未完成赛马', () => {
    const done = makeRace({ id: 'done', parentSessionId: 'host', stage: 'done', updatedAt: 99 });
    const config = makeRace({ id: 'config', parentSessionId: 'host', stage: 'config', updatedAt: 88 });
    const running = makeRace({ id: 'running', parentSessionId: 'host', stage: 'building', updatedAt: 77 });
    expect(activeComposerRace([done, config, running], 'host')?.id).toBe('running');
  });

  it('未完成优先；无未完成时回落到「需要人工处理的终态」（修复预算耗尽未交付）', () => {
    // 2026-09-26 语义变更：终态未交付此前从对话页彻底消失（桌面 pill 静默），
    // 而手机端同时提示「需要处理」—— 同一事实两端相反。现在桌面也浮现它。
    const undelivered = makeRace({
      id: 'undelivered',
      parentSessionId: 'host',
      stage: 'done',
      delivered: false,
      outcome: 'undelivered',
      updatedAt: 99,
    });
    expect(activeComposerRace([undelivered], 'host')?.id).toBe('undelivered');
    // 有未完成场次时仍以未完成为准（不抢现场）。
    const running = makeRace({ id: 'running', parentSessionId: 'host', stage: 'building', updatedAt: 50 });
    expect(activeComposerRace([undelivered, running], 'host')?.id).toBe('running');
  });

  it('用户中止（aborted）无方案终态不浮现；完赛且持有方案时保留供审阅与引用', () => {
    const aborted = makeRace({
      id: 'aborted',
      parentSessionId: 'host',
      stage: 'done',
      delivered: false,
      outcome: 'aborted',
      updatedAt: 99,
    });
    expect(activeComposerRace([aborted], 'host')).toBeUndefined();

    const deliveredWithPlan = makeRace({
      id: 'delivered',
      parentSessionId: 'host',
      stage: 'done',
      delivered: true,
      finalPlan: '# 最终方案',
      finalPlanVersion: 1,
      outcome: 'delivered',
      updatedAt: 98,
    });
    expect(activeComposerRace([aborted, deliveredWithPlan], 'host')?.id).toBe('delivered');
  });

  it('终态未交付的色调/标题/动作走「待处理 + 放行」档', () => {
    const r = makeRace({ stage: 'done', delivered: false, outcome: 'undelivered' });
    expect(pillToneForRace(r, undefined)).toBe('attention');
    expect(pillTitleKeyForRace(r, undefined)).toBe('raceStatusUndelivered');
    expect(pillActionKeyForRace(r, 'attention')).toBe('raceStatusActionRelease');
    expect(pillShortActionKeyForRace(r, 'attention')).toBe('raceStatusGoRelease');
  });

  it('完赛且正常交付走 done 档色调与轻量打开动作（无金色短按钮）', () => {
    const r = makeRace({ stage: 'done', delivered: true, finalPlan: '# 最终方案', finalPlanVersion: 1 });
    expect(pillToneForRace(r, undefined)).toBe('done');
    expect(pillTitleKeyForRace(r, undefined)).toBe('raceStatusDone');
    expect(pillActionKeyForRace(r, 'done')).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(r, 'done')).toBeUndefined();
  });

  it('getRaceArtifactEntries 正确提取所有阶段产物', () => {
    const r = makeRace({
      finalPlan: '# 方案',
      finalPlanVersion: 2,
      artifacts: { planA: '# A', planC: '# C', rebuttalA: '# Reb A', rebuttalB: '# Reb B', rebuttalC: '# Reb C' },
      audit: { passed: true, issues: ['No issues'], body: '# Audit body' },
      roles: { ...makeRace().roles, racerA: { engine: 'codex', modelId: 'gpt-4o' }, racerC: { engine: 'kimi', modelId: 'k3' } },
    });
    const entries = getRaceArtifactEntries(r, (k) => k);
    expect(entries.map((e) => e.kind)).toEqual(['finalPlan', 'planA', 'planC', 'rebuttalA', 'rebuttalB', 'rebuttalC', 'audit']);
    expect(entries[0]?.title).toContain('v2');
  });

  it('audit 正文为空串时回落 issues 列表', () => {
    const r = makeRace({ audit: { passed: false, issues: ['问题一', '问题二'], body: '' } });
    const entries = getRaceArtifactEntries(r, (k) => k);
    const audit = entries.find((e) => e.kind === 'audit');
    expect(audit?.text).toBe('- 问题一\n\n- 问题二');
  });
});

describe('RaceStatusPill · 色调/标题/操作', () => {
  it('error 优先级最高', () => {
    const race = makeRace({ stage: 'planning' });
    expect(pillToneForRace(race, 'boom')).toBe('error');
    expect(pillTitleKeyForRace(race, 'boom')).toBe('raceStatusError');
    expect(pillActionKeyForRace(race, 'error')).toBe('raceStatusActionError');
    expect(pillShortActionKeyForRace(race, 'error')).toBe('raceStatusGoError');
  });

  it('interrupted 优先于待决策', () => {
    const race = makeRace({ stage: 'judging', interrupted: true });
    expect(pillToneForRace(race, undefined)).toBe('attention');
    expect(pillTitleKeyForRace(race, undefined)).toBe('raceStatusInterrupted');
    expect(pillActionKeyForRace(race, 'attention')).toBe('raceStatusActionResume');
    expect(pillShortActionKeyForRace(race, 'attention')).toBe('raceStatusGoResume');
  });

  it('judging 未采纳 = 待决策；已有 finalPlan 未交付 = 待定稿', () => {
    const decision = makeRace({ stage: 'judging' });
    expect(pillTitleKeyForRace(decision, undefined)).toBe('raceStatusDecision');
    expect(pillActionKeyForRace(decision, 'attention')).toBe('raceStatusActionDecision');
    expect(pillShortActionKeyForRace(decision, 'attention')).toBe('raceStatusGoDecision');
    const finalize = makeRace({ stage: 'judging', finalPlan: '# plan', adopt: { strategy: 'adoptA' } });
    expect(pillTitleKeyForRace(finalize, undefined)).toBe('raceStatusFinalize');
    expect(pillActionKeyForRace(finalize, 'attention')).toBe('raceStatusActionFinalize');
    expect(pillShortActionKeyForRace(finalize, 'attention')).toBe('raceStatusGoFinalize');
  });

  it('普通运行态', () => {
    const race = makeRace({ stage: 'rebuttal' });
    expect(pillToneForRace(race, undefined)).toBe('running');
    expect(pillTitleKeyForRace(race, undefined)).toBe('raceStatusRunning');
    expect(pillActionKeyForRace(race, 'running')).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(race, 'running')).toBeUndefined();
  });

  it('用户中止（aborted）不显示「待处理」：走 done 档且无金色短按钮', () => {
    // 中止与「修复预算耗尽」在 delivered 上不可区分（同为 false），判据必须走
    // raceOutcome 单一真源，否则自己停的场次会被提示「需要处理」。
    const race = makeRace({ stage: 'done', delivered: false, outcome: 'aborted' });
    expect(pillToneForRace(race, undefined)).toBe('done');
    expect(pillTitleKeyForRace(race, undefined)).toBe('raceStatusDone');
    expect(pillActionKeyForRace(race, 'done')).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(race, 'done')).toBeUndefined();
  });
});

describe('RaceStatusPill · pillMemberStatus', () => {
  it('产物已落盘 = finished；无会话 = waiting；运行态 = running；idle 无产物 = stopped', () => {
    const running = makeRace({ stage: 'planning', artifacts: { planA: '# A' } });
    expect(pillMemberStatus(running, 'racerA' as RaceRole, makeMeta('running'), 'sA')).toBe('finished');

    const waiting = makeRace({ stage: 'judging', adopt: { strategy: 'adoptA' } });
    expect(pillMemberStatus(waiting, 'judge', undefined, undefined)).toBe('waiting');

    const active = makeRace({ stage: 'planning' });
    expect(pillMemberStatus(active, 'racerA', makeMeta('running'), 'sA')).toBe('running');
    expect(pillMemberStatus(active, 'racerA', makeMeta('idle'), 'sA')).toBe('stopped');
  });

  it('interrupted 时未水合/重启已关闭/空闲收敛为 stopped；本进程真在飞（running）保持 running', () => {
    const race = makeRace({ stage: 'planning', interrupted: true });
    expect(pillMemberStatus(race, 'racerA', undefined, 'sA')).toBe('stopped');
    expect(pillMemberStatus(race, 'racerA', makeMeta('closed'), 'sA')).toBe('stopped');
    expect(pillMemberStatus(race, 'racerA', makeMeta('idle'), 'sA')).toBe('stopped');
    expect(pillMemberStatus(race, 'racerA', makeMeta('running'), 'sA')).toBe('running');
  });

  it('初审降级（failed）→ stopped：不得显示为等待中（与泳道 RacePitWall 同口径）', () => {
    // 桌面此前缺 failed 分支：初审降级后 raceRoleActive 已判 false，旧实现落到
    // waiting，而泳道显示 stopped —— 同一条事实 rail 与泳道结论相反。
    const race = makeRace({ stage: 'judging', preJudgeMode: 'suggest', preJudgeSettled: true });
    expect(pillMemberStatus(race, 'preJudge' as RaceRole, makeMeta('running'), 'sPre')).toBe('stopped');
  });

  it('会话表尚未收录（meta 缺省）时按忙处理，防闪「已停止」', () => {
    const race = makeRace({ stage: 'planning' });
    expect(pillMemberStatus(race, 'racerA', undefined, 'sA')).toBe('running');
  });

  it('★ 后台挂起等 drain（idle + backgroundPending=true）→ 保持 running，不误报「已停止」', () => {
    const race = makeRace({ stage: 'planning' });
    expect(pillMemberStatus(race, 'racerA', makeMeta('idle'), 'sA', true)).toBe('running');
    // error / closed 优先级高于后台挂起（故障与关闭不得被后台挂起掩盖）。
    expect(pillMemberStatus(race, 'racerA', makeMeta('error'), 'sA', true)).toBe('stopped');
    expect(pillMemberStatus(race, 'racerA', makeMeta('closed'), 'sA', true)).toBe('stopped');
  });
});

describe('RaceStatusPill · pillActivityForRace', () => {
  it('取当前阶段所有角色中最新一条非 turn_end 消息的活动摘要', () => {
    const race = makeRace({
      stage: 'planning',
      sessions: { racerA: 'sA', racerB: 'sB' },
    });
    const ui = {
      sA: {
        messages: [
          msg({ kind: 'text', id: 'a1', turnId: 1, text: 'A 正在读文件', streaming: false, createdAt: 10 }),
        ],
      },
      sB: {
        messages: [
          msg({ kind: 'tool_call', id: 'b1', turnId: 1, toolCallId: 'c1', title: 'Bash', toolName: 'glob', toolKind: 'search', status: 'completed', createdAt: 11 }),
        ],
      },
    } as Record<string, { messages?: UnifiedMessage[] } | undefined>;
    expect(pillActivityForRace(race, ['racerA', 'racerB'] as RaceRole[], ui, [{ id: 'sA' }, { id: 'sB' }])).toBe('⚙ glob');
  });

  it('继承宿主正文不进入成员活动，切片逻辑与生产成员行共用', () => {
    const race = makeRace({ stage: 'planning', sessions: { racerA: 'sA' } });
    const inherited = [
      msg({ kind: 'text', id: 'host', turnId: 1, text: 'HOST_MUST_HIDE', streaming: false, createdAt: 20 }),
    ];
    expect(pillActivityForRace(race, ['racerA'] as RaceRole[], { sA: { messages: inherited } }, [{ id: 'sA', forkSeedCount: 1 }])).toBeNull();
    const withNew = [...inherited, msg({ kind: 'text', id: 'new', turnId: 2, text: '角色新活动', streaming: false, createdAt: 10 })];
    expect(pillActivityForRace(race, ['racerA'] as RaceRole[], { sA: { messages: withNew } }, [{ id: 'sA', forkSeedCount: 1 }])).toBe('角色新活动');
  });

  it('无消息返回 null', () => {
    const race = makeRace({ stage: 'planning', sessions: {} });
    expect(pillActivityForRace(race, ['racerA', 'racerB'] as RaceRole[], {})).toBeNull();
  });
});
