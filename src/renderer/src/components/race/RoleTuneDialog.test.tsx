// @vitest-environment jsdom
/**
 * RoleTuneDialog「按环节调整角色」回归测试 —— 2026-10-04 用户报障。
 *
 * 报障：独立审计环节的审计停摆横幅文案承诺「可调整/更换审计角色后重试当前
 * 阶段」，但弹窗角色集合硬编码 `[...RACER_ROLES, 'judge']` —— 没有审计行，
 * 承诺无法兑现。现改走共享真源 `tuneableRolesForStage`（与手机端同源）。
 *
 * 本组锁：审计环节只列审计员、执行环节只列执行者、修复回环列执行者+审计、
 * 裁判融合列选手+裁判、双规划仅选手。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';

// 目录数据源会经 chatStore.refreshEngineConfigs 打 IPC（window.cyberslots），
// 本组只断言「列出哪些角色行」，与目录无关 —— 桩掉避免 unhandled rejection
// 污染退出码（AGENTS.md「测试基建自检」）。
vi.mock('./modelCatalogs', () => ({
  useRoleCatalogs: () => ({
    modelOptions: () => [],
    defaultModel: () => '',
    effortOptions: () => [],
  }),
  maxEffort: () => '',
}));

import RoleTuneDialog from './RoleTuneDialog';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

const roots: Root[] = [];

const ROLES: RaceGroup['roles'] = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  racerC: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'claude', modelId: 'opus' },
};

function race(stage: RaceGroup['stage'], over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r-tune',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    sessions: {},
    stage,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as unknown as RaceGroup;
}

beforeEach(() => {
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    settings: { language: 'zh', engineOrder: ['codex', 'kimi', 'claude'] } as never,
    engineAvailability: { codex: true, kimi: true, claude: true } as never,
  });
  useRaceStore.setState({ tuneOpen: true, activeRaceId: 'r-tune', races: {} });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(g: RaceGroup): Promise<HTMLDivElement> {
  useRaceStore.setState({ tuneOpen: true, activeRaceId: g.id, races: { [g.id]: g } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<RoleTuneDialog />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

/** 角色行判定：角色名 span 文本恰为角色标签（hint 文案里也含角色名，必须
 *  按「整段文本 == 角色标签」的 span 判，不能用 body.includes）。 */
const hasRoleRow = (container: HTMLDivElement, label: string): boolean =>
  Array.from(container.querySelectorAll('span')).some((s) => s.textContent?.trim() === label);

describe('RoleTuneDialog 按环节可调角色', () => {
  it('独立审计 → 只列审计员（报障现场：审计角色必须可调）', async () => {
    const c = await mount(race('auditing'));
    expect(hasRoleRow(c, '审计')).toBe(true);
    expect(hasRoleRow(c, '选手 A')).toBe(false);
    expect(hasRoleRow(c, '裁判')).toBe(false);
    expect(hasRoleRow(c, '执行者')).toBe(false);
  });

  it('执行 → 只列执行者', async () => {
    const c = await mount(race('building'));
    expect(hasRoleRow(c, '执行者')).toBe(true);
    expect(hasRoleRow(c, '审计')).toBe(false);
    expect(hasRoleRow(c, '选手 A')).toBe(false);
  });

  it('修复回环 → 执行者 + 审计', async () => {
    const c = await mount(race('repairing'));
    expect(hasRoleRow(c, '执行者')).toBe(true);
    expect(hasRoleRow(c, '审计')).toBe(true);
    expect(hasRoleRow(c, '选手 A')).toBe(false);
  });

  it('裁判融合 → 参赛选手 + 裁判', async () => {
    const c = await mount(race('judging'));
    expect(hasRoleRow(c, '选手 A')).toBe(true);
    expect(hasRoleRow(c, '选手 B')).toBe(true);
    expect(hasRoleRow(c, '裁判')).toBe(true);
    expect(hasRoleRow(c, '执行者')).toBe(false);
    expect(hasRoleRow(c, '审计')).toBe(false);
  });

  it('双规划 → 仅参赛选手（无裁判/执行者/审计）', async () => {
    const c = await mount(race('planning'));
    expect(hasRoleRow(c, '选手 A')).toBe(true);
    expect(hasRoleRow(c, '裁判')).toBe(false);
    expect(hasRoleRow(c, '执行者')).toBe(false);
    expect(hasRoleRow(c, '审计')).toBe(false);
  });
});
