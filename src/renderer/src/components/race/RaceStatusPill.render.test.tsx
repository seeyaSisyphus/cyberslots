// @vitest-environment jsdom
/**
 * RaceStatusPill 渲染测试：
 * 验证状态图标升级为 BrandSpinner（loading）与 FinishFlag（冲线），彻底废除未读金点
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import RaceStatusPill from './RaceStatusPill';
import { useRaceStore } from '../../store/raceStore';
import { useChatStore } from '../../store/chatStore';

const roots: Root[] = [];

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: '通读代码并设计架构',
    cwd: 'C:/work',
    parentSessionId: 'parent-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'opencode', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    stage: 'planning',
    sessions: { racerA: 'sess-a', racerB: 'sess-b', racerC: 'sess-c' },
    artifacts: { planB: '# Plan B' }, // B 冲线
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

describe('RaceStatusPill · 图标状态与三规划渲染', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('运行中的赛马展示 loading 图标与三规划标题，已冲线选手展示冲线图标，无未读金点', async () => {
    const race = makeRace();
    useRaceStore.setState({
      races: { [race.id]: race },
      errors: {},
    });
    useChatStore.setState({
      sessions: [
        {
          id: 'sess-a',
          engine: 'codex',
          title: 'A',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: true,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
        {
          id: 'sess-b',
          engine: 'kimi',
          title: 'B',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'k3',
          permissionMode: 'default',
          planMode: true,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
        {
          id: 'sess-c',
          engine: 'opencode',
          title: 'C',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'sonnet',
          permissionMode: 'default',
          planMode: true,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 1. 标题正确展示三规划
    expect(container.textContent).toContain('三规划');

    // 2. 进行中不使用金点（无 race-pit-dot--running 与 race-pit-dot--finished）
    expect(container.querySelector('.race-pit-dot--running')).toBeNull();
    expect(container.querySelector('.race-pit-dot--finished')).toBeNull();

    // 3. 运行中包含 BrandSpinner（SVG 包含 AI 星芒 .brand-sparkle）
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBeGreaterThanOrEqual(1);

    // 4. 冲线选手 B 渲染冲线旗 FinishFlag（包含旗杆与方块路径）
    const flags = container.querySelectorAll('svg line[stroke="currentColor"]');
    expect(flags.length).toBeGreaterThanOrEqual(1);
  });

  it('展开后列表行中，运行中的选手渲染 BrandSpinner，冲线选手渲染 FinishFlag', async () => {
    const race = makeRace();
    useRaceStore.setState({
      races: { [race.id]: race },
      errors: {},
    });
    useChatStore.setState({
      sessions: [
        { id: 'sess-a', engine: 'codex', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'gpt-5', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-b', engine: 'kimi', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'k3', permissionMode: 'default', planMode: true, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-c', engine: 'opencode', title: 'C', cwd: 'C:/work', chatMode: 'work', modelId: 'sonnet', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 点击展开按钮
    const button = container.querySelector('button');
    await act(async () => {
      button?.click();
    });

    // 展开区域应包含选手 A、B、C 的行
    expect(container.textContent).toContain('选手 A');
    expect(container.textContent).toContain('选手 B');
    expect(container.textContent).toContain('选手 C');

    // 包含多个 BrandSpinner 星芒（主条 + A/C 选手行）
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBeGreaterThanOrEqual(3);
  });

  it('只有两个选手时，标题呈现「双规划」', async () => {
    const race = makeRace({
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
      sessions: { racerA: 'sess-a', racerB: 'sess-b' },
    });
    useRaceStore.setState({
      races: { [race.id]: race },
      errors: {},
    });
    useChatStore.setState({
      sessions: [],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    expect(container.textContent).toContain('双规划');
    expect(container.textContent).not.toContain('三规划');
  });
});
