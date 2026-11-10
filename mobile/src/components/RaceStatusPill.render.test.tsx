// @vitest-environment jsdom
/**
 * MobileRaceStatusPill 移动端 Rail 行条测试：
 * - 赛马图标圆片挂载行星公转 loading 动效（circle[r="14"] + .engine-orbit-ring）；
 * - 去除小黄点；
 * - 任务标题优先展示，右侧呈现当前环节名（无“赛马 · ”前缀）；
 * - 展开角色列表中已完成角色显示“已冲线 🏁”。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';

// 一键继续用例要断言 `race.resume` 真的发出（走 store 的 client 单例）。
// 工厂必须用动态 import —— `vi.mock` 被提升到文件顶部，顶层 import 拿不到。
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(
    await importOriginal<typeof import('../rpc/client')>(),
    { call: async () => null },
  ),
);

import MobileRaceStatusPill from './RaceStatusPill';
import { useI18nStore } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';



const _globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'race-pill-1',
    prompt: '通读代码并设计架构',
    stage: 'planning',
    repairRound: 0,
    roles: {
      racerA: { engine: 'codex' },
      racerB: { engine: 'kimi' },
      judge: { engine: 'codex' },
    },
    sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    roleViews: {
      racerA: { active: false, finished: true, status: 'idle' },
      racerB: { active: false, finished: true, status: 'idle' },
      judge: { active: true, finished: false, status: 'running' },
    },
    artifacts: { planA: true, planB: true },
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    interrupted: false,
    parentSessionId: 'sess-host',
    stageAt: Date.now() - 60_000,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('MobileRaceStatusPill · Rail 行条行星 Loading 与排版重构测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('Rail 行条：赛马图标挂载行星loading效果、无独立小黄点、标题优先展示、环节名在右侧且无“赛马 · ”前缀', async () => {
    const race = makeRace({ stage: 'planning', prompt: '通读代码并设计架构' });
    useRemoteStore.setState({
      races: [race],
    });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    const text = container.textContent ?? '';

    // 1. 标题优先展示
    expect(text).toContain('通读代码并设计架构');

    // 2. 右侧展示环节名“双规划”，不带“赛马 · ”废话前缀
    expect(text).toContain('双规划');
    expect(text).not.toContain('赛马 · ');

    // 3. 赛马图标带有引力星轨圆环（r="14"）与 .engine-orbit-ring 公转群
    const orbit = container.querySelector('circle[r="14"]');
    expect(orbit).not.toBeNull();
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).not.toBeNull();

    // 4. 主行内无独立 7x7 状态小圆点
    const dots = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.style.width === '7px' && el.style.height === '7px',
    );
    expect(dots.length).toBe(0);

    // 4.5 赛马图标不挂背景色/圆底：只保留图标本体（2026-10-27 用户裁决）
    const horseIcon = Array.from(container.querySelectorAll('span')).find((el) =>
      (el.textContent ?? '').includes('🏇'),
    );
    expect(horseIcon).toBeTruthy();
    expect(horseIcon!.className).not.toContain('rounded-full');
    expect(horseIcon!.getAttribute('style')).toBeNull();

    // 5. 展开角色列表后，已完成的角色展示“已冲线 🏁”
    const toggleBtn = container.querySelector('button');
    await act(async () => {
      toggleBtn?.click();
    });
    expect(container.textContent).toContain('已冲线 🏁');
  });
});

/**
 * 「继续」一键直达 —— 2026-09-29 用户报障回归（与桌面 RaceStatusPill 同款）。
 *
 * 事故：被打断的赛马在输入框上方横条只提供「查看赛马」，用户点进去还要在
 * 赛马页再点一次「继续」才算真的继续。本组锁住「横条上就地 resume」这条接线。
 * 判据本身（`raceResumeDirectly`）由 `src/shared/race.test.ts` 锁。
 */
describe('MobileRaceStatusPill · 「继续」一键直达', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('被打断时出现「继续」，点击调 race.resume 而不是只跳赛马页', async () => {
    const callMock = vi.spyOn(client, 'call').mockResolvedValue(null as never);
    const race = makeRace({ stage: 'building', interrupted: true });
    useRemoteStore.setState({ races: [race] });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    expect(callMock).toHaveBeenCalledWith('race.resume', { raceId: race.id }, 15_000);
  });

  it('未被打断（正常跑）时不出现「继续」，避免误点打断进行中的场次', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({ races: [race] });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(btn).toBeFalsy();
  });

  it('错误档在场时「继续」仍在（与桌面刻意不对称，勿当 bug 修掉）', async () => {
    // 桌面那一个按钮在错误档让位给「去处理」（文案与行为必须同档）；手机端
    // 「继续」是独立按钮、文案恒为「继续」，不存在分叉，且 resume 正是错误
    // 横幅「重试当前阶段」的同一动作 —— 隐藏它反而少一条恢复路径。
    const callMock = vi.spyOn(client, 'call').mockResolvedValue(null as never);
    const race = makeRace({ stage: 'building', interrupted: true, error: '阶段失败' });
    useRemoteStore.setState({ races: [race] });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });
    // 不只是「看得见」—— 点了必须真发 resume（否则又退回本次事故的形态）
    expect(callMock).toHaveBeenCalledWith('race.resume', { raceId: race.id }, 15_000);
  });
});

/**
 * 2026-09-30 用户三问的手机端锚点（与桌面同批）。
 */
describe('MobileRaceStatusPill · 徽标短名 / 阶段累积计时', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ races: [], refreshRaces: vi.fn().mockResolvedValue(undefined) });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('① 展开行去除同义冗余徽标方块，直接展示角色全名，避免双字挤压折行与「者」「计」残片', async () => {
    const race = makeRace({ stage: 'building', roles: { builder: { engine: 'codex' }, auditor: { engine: 'kimi' } }, sessions: { builder: 'sb', auditor: 'sa' } });
    useRemoteStore.setState({ races: [race] });
    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    // 展开
    await act(async () => {
      container.querySelector('button')?.click();
    });
    const spans = Array.from(container.querySelectorAll('span')).map((el) => el.textContent?.trim());
    expect(spans).not.toContain('者');
    expect(spans).not.toContain('计');
    expect(container.textContent).toContain('执行者');
  });

  it('② 走针 = 阶段累积 AI 时间（继续后从累计值起算）', async () => {
    const race = makeRace({
      stage: 'building',
      stats: { building: { durationMs: 90_000, inputTokens: 0, outputTokens: 0 } },
      stageAt: Date.now() - 2_000,
    } as never);
    useRemoteStore.setState({ races: [race] });
    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    // 累计 90s + 在飞 ~2s；旧实现只显示 ~2s
    expect(container.textContent ?? '').toMatch(/1:3\d/);
  });
});

describe('MobileRaceStatusPill · 完赛态原地展开产物列表与查看/引用闭环', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      drafts: {},
      raceArtifacts: {
        'race-done-1:finalPlan': '# 最终实施方案\n\n已交付代码',
      },
      refreshRaces: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('完赛态点击横条是在原地展开产物列表，不直接弹抽屉；每行配备「查看」与「引用」', async () => {
    const race = makeRace({
      id: 'race-done-1',
      stage: 'done',
      hasFinalPlan: true,
      finalPlanVersion: 1,
      artifacts: { planA: true, planB: true, rebuttalA: true },
      audit: { passed: true, issues: ['无安全缺陷'], hasBody: true },
    });
    useRemoteStore.setState({ races: [race] });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    // 点击横条展开
    const toggleBtn = container.querySelector('button');
    expect(toggleBtn).toBeTruthy();
    // 折叠箭头统一挂在**行尾尾标槽**（2026-11-08 桌面/移动端对齐收口）：行首只留
    // 唯一 20px 类别图标槽，整行点击语义不变。
    expect(toggleBtn?.firstElementChild?.className ?? '').toContain('h-5 w-5');
    expect(container.querySelector('.lucide-chevron-right')).not.toBeNull();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      toggleBtn!.click();
    });
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');

    // 原地展开的内容中呈现所有各环节产物
    const text = container.textContent ?? '';
    expect(text).toContain('最终方案 v1');
    expect(text).toContain('方案 A');
    expect(text).toContain('方案 B');
    expect(text).toContain('A 的反驳');
    expect(text).toContain('独立审计');

    // 每行有「查看」与「引用到对话」
    expect(text).toContain('查看');
    expect(text).toContain('引用到对话');
  });

  it('点击行的「引用到对话」直接将产物引用追加到输入框草稿并 Toast 提示', async () => {
    const race = makeRace({
      id: 'race-done-1',
      stage: 'done',
      hasFinalPlan: true,
      finalPlanVersion: 1,
    });
    const toastMock = vi.fn();
    useRemoteStore.setState({ races: [race], showToast: toastMock });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    // 点击展开
    await act(async () => {
      container.querySelector('button')?.click();
    });

    // 找到「引用到对话」按钮并点击
    const quoteBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('引用到对话'),
    );
    expect(quoteBtn).toBeTruthy();

    await act(async () => {
      quoteBtn!.click();
    });

    // 草稿已被写入
    const draft = useRemoteStore.getState().drafts['sess-host'];
    expect(draft).toContain('最终方案 v1');
    expect(draft).toContain('已交付代码');
    expect(toastMock).toHaveBeenCalledWith('已引用产物到输入框草稿');
  });
});
