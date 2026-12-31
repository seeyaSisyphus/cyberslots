// @vitest-environment jsdom
/**
 * RaceStatusPill 渲染测试：
 * 验证状态图标升级为 BrandSpinner（loading）与 FinishFlag（冲线），彻底废除未读金点
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '../../../../../test/raceViewModelFixture';
import RaceStatusPill from './RaceStatusPill';
import { TopRails } from '../Composer';
import { useRaceStore } from '../../store/raceStore';
import { useChatStore } from '../../store/chatStore';
import { readRaceRailDismissed, resetRaceRailDismissed } from '../../store/raceRailDismiss';
import { resetInteractionStateForTest } from '../../store/interactionStateStore';

const roots: Root[] = [];

// 展开偏好同时存在于 Zustand 与 localStorage，必须在文件级每个用例前复位；
// 仅清 localStorage 或只在新 describe 复位会让旧用例的 true 泄漏到后续点击。
beforeEach(() => resetInteractionStateForTest());
afterEach(() => resetInteractionStateForTest());

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel {
  return makeTestRaceViewModel(
    {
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
    },
    {},
    options,
  );
}

describe('RaceStatusPill · 图标状态与三规划渲染', () => {
  let container: HTMLDivElement;
  let prevCyberslots: unknown;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    prevCyberslots = window.cyberslots;
    window.cyberslots = {
      ...window.cyberslots,
      raceGet: vi.fn().mockResolvedValue(null),
    };
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    window.cyberslots = prevCyberslots as typeof window.cyberslots;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('运行中的赛马展示 loading 图标与三规划标题，已冲线选手展示冲线图标，无未读金点', async () => {
    const race = makeRace({}, { sessionStatuses: { racerA: 'running', racerB: 'idle', racerC: 'running' } });
    useRaceStore.setState({
      races: { [race.id]: race },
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

    // 0. 赛马图标不挂背景色方块：只保留图标本体（2026-10-27 用户裁决）
    expect(container.querySelector('.bg-accent-soft')).toBeNull();

    // 1. 标题正确展示三规划
    expect(container.textContent).toContain('三规划');

    // 2. 进行中不使用金点（无 race-pit-dot--running 与 race-pit-dot--finished）
    expect(container.querySelector('.race-pit-dot--running')).toBeNull();
    expect(container.querySelector('.race-pit-dot--finished')).toBeNull();

    // 3. 运行中包含 BrandSpinner（SVG 包含 AI 星芒 .brand-sparkle）
    //    折叠态**只有一个** loading（整场那个）—— 成员 chip 不再各转一个圈。
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBe(3); // BrandSpinner 恒为 3 星芒 = 1 个 spinner

    // 4. 冲线选手 B 渲染冲线旗 FinishFlag（包含旗杆与方块路径）
    const flags = container.querySelectorAll('svg line[stroke="currentColor"]');
    expect(flags.length).toBeGreaterThanOrEqual(1);
  });

  it('未完赛态：整行直达赛马页且无 ↗ 小图标、方向箭头跟在标题后；点成员芯片组原地展开态势，渲染单一 BrandSpinner 与 FinishFlag', async () => {
    const race = makeRace({}, { sessionStatuses: { racerA: 'running', racerB: 'idle', racerC: 'running' } });
    useRaceStore.setState({
      races: { [race.id]: race },
      activeRaceId: null,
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

    // 无 20px ↗ 小图标，也无右端独立箭头按钮
    expect(container.querySelector('[data-rail-header] .lucide-arrow-up-right')).toBeNull();
    expect(container.querySelector('[data-rail-trail-toggle]')).toBeNull();

    // 未完赛/需处理态不显示左侧方向箭头（仅右侧芯片组保留折叠箭头），主行仍整行可点直达赛马视图
    const button = container.querySelector('button');
    expect(button?.querySelector('[data-rail-chevron]')).toBeNull();
    // 行内 CTA / 导航按钮在指标列左侧的动作簇里
    expect(container.querySelector('[data-rail-trail-actions]')).not.toBeNull();
    expect(button?.firstElementChild?.hasAttribute('data-rail-lead')).toBe(true);
    // 未完赛态主行是直接进赛马视图入口，不再挂 aria-expanded
    expect(button?.getAttribute('aria-expanded')).toBeNull();

    // 点击成员芯片组（[A][B][C ▾]）原地展开成员态势网格，不触发跳转
    const membersToggle = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement;
    expect(membersToggle).not.toBeNull();
    // 右侧折叠箭头使用偶数方盒（8×8），避免 5px 奇数高在 h-5(20px) 容器内产生半像素下偏
    const membersChevron = membersToggle.lastElementChild;
    expect(membersChevron?.tagName.toLowerCase()).toBe('svg');
    expect(membersChevron?.getAttribute('width')).toBe('8');
    expect(membersChevron?.getAttribute('height')).toBe('8');
    expect(membersChevron?.getAttribute('viewBox')).toBe('0 0 8 8');
    expect(membersToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      membersToggle.click();
    });
    expect(membersToggle.getAttribute('aria-expanded')).toBe('true');
    expect(useRaceStore.getState().activeRaceId).toBeNull();

    // 展开区域应包含选手 A、B、C 的行
    expect(container.textContent).toContain('选手 A');
    expect(container.textContent).toContain('选手 B');
    expect(container.textContent).toContain('选手 C');

    // 展开后仍**只有一个** loading（整场那个）；成员行的进行中态改静态色点
    // （2026-09-30 用户报障「rail 行怎么两个 loading」）。
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBe(3); // BrandSpinner 恒为 3 星芒 = 1 个 spinner

    // 点击主行直接进入赛马视图
    await act(async () => {
      button?.click();
    });
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);

    // 展开的成员行自身也支持直达赛马页；当赛马正常完赛交付时，自动收起避免产物面板突兀弹出
    useRaceStore.setState({ activeRaceId: null });
    const memberRowBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选手 A'),
    );
    expect(memberRowBtn).toBeTruthy();
    await act(async () => {
      memberRowBtn?.click();
    });
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);

    await act(async () => {
      useRaceStore.setState({
        races: {
          [race.id]: makeRace({
            stage: 'done',
            delivered: true,
            outcome: 'delivered',
            finalPlan: '# 最终方案',
            finalPlanVersion: 1,
            updatedAt: 500,
          }),
        },
      });
    });
    const doneMainBtn = container.querySelector('button');
    expect(doneMainBtn?.getAttribute('aria-expanded')).toBe('false');
    // 完赛可展开产物态保留标题后的方向箭头（此时右侧成员芯片组已隐藏）
    expect(doneMainBtn?.querySelector('[data-rail-chevron]')).not.toBeNull();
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

/**
 * 2026-09-30 用户三问的回归锚点：
 *  ① 「『者』是啥」—— 角色徽标严禁取全名末字；
 *  ② 「rail 行怎么两个 loading」—— 折叠态只留一个 loading；
 *  ③ 「继续后 rail 时间就是继续后的时间，合理吗」—— 走针必须是**阶段累积 AI 时间**。
 */
describe('RaceStatusPill · 徽标短名 / loading 去重 / 阶段累积计时', () => {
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

  it('① 徽标用角色短名，不得出现「者」「计」这类末字残片', async () => {
    const race = makeRace(
      {
        stage: 'auditing',
        sessions: { builder: 'sess-bd', auditor: 'sess-au' },
      },
      { sessionStatuses: { builder: 'running', auditor: 'running' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-au', engine: 'kimi', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const text = container.textContent ?? '';
    // 短名在位（执行/审计）
    expect(text).toContain('执行');
    expect(text).toContain('审计');
    // **徽标位**不得是末字残片：旧实现 `'执行者'.slice(-1)` = '者'、`'审计'.slice(-1)` = '计'。
    // 注意全名「执行者」本身含「者」是合法的，故只查**独立成徽标的那个 span**。
    const badgeTexts = Array.from(container.querySelectorAll('span')).map((s) => s.textContent?.trim());
    expect(badgeTexts).not.toContain('者');
    expect(badgeTexts).not.toContain('计');
  });

  it('①-b 展开行精简去冗余：去除独立的短名方块，直接展示角色全名与引擎图标', async () => {
    const baseRoles = makeRace().roles;
    const race = makeRace(
      {
        stage: 'building',
        roles: { ...baseRoles, builder: { engine: 'codex', modelId: 'm' } },
        sessions: { builder: 'sess-bd' },
      },
      { sessionStatuses: { builder: 'running' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 点击成员芯片组展开
    const toggleBtn = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn?.click();
    });

    expect(container.textContent).toContain('执行者');
    // 展开行内不再有独立的“执行”短名方块 span（不再包含 h-5 w-5 容器）
    const roleBadges = Array.from(container.querySelectorAll('.space-y-1 span.h-5.w-5'));
    expect(roleBadges.length).toBe(0);
  });

  it('② 折叠态只有一个 loading（成员不再各转一个圈）', async () => {
    const race = makeRace(
      {
        roles: {
          racerA: { engine: 'codex', modelId: 'm' },
          racerB: { engine: 'kimi', modelId: 'm' },
          racerC: { engine: 'opencode', modelId: 'm' },
          judge: { engine: 'codex', modelId: 'm' },
          builder: { engine: 'codex', modelId: 'm' },
          auditor: { engine: 'omp', modelId: 'm' },
        },
        sessions: { racerA: 'sA', racerB: 'sB', racerC: 'sC' },
      },
      { sessionStatuses: { racerA: 'running', racerB: 'running', racerC: 'running' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: ['sA', 'sB', 'sC'].map((id) => ({
        id, engine: 'codex', title: id, cwd: 'C:/work', chatMode: 'work', modelId: 'm',
        permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false,
      })),
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 三选手全在跑：旧实现 = 1（整场）+ 3（成员 chip）= 4 个 spinner。
    // 现在只应有 1 个（3 星芒/spinner）。
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBe(3);
  });

  it('③ 走针 = 阶段累积 AI 时间：继续后从累计值起算，不从 0 重来', async () => {
    // 中断前该阶段已累计 90s（stats.building.durationMs），resume 后 stageAt 重新起表
    const race = makeRace(
      {
        stage: 'building',
        sessions: { builder: 'sess-bd' },
        stats: { building: { durationMs: 90_000, inputTokens: 0, outputTokens: 0 } },
        stageAt: Date.now() - 2_000,
      },
      { sessionStatuses: { builder: 'running' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 累计 90s + 在飞 ~2s ≈ 1m 32s，必须 ≫ 2s（旧实现只会显示 2s）
    const text = container.textContent ?? '';
    expect(text).toMatch(/1m 3\ds/);
  });
});

/**
 * 「继续」短按钮必须**就地继续**，不能只开赛马页 —— 2026-09-29 用户报障回归。
 *
 * 事故：被打断的赛马在横条右侧显示实心「继续」，点击却只是 `openRace()` 弹出
 * 赛马页，用户还得在赛马页再点一次「▶ 继续赛马」。根因是四个短按钮（去决策/
 * 去定稿/继续/放行）共用一个「开页面」处理器，而其中只有「继续」无需额外输入。
 *
 * 本组锁的是**组件接线**（判据本身由 `src/shared/race.test.ts` 的
 * `raceResumeDirectly` 锁）—— 只测纯函数会漏掉「谓词对了但没接上」这类回归，
 * 而那正是本次事故的形态。
 */
describe('RaceStatusPill · 「继续」一键直达', () => {
  let container: HTMLDivElement;
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>，
  // 不再能赋给 window.cyberslots.raceResume 的 (raceId) => Promise<void>。
  let resumeMock: Mock<(raceId: string) => Promise<void>>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resumeMock = vi.fn<(raceId: string) => Promise<void>>().mockResolvedValue(undefined);
    window.cyberslots = {
      ...window.cyberslots,
      raceResume: resumeMock,
      raceGet: vi.fn().mockResolvedValue(null),
    };
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  /** 打断态赛马：停在 building（可重跑阶段；干净重启主进程已清 error）。 */
  function interruptedRace(): RaceViewModel {
    return makeRace({ stage: 'building', interrupted: true, error: undefined });
  }

  async function mountPill(): Promise<void> {
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });
  }

  it('点击「继续」直接调 raceResume，且**不**打开赛马页（不产生第二次点击）', async () => {
    const race = interruptedRace();
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    await mountPill();

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    // 1. 真的调了 resume（本次事故的核心：此前这里什么都没发生）
    expect(resumeMock).toHaveBeenCalledWith(race.id);
    // 2. **没有**打开赛马页 —— 否则用户又要面对第二次点击
    expect(useRaceStore.getState().activeRaceId).toBeNull();

    // 3. 打断态下成员芯片组仍可原地展开，点击主行则直达赛马页
    const membersToggle = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement | null;
    expect(membersToggle).not.toBeNull();
    await act(async () => {
      membersToggle?.click();
    });
    expect(membersToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(useRaceStore.getState().activeRaceId).toBeNull();

    const mainBtn = container.querySelector('button');
    await act(async () => {
      mainBtn?.click();
    });
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);
  });

  it('错误档在场时按钮是「去处理」，点击仍只导航不 resume（标签与行为不许分叉）', async () => {
    const race = makeRace({ stage: 'building', interrupted: true, error: '阶段失败' });
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    await mountPill();

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '去处理',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    expect(resumeMock).not.toHaveBeenCalled();
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);
  });

  it('「放行」（预算耗尽未交付）不抢档：仍走导航进赛马页看审计正文', async () => {
    const race = makeRace({
      stage: 'done',
      delivered: false,
      audit: { passed: false, issues: ['x'], body: '# 报告' },
      repairRound: 3,
      maxRepairRounds: 3,
    });
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    await mountPill();

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '放行',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    expect(resumeMock).not.toHaveBeenCalled();
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);
  });

  it('resume 失败时拉权威快照自愈：不把「已不再打断」的假象留在渲染层', async () => {
    const race = interruptedRace();
    resumeMock.mockRejectedValue(new Error('boom'));
    const getMock = vi.fn().mockResolvedValue(makeRace({ stage: 'building', interrupted: true }));
    window.cyberslots = { ...window.cyberslots, raceGet: getMock };

    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    await mountPill();
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    await act(async () => {
      btn!.click();
    });

    expect(resumeMock).toHaveBeenCalledWith(race.id);
    // 权威快照被拉回（失败路径同样走 finally）
    expect(getMock).toHaveBeenCalledWith(race.id);
    // 且 interrupted 被权威值盖回 true —— 「继续」入口不丢
    expect(useRaceStore.getState().races[race.id]?.interrupted).toBe(true);
  });
});
describe('RaceStatusPill · 完赛态极简交互与入口收口（主行删 ↗ · 完赛展开底部给全览入口）', () => {
  let container: HTMLDivElement;
  let prevCyberslots: unknown;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    prevCyberslots = window.cyberslots;
    window.cyberslots = {
      ...window.cyberslots,
      raceGet: vi.fn().mockResolvedValue(null),
    };
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    window.cyberslots = prevCyberslots as typeof window.cyberslots;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('完赛正常交付时，头部无 ↗ 小图标与金色按钮；点击整行原地展开产物且底部提供「打开赛马视图」通栏入口', async () => {
    const race = makeRace({
      stage: 'done',
      delivered: true,
      finalPlan: '# 最终方案正文',
      finalPlanVersion: 1,
      artifacts: { planA: '# A 方案' },
    });
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('最终方案 v1');
    // 彻底无「全部环节产物」假按钮 chip
    expect(text).not.toContain('全部环节产物');

    // 头部无金按钮「产物」，也无 20px ↗ 小图标
    const buttons = Array.from(container.querySelectorAll('button'));
    const goldBtn = buttons.find((b) => b.textContent?.trim() === '产物');
    expect(goldBtn).toBeUndefined();
    expect(container.querySelector('[data-rail-header] .lucide-arrow-up-right')).toBeNull();

    // 点击整行展开后，清单内能看到产物行与底部「打开赛马视图」通栏入口
    const toggleBtn = buttons[0];
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      toggleBtn?.click();
    });
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('最终方案 v1');
    expect(container.textContent).toContain('选手 A');
    expect(container.textContent).toContain('方案');
    expect(container.textContent).not.toContain('📋');
    expect(container.textContent).not.toContain('🏎');
    expect(container.textContent).not.toContain('# 最终方案正文');

    const openRowBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('打开赛马视图'),
    );
    expect(openRowBtn).toBeTruthy();
    await act(async () => {
      openRowBtn?.click();
    });
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);
  });

  it('完赛产物清单合并方案与反驳为单行、无 raw Markdown/emoji、支持引用菜单与多标签并排对比', async () => {
    const addSelSpy = vi.spyOn(useChatStore.getState(), 'addSelection').mockImplementation(() => undefined);
    const race = makeRace({
      id: 'r-merged',
      stage: 'done',
      delivered: true,
      finalPlan: '## 一、最终方案\n\n### 目标与结论',
      finalPlanVersion: 2,
      artifacts: {
        planA: '## 方案 A\n\n正文 A',
        planB: '## 方案 B\n\n正文 B',
        planC: '## 方案 C\n\n正文 C',
        rebuttalA: '## ⚔ 反驳 A',
        rebuttalB: '## ⚔ 反驳 B',
        rebuttalC: '## ⚔ 反驳 C',
      },
      audit: { passed: true, issues: [], body: '## 审计通过' },
    });
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-rail-header] button')?.click();
    });

    const rows = Array.from(container.querySelectorAll('[data-race-artifact-row]')).map((el) =>
      el.getAttribute('data-race-artifact-row'),
    );
    expect(rows).toEqual(['finalPlan', 'racerA', 'racerB', 'racerC', 'audit']);
    const text = container.textContent ?? '';
    expect(text).not.toContain('## ');
    expect(text).not.toContain('📋');
    expect(text).not.toContain('🏎');
    expect(text).not.toContain('⚔');

    // 选手行合并方案与反驳，点击「引用 ▾」可分别引用方案或反驳
    const quoteTrigger = container.querySelector<HTMLButtonElement>('[data-race-quote-trigger="racerA"]')!;
    expect(quoteTrigger).not.toBeNull();
    await act(async () => {
      quoteTrigger.click();
    });
    const menu = document.querySelector('[data-race-quote-menu="racerA"]');
    expect(menu).not.toBeNull();
    const quoteRebBtn = Array.from(menu!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('引用反驳'),
    )!;
    await act(async () => {
      quoteRebBtn.click();
    });
    expect(addSelSpy).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        kind: 'race_artifact',
        raceId: 'r-merged',
        artifactKind: 'rebuttalA',
        title: '选手 A · 反驳',
      }),
    );

    // 点击「方案」打开多标签 ArtifactZoom（含并排切换），并支持从底部直接「并排对比方案」
    const racerARow = container.querySelector('[data-race-artifact-row="racerA"]')!;
    const planBtn = Array.from(racerARow.querySelectorAll('button')).find((b) => b.textContent?.trim() === '方案')!;
    await act(async () => {
      planBtn.click();
    });
    expect(document.querySelector('[data-artifact-zoom-layout="single"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-tab="planB"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-tab="rebuttalA"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-tab="finalPlan"]')).not.toBeNull();

    await act(async () => {
      (document.querySelector('button[aria-label*="关闭"]') as HTMLButtonElement).click();
    });

    const compareBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('并排对比方案'),
    )!;
    expect(compareBtn).toBeTruthy();
    await act(async () => {
      compareBtn.click();
    });
    expect(document.querySelector('[data-artifact-zoom-layout="side-by-side"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-column="planA"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-column="planB"]')).not.toBeNull();
    expect(document.querySelector('[data-artifact-column="planC"]')).not.toBeNull();
  });

  it('终态未交付（需人工处理）不走原地展开，点击主行直达赛马视图', async () => {
    const race = makeRace({
      stage: 'done',
      delivered: false,
      outcome: 'undelivered',
      finalPlan: '# 最终方案正文',
      finalPlanVersion: 1,
      audit: { passed: false, issues: ['问题'], body: '# 报告' },
      repairRound: 3,
      maxRepairRounds: 3,
    });
    useRaceStore.setState({ races: { [race.id]: race }, activeRaceId: null });
    useChatStore.setState({ sessions: [], ui: {} });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const mainBtn = container.querySelector('button');
    expect(mainBtn?.getAttribute('aria-expanded')).toBeNull();
    expect(container.querySelector('[data-rail-header] .lucide-arrow-up-right')).toBeNull();

    await act(async () => {
      mainBtn?.click();
    });
    expect(useRaceStore.getState().activeRaceId).toBe(race.id);
  });
});

describe('RaceStatusPill · 手动隐藏、TopRails 空壳守卫与复活接线', () => {
  let container: HTMLDivElement;
  let prevCyberslots: unknown;

  beforeEach(() => {
    if (typeof window !== 'undefined' && !window.matchMedia) {
      window.matchMedia = (query: string): MediaQueryList =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }) as MediaQueryList;
    }
    prevCyberslots = window.cyberslots;
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...(window.cyberslots ?? {}),
      sessionChangesList: vi.fn(async () => []),
    };
    localStorage.clear();
    // 模块级隐藏记忆跨用例不自动重置：显式清账，否则上一个用例的隐藏态会污染下一个。
    resetRaceRailDismissed();
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      sessions: [],
      ui: {},
      queues: {},
      goals: {},
      planDismissed: {},
      dismissedChanges: {},
      dismissedShadowRefusal: {},
      dismissedContextOverflow: {},
      dismissedTower: {},
      workflowDismissed: {},
      sidechats: {},
      activeSessionId: 'parent-1',
    });
    useRaceStore.setState({ races: {}, activeRaceId: null });
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    (window as unknown as { cyberslots: unknown }).cyberslots = prevCyberslots;
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('进行中亦可点右侧隐藏钮，落库签名并让唯一行条的 TopRails 彻底消失（无空壳边框）', async () => {
    const race = makeRace({ stage: 'planning', updatedAt: 200 });
    useRaceStore.setState({ races: { [race.id]: race } });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <TopRails
          sessionId="parent-1"
          onEditGoal={() => undefined}
          onEditItem={() => undefined}
          onViewSelection={() => undefined}
        />,
      );
    });

    expect(container.textContent).toContain('三规划');
    const dismissBtn = container.querySelector('button[data-rail-dismiss]') as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn?.getAttribute('aria-label')).toContain('隐藏');

    await act(async () => {
      dismissBtn!.click();
    });

    const expectedSig = race.noticeSignature;
    expect(readRaceRailDismissed('parent-1')).toBe(expectedSig);
    const persisted = JSON.parse(localStorage.getItem('cs.raceRailDismissed') ?? '{}') as Record<string, string>;
    expect(persisted['parent-1']).toBe(expectedSig);
    expect(container.innerHTML, '唯一行条隐藏后 TopRails 必须整体返回 null，不得留空壳').toBe('');
  });

  it('隐藏后同快照保持隐藏；阶段推进 / race.error 到来 / 新赛马开跑时自动重新出现', async () => {
    const race = makeRace({ id: 'r1', stage: 'planning', updatedAt: 200 });
    useRaceStore.setState({ races: { [race.id]: race } });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const dismissBtn = container.querySelector('button[data-rail-dismiss]') as HTMLButtonElement;
    await act(async () => {
      dismissBtn.click();
    });
    expect(container.innerHTML).toBe('');

    // 同一快照（仅无关键变化或重推同一 race）：保持隐藏
    await act(async () => {
      useRaceStore.setState({ races: { [race.id]: { ...race } } });
    });
    expect(container.innerHTML).toBe('');

    // 实时报错到来（未等 updatedAt 推进）：立即重新出现
    await act(async () => {
      useRaceStore.setState({
        races: { [race.id]: makeRace({ id: 'r1', stage: 'planning', error: 'network timeout', updatedAt: 200 }) },
      });
    });
    expect(container.textContent).toContain('需要处理');

    // 再次隐藏错误态后，阶段推进（judging + updatedAt 推进）自动复活
    const dismissErrBtn = container.querySelector('button[data-rail-dismiss]') as HTMLButtonElement;
    await act(async () => {
      dismissErrBtn.click();
    });
    expect(container.innerHTML).toBe('');

    await act(async () => {
      useRaceStore.setState({
        races: {
          [race.id]: makeRace({ id: 'r1', stage: 'judging', updatedAt: 500 }),
        },
      });
    });
    expect(container.textContent).toContain('等你选采纳策略');

    // 隐藏旧赛马，同会话新赛马 r2 开跑 → 自动重现
    const dismissJudgeBtn = container.querySelector('button[data-rail-dismiss]') as HTMLButtonElement;
    await act(async () => {
      dismissJudgeBtn.click();
    });
    expect(container.innerHTML).toBe('');

    const race2 = makeRace({ id: 'r2', prompt: '下一场赛马任务', stage: 'planning', updatedAt: 900 });
    await act(async () => {
      useRaceStore.setState({
        races: {
          [race.id]: makeRace({ id: 'r1', stage: 'done', delivered: true, outcome: 'delivered', updatedAt: 600 }),
          [race2.id]: race2,
        },
      });
    });
    expect(container.textContent).toContain('下一场赛马任务');
  });
});

describe('RaceStatusPill · 执行⇄审计闭环细分展示（方案 B）', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    resetRaceRailDismissed();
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

  it('二次审计（auditing, repairRound=1, 带旧 FAIL）：执行者显「待审阅」（无 FinishFlag）、审计显「复审中」', async () => {
    const race = makeRace(
      {
        stage: 'auditing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'] },
        sessions: { builder: 'sess-bd', auditor: 'sess-au' },
      },
      { sessionStatuses: { builder: 'idle', auditor: 'running' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-au', engine: 'kimi', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    // 折叠态无冲线旗（待审阅与复审中均不挂 FinishFlag）
    expect(container.querySelectorAll('svg line[stroke="currentColor"]').length).toBe(0);
    const toggleBtn = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement | null;
    await act(async () => {
      toggleBtn?.click();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('待审阅');
    expect(text).toContain('复审中');
    expect(text).not.toContain('已冲线');
    expect(container.querySelectorAll('svg line[stroke="currentColor"]').length).toBe(0);
  });

  it('二次审计前置 changesDigest 窗口（preparingRoles 含 auditor + 会话空闲）：审计显「待复审」而非「已停止」', async () => {
    const race = makeRace(
      {
        stage: 'auditing',
        repairRound: 1,
        preparingRoles: ['auditor'],
        audit: { passed: false, issues: ['历史问题'] },
        sessions: { builder: 'sess-bd', auditor: 'sess-au' },
      },
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-au', engine: 'kimi', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });
    const toggleBtn = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement | null;
    await act(async () => {
      toggleBtn?.click();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('待审阅');
    expect(text).toContain('待复审');
    expect(text).not.toContain('已停止');
    expect(text).not.toContain('已冲线');
  });

  it('修复回环（repairing, repairRound=1, 带旧 FAIL）：执行者显「修复中」、审计显「待复审」（不误显已停止或 FinishFlag）', async () => {
    const race = makeRace(
      {
        stage: 'repairing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'] },
        sessions: { builder: 'sess-bd', auditor: 'sess-au' },
      },
      { sessionStatuses: { builder: 'running', auditor: 'idle' } },
    );
    useRaceStore.setState({ races: { [race.id]: race } });
    useChatStore.setState({
      sessions: [
        { id: 'sess-bd', engine: 'codex', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: false, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
        { id: 'sess-au', engine: 'kimi', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: true, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
      ],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const toggleBtn = container.querySelector('[data-race-members-toggle]') as HTMLButtonElement | null;
    await act(async () => {
      toggleBtn?.click();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('修复中');
    expect(text).toContain('待复审');
    expect(text).not.toContain('已冲线');
    expect(text).not.toContain('已停止');
    expect(container.querySelectorAll('svg line[stroke="currentColor"]').length).toBe(0);
  });
});

describe('RaceStatusPill · 展开态按场次与分区隔离', () => {
  let container: HTMLDivElement;
  let prevCyberslots: unknown;

  const sessions = [
    { id: 'sess-a', engine: 'codex', title: 'A', cwd: 'C:/work', chatMode: 'work', modelId: 'gpt-5', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
    { id: 'sess-b', engine: 'kimi', title: 'B', cwd: 'C:/work', chatMode: 'work', modelId: 'k3', permissionMode: 'default', planMode: true, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false },
    { id: 'sess-c', engine: 'opencode', title: 'C', cwd: 'C:/work', chatMode: 'work', modelId: 'sonnet', permissionMode: 'default', planMode: true, status: 'running', createdAt: 1, updatedAt: 1, pinned: false },
  ];

  beforeEach(() => {
    resetInteractionStateForTest();
    resetRaceRailDismissed();
    prevCyberslots = window.cyberslots;
    window.cyberslots = {
      ...window.cyberslots,
      raceGet: vi.fn().mockResolvedValue(null),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    window.cyberslots = prevCyberslots as typeof window.cyberslots;
    document.body.innerHTML = '';
    resetInteractionStateForTest();
    vi.restoreAllMocks();
  });

  it('成员区与产物区各用独立布尔，换场不继承展开态', async () => {
    const running = makeRace({}, { sessionStatuses: { racerA: 'running', racerB: 'idle', racerC: 'running' } });
    useRaceStore.setState({ races: { [running.id]: running }, activeRaceId: null });
    useChatStore.setState({ sessions: sessions as never, ui: {} });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceStatusPill sessionId="parent-1" />);
    });

    const membersToggle = (): HTMLButtonElement =>
      container.querySelector('[data-race-members-toggle]') as HTMLButtonElement;
    const headerBtn = (): HTMLButtonElement =>
      container.querySelector('[data-rail-header] button') as HTMLButtonElement;

    await act(async () => membersToggle().click());
    expect(membersToggle().getAttribute('aria-expanded')).toBe('true');

    // 换场：同会话另一场赛马，成员区不继承上一场
    const next = makeRace({ id: 'r2' }, { sessionStatuses: { racerA: 'running', racerB: 'idle', racerC: 'running' } });
    await act(async () => useRaceStore.setState({ races: { [next.id]: next } }));
    expect(membersToggle().getAttribute('aria-expanded')).toBe('false');

    // 完赛产物区单独展开
    const done = makeRace({
      id: 'r3',
      stage: 'done',
      delivered: true,
      finalPlan: '# 最终方案正文',
      finalPlanVersion: 1,
      artifacts: { planA: '# A 方案' },
    });
    await act(async () => useRaceStore.setState({ races: { [done.id]: done } }));
    expect(headerBtn().getAttribute('aria-expanded')).toBe('false');
    await act(async () => headerBtn().click());
    expect(headerBtn().getAttribute('aria-expanded')).toBe('true');

    // 切到另一场运行中赛马：成员区仍收起（产物区布尔不泄漏到成员区）
    await act(async () => useRaceStore.setState({ races: { [next.id]: next } }));
    expect(membersToggle().getAttribute('aria-expanded')).toBe('false');

    // 回到同一场完赛：产物区保留自己的展开偏好
    await act(async () => useRaceStore.setState({ races: { [done.id]: done } }));
    expect(headerBtn().getAttribute('aria-expanded')).toBe('true');
  });
});
