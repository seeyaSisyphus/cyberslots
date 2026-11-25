// @vitest-environment jsdom
/**
 * RacePitWall 纯函数行为测试：
 * - 各阶段态势条角色集合（含 C 选手、preJudge 显隐、done 收束摘要）
 * - 角色工作态/产物完成判定（等待 vs 运行、回看执行 vs live 修复回环）
 * - 最新活动摘要（tool 优先于 text/thinking/user，忽略 turn_end）
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import {
  preJudgeVisible,
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleFinished,
} from '@shared/raceRoleState';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { UnifiedMessage } from '@shared/types';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
} from '../../../../../test/raceViewModelFixture';

import RacePitWall from './RacePitWall';
import { useChatStore } from '../../store/chatStore';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'build a thing',
    cwd: 'C:/work',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'opencode', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
      preJudge: { engine: 'kimi', modelId: 'k3' },
    },
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeRaceVm(
  overrides: Partial<RaceGroup> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel {
  return makeTestRaceViewModel(
    {
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        racerC: { engine: 'opencode', modelId: 'sonnet' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
        preJudge: { engine: 'kimi', modelId: 'k3' },
      },
      ...overrides,
    },
    {},
    options,
  );
}

describe('RacePitWall · racePitRolesForStage', () => {
  it('planning 只展示未剔除的选手', () => {
    const race = makeRace();
    expect(racePitRolesForStage(race, 'planning')).toEqual(['racerA', 'racerB', 'racerC']);
    const eliminated = makeRace({ eliminated: ['racerB'] });
    expect(racePitRolesForStage(eliminated, 'planning')).toEqual(['racerA', 'racerC']);
  });

  it('judging：AI 初审开启时先展示 preJudge + judge；关闭或 designate 时只有 judge', () => {
    expect(racePitRolesForStage(makeRace({ stage: 'judging', preJudgeMode: 'suggest' }), 'judging')).toEqual([
      'preJudge',
      'judge',
    ]);
    expect(racePitRolesForStage(makeRace({ stage: 'judging', preJudgeMode: 'off' }), 'judging')).toEqual(['judge']);
    expect(racePitRolesForStage(makeRace({ stage: 'judging', preJudgeMode: 'designate' }), 'judging')).toEqual([
      'judge',
    ]);
  });

  it('auditing/repairing = Builder + Auditor；done = 全体收束摘要；config = 无芯片', () => {
    expect(racePitRolesForStage(makeRace({ stage: 'auditing' }), 'auditing')).toEqual(['builder', 'auditor']);
    expect(racePitRolesForStage(makeRace({ stage: 'repairing' }), 'repairing')).toEqual(['builder', 'auditor']);
    expect(racePitRolesForStage(makeRace({ stage: 'done' }), 'done')).toEqual([
      'racerA',
      'racerB',
      'racerC',
      'judge',
      'builder',
      'auditor',
    ]);
    expect(racePitRolesForStage(makeRace({ stage: 'config' }), 'config')).toEqual([]);
  });
});

describe('RacePitWall · raceRoleActive / raceRoleFinished', () => {
  it('planning：选手处于工作态；淘汰后不工作', () => {
    const race = makeRace();
    expect(raceRoleActive(race, 'racerA', 'planning')).toBe(true);
    expect(raceRoleActive(race, 'racerB', 'planning')).toBe(true);
    expect(raceRoleActive(makeRace({ eliminated: ['racerB'] }), 'racerB', 'planning')).toBe(false);
  });

  it('judging：初审评审中 → preJudge 工作、judge 等待；采纳后 judge 工作', () => {
    const reviewing = makeRace({ stage: 'judging', preJudgeMode: 'suggest' });
    expect(raceRoleActive(reviewing, 'preJudge', 'judging')).toBe(true);
    expect(raceRoleActive(reviewing, 'judge', 'judging')).toBe(false);
    const adopted = makeRace({ stage: 'judging', preJudgeMode: 'suggest', adopt: { strategy: 'adoptA' } });
    expect(raceRoleActive(adopted, 'preJudge', 'judging')).toBe(false);
    expect(raceRoleActive(adopted, 'judge', 'judging')).toBe(true);
  });

  it('选手冲线只看本阶段冻结产物', () => {
    const race = makeRace({ stage: 'planning', artifacts: { planA: '# plan A' } });
    expect(raceRoleFinished(race, 'racerA', 'planning')).toBe(true);
    expect(raceRoleFinished(race, 'racerB', 'planning')).toBe(false);
  });

  it('Builder：回看执行而实际已进审计 = 已冲线；live 修复回环 = 重新上场不算冲线', () => {
    const race = makeRace({ stage: 'auditing' });
    expect(raceRoleFinished(race, 'builder', 'building', 'auditing')).toBe(true);
    const repairing = makeRace({ stage: 'repairing' });
    expect(raceRoleFinished(repairing, 'builder', 'repairing', 'repairing')).toBe(false);
    // 旧 STAGE_ORDER 缺 repairing（indexOf = -1）会把回看误判成未冲线。
    expect(raceRoleFinished(repairing, 'builder', 'building', 'repairing')).toBe(true);
  });

  it('done 阶段恒冲线（桌面口径，不要求角色有会话；与远程投影同源）', () => {
    const done = makeRace({ stage: 'done', sessions: {} });
    expect(raceRoleFinished(done, 'racerA', 'done')).toBe(true);
    expect(raceRoleFinished(done, 'auditor', 'done')).toBe(true);
  });

  it('preJudge 显隐只认显式开启的 AI 初审模式（suggest / auto）', () => {
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'suggest' }))).toBe(true);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'auto' }))).toBe(true);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'designate' }))).toBe(false);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'off' }))).toBe(false);
    expect(preJudgeVisible(makeRace())).toBe(false);
  });
});

describe('RacePitWall · raceLatestActivity', () => {
  const msg = (overrides: Partial<UnifiedMessage>): UnifiedMessage => overrides as UnifiedMessage;

  it('倒序取最后一条非 turn_end；工具调用渲染为 ⚙ + 工具名', () => {
    const messages = [
      msg({ kind: 'text', id: 'm1', turnId: 1, text: '我先读文件', streaming: false, createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'completed', createdAt: 2 }),
      msg({ kind: 'tool_call', id: 't1', turnId: 1, toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed', createdAt: 3 }),
    ];
    expect(raceLatestActivity(messages)).toBe('⚙ Read');
  });

  it('正文超 60 字符截断为省略号', () => {
    const messages = [
      msg({
        kind: 'text',
        id: 'm1',
        turnId: 1,
        text: 'a'.repeat(80),
        streaming: false,
        createdAt: 1,
      }),
    ];
    const text = raceLatestActivity(messages)!;
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(61);
  });

  it('空消息 / undefined 返回 null', () => {
    expect(raceLatestActivity(undefined)).toBeNull();
    expect(raceLatestActivity([])).toBeNull();
  });
});

describe('RacePitWall · 后台挂起等 drain 运行态', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 会话回 idle 但处于 bgDrainSessions / 实时后台任务计数时，芯片保持「运行中」不误显示「已停止」', async () => {
    const race = makeRaceVm(
      {
        stage: 'building',
        sessions: { builder: 'sBuild', auditor: 'sAudit' },
        bgDrainSessions: ['sBuild'],
      },
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    useChatStore.setState({
      sessions: [
        { id: 'sBuild', engine: 'kimi', title: 'builder', cwd: 'C:/work', chatMode: 'work', modelId: 'k3', permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sAudit', engine: 'omp', title: 'auditor', cwd: 'C:/work', chatMode: 'work', modelId: 'deepseek', permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {
        sBuild: { hydrated: true, messages: [], models: { current: 'k3', available: ['k3'] }, modes: { current: 'default', available: ['default'], planMode: false }, commands: [] },
        sAudit: { hydrated: true, messages: [], models: { current: 'deepseek', available: ['deepseek'] }, modes: { current: 'default', available: ['default'], planMode: false }, commands: [] },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<RacePitWall race={race} stage="building" live />);
    });

    const buttons = [...container.querySelectorAll('button.race-pit-chip')];
    const builderChip = buttons.find((b) => b.textContent?.includes('执行者'));
    expect(builderChip?.className).toContain('race-pit-chip--running');
    expect(builderChip?.textContent).toContain('进行中');
    expect(builderChip?.textContent).not.toContain('已停止');

    // error 状态不被后台挂起掩盖：退回「已停止」
    const erroredRace = makeRaceVm(
      {
        stage: 'building',
        sessions: { builder: 'sBuild', auditor: 'sAudit' },
        bgDrainSessions: ['sBuild'],
      },
      { sessionStatuses: { builder: 'error', auditor: 'idle' } },
    );
    await act(async () => {
      root.render(<RacePitWall race={erroredRace} stage="building" live />);
    });
    const builderChipError = [...container.querySelectorAll('button.race-pit-chip')].find((b) => b.textContent?.includes('执行者'));
    expect(builderChipError?.className).not.toContain('race-pit-chip--running');
    expect(builderChipError?.textContent).toContain('已停止');
  });

  it('interrupted=true 时 closed/idle 收敛为「已停止」，但真在飞（running）保持「进行中」', async () => {
    const runningRace = makeRaceVm(
      {
        stage: 'building',
        interrupted: true,
        sessions: { builder: 'sBuild', auditor: 'sAudit' },
      },
      { sessionStatuses: { builder: 'running' } },
    );
    useChatStore.setState({
      sessions: [
        { id: 'sBuild', engine: 'kimi', title: 'builder', cwd: 'C:/work', chatMode: 'work', modelId: 'k3', permissionMode: 'default', planMode: false, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {
        sBuild: { hydrated: true, messages: [], models: { current: 'k3', available: ['k3'] }, modes: { current: 'default', available: ['default'], planMode: false }, commands: [] },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<RacePitWall race={runningRace} stage="building" live />);
    });
    const runningChip = [...container.querySelectorAll('button.race-pit-chip')].find((b) => b.textContent?.includes('执行者'));
    expect(runningChip?.className).toContain('race-pit-chip--running');
    expect(runningChip?.textContent).toContain('进行中');

    const closedRace = makeRaceVm(
      {
        stage: 'building',
        interrupted: true,
        sessions: { builder: 'sBuild', auditor: 'sAudit' },
      },
      { sessionStatuses: { builder: 'closed' } },
    );
    await act(async () => {
      root.render(<RacePitWall race={closedRace} stage="building" live />);
    });
    const closedChip = [...container.querySelectorAll('button.race-pit-chip')].find((b) => b.textContent?.includes('执行者'));
    expect(closedChip?.className).not.toContain('race-pit-chip--running');
    expect(closedChip?.textContent).toContain('已停止');
  });

  it('执行⇄审计闭环细分展示：二审中执行者显「待审阅」（无冲线旗）、审计显「复审中」；修复回环显「修复中 / 待复审」', async () => {
    const setupSessions = (builderStatus: 'idle' | 'running', auditorStatus: 'idle' | 'running') => {
      useChatStore.setState({
        sessions: [
          { id: 'sBuild', engine: 'codex', title: 'builder', cwd: 'C:/work', chatMode: 'work', modelId: 'gpt-5', permissionMode: 'default', planMode: false, status: builderStatus, createdAt: 1, updatedAt: 1, pinned: false },
          { id: 'sAudit', engine: 'omp', title: 'auditor', cwd: 'C:/work', chatMode: 'work', modelId: 'deepseek', permissionMode: 'default', planMode: false, status: auditorStatus, createdAt: 1, updatedAt: 1, pinned: false },
        ],
        ui: {
          sBuild: { hydrated: true, messages: [] },
          sAudit: { hydrated: true, messages: [] },
        },
      } as never);
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. 修复回环（repairing, repairRound=1, 保留一审 FAIL）
    setupSessions('running', 'idle');
    await act(async () => {
      root.render(
        <RacePitWall
          race={makeRaceVm(
            {
              stage: 'repairing',
              repairRound: 1,
              audit: { passed: false, issues: ['历史问题'] },
              sessions: { builder: 'sBuild', auditor: 'sAudit' },
            },
            { sessionStatuses: { builder: 'running', auditor: 'idle' } },
          )}
          stage="repairing"
          live
        />,
      );
    });
    const chipsRepair = [...container.querySelectorAll('button.race-pit-chip')];
    const bldRepair = chipsRepair.find((b) => b.textContent?.includes('执行者'));
    const audRepair = chipsRepair.find((b) => b.textContent?.includes('审计'));
    expect(bldRepair?.textContent).toContain('修复中');
    expect(bldRepair?.className).toContain('race-pit-chip--running');
    expect(audRepair?.textContent).toContain('待复审');
    expect(audRepair?.textContent).not.toContain('已停止');
    expect(audRepair?.textContent).not.toContain('已冲线');
    expect(container.querySelectorAll('svg line[stroke="currentColor"]').length).toBe(0);

    // 2. 二次审计（auditing, repairRound=1 首轮复审起, 保留一审 FAIL）
    setupSessions('idle', 'running');
    await act(async () => {
      root.render(
        <RacePitWall
          race={makeRaceVm(
            {
              stage: 'auditing',
              repairRound: 1,
              audit: { passed: false, issues: ['历史问题'] },
              sessions: { builder: 'sBuild', auditor: 'sAudit' },
            },
            { sessionStatuses: { builder: 'idle', auditor: 'running' } },
          )}
          stage="auditing"
          live
        />,
      );
    });
    const chipsAudit2 = [...container.querySelectorAll('button.race-pit-chip')];
    const bldAudit2 = chipsAudit2.find((b) => b.textContent?.includes('执行者'));
    const audAudit2 = chipsAudit2.find((b) => b.textContent?.includes('审计'));
    expect(bldAudit2?.textContent).toContain('待审阅');
    expect(bldAudit2?.textContent).not.toContain('已冲线');
    expect(audAudit2?.textContent).toContain('复审中');
    expect(audAudit2?.className).toContain('race-pit-chip--running');
    expect(container.querySelectorAll('svg line[stroke="currentColor"]').length).toBe(0);

    // 3. 无会话等待窗口（一审显「等待中」、二审换引擎重建前显「待复审」）与二审 preparingRoles 窗口：绝不谎报「已停止」
    setupSessions('idle', 'idle');
    await act(async () => {
      root.render(
        <RacePitWall
          race={makeRaceVm(
            { stage: 'auditing', repairRound: 0, sessions: { builder: 'sBuild' } },
            { sessionStatuses: { builder: 'idle' } },
          )}
          stage="auditing"
          live
        />,
      );
    });
    const audNoSessFirst = [...container.querySelectorAll('button.race-pit-chip')].find((b) => b.textContent?.includes('审计'));
    expect(audNoSessFirst?.textContent).toContain('等待中');
    expect(audNoSessFirst?.textContent).not.toContain('已停止');

    await act(async () => {
      root.render(
        <RacePitWall
          race={makeRaceVm(
            {
              stage: 'auditing',
              repairRound: 1,
              preparingRoles: ['auditor'],
              audit: { passed: false, issues: ['历史问题'] },
              sessions: { builder: 'sBuild', auditor: 'sAudit' },
            },
            { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
          )}
          stage="auditing"
          live
        />,
      );
    });
    const audPrepSecond = [...container.querySelectorAll('button.race-pit-chip')].find((b) => b.textContent?.includes('审计'));
    expect(audPrepSecond?.textContent).toContain('待复审');
    expect(audPrepSecond?.textContent).not.toContain('已停止');
  });
});
