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

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';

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
import { readRaceRailDismissed, resetRaceRailDismissed } from '../store/raceRailDismiss';
import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';



beforeEach(() => {
  resetMobileInteractionStateForTest();
});

const _globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<string>> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'race-pill-1',
      prompt: '通读代码并设计架构',
      stage: 'planning',
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
        judge: { engine: 'codex' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
      artifacts: { planA: '1', planB: '1' },
      parentSessionId: 'sess-host',
      stageAt: Date.now() - 60_000,
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    vmOverrides as Partial<RaceViewModel>,
    {
      includeBodies: false,
      sessionStatuses: { racerA: 'idle', racerB: 'idle', judge: 'running' },
      ...options,
    },
  );
}

describe('MobileRaceStatusPill · Rail 行条行星 Loading 与排版重构测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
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
      raceViewModels: { [race.id]: race },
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

    // 3. 契约 49 纯净化：赛马图标纯净常驻，不带引力星轨圆环与 .engine-orbit-ring 公转群
    const orbit = container.querySelector('circle[r="14"]');
    expect(orbit).toBeNull();
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();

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

    // 5. 未完赛态：无 ↗ 双箭头、整行点击直达赛马页（原地展开只对完赛态开放，契约 576）
    expect(container.querySelector('.lucide-arrow-up-right')).toBeNull();
    expect(container.querySelector('button[aria-expanded]')).toBeNull();
    const rowBtn = container.querySelector<HTMLButtonElement>('.swipe-track button');
    location.hash = '';
    await act(async () => {
      rowBtn?.click();
    });
    expect(location.hash).toBe(`#${`race/${race.id}`}`);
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
      raceViewModels: {},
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
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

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
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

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
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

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
    useRemoteStore.setState({ races: [], raceViewModels: {}, refreshRaces: vi.fn().mockResolvedValue(undefined) });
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

  it('① 未完赛与需处理态点击整行或最右箭头直达赛马页，主行无 ↗ 小图标；打断态点「继续」只触发 resume', async () => {
    const callMock = vi.spyOn(client, 'call').mockResolvedValue(null as never);
    const race = makeRace({ stage: 'building', interrupted: true, error: '阶段失败' });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    location.hash = '';

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    // 无 ↗ 小图标；右侧只剩唯一的微箭头
    expect(container.querySelector('.lucide-arrow-up-right')).toBeNull();
    expect(container.querySelectorAll('.lucide-chevron-right').length).toBe(1);

    // 点「继续」只触发 resume，不跳转赛马页
    const resumeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '继续',
    );
    expect(resumeBtn).toBeTruthy();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(callMock).toHaveBeenCalledWith('race.resume', { raceId: race.id }, 15_000);
    expect(location.hash).toBe('');

    // 点整行主体直达赛马页
    const rowBtn = container.querySelector<HTMLButtonElement>('.swipe-track button');
    await act(async () => {
      rowBtn?.click();
    });
    expect(location.hash).toBe(`#${`race/${race.id}`}`);

    // 点最右侧尾标箭头同样直达赛马页
    location.hash = '';
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const chevronBtn = buttons[buttons.length - 1];
    await act(async () => {
      chevronBtn?.click();
    });
    expect(location.hash).toBe(`#${`race/${race.id}`}`);
  });

  it('①b 未交付终态（含已产出最终方案但修复预算耗尽）点击整行直达赛马页处理', async () => {
    const undelivered = makeRace({
      id: 'race-undelivered-1',
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      finalPlan: 'plan',
      finalPlanVersion: 1,
    });
    useRemoteStore.setState({ raceViewModels: { [undelivered.id]: undelivered } });
    location.hash = '';

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    expect(container.querySelector('button[aria-expanded]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.swipe-track button')?.click();
    });
    expect(location.hash).toBe('#race/race-undelivered-1');
  });

  it('② 走针 = 阶段累积 AI 时间（继续后从累计值起算）', async () => {
    const race = makeRace({
      stage: 'building',
      stats: { building: { durationMs: 90_000, inputTokens: 0, outputTokens: 0 } },
      stageAt: Date.now() - 2_000,
    });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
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
  // 本组把 store 的 toast 动作换成 mock 供「引用」用例断言；afterEach 必须还原，
  // 否则后续用例组永远拿不到 Toast（跨组污染）。
  const realShowToast = useRemoteStore.getState().showToast;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
      drafts: {},
      draftSelections: {},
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
    // 还原真实 showToast：本组把 store 的 toast 动作换成了 mock（供「引用」用例断言），
    // 不还原会连带让后续用例组永远拿不到 Toast（跨组污染）。
    useRemoteStore.setState({ showToast: realShowToast });
    vi.restoreAllMocks();
  });

  it('完赛态点击横条是在原地展开产物列表，不直接弹抽屉；每行配备「查看」与「引用」', async () => {
    const race = makeRace({
      id: 'race-done-1',
      stage: 'done',
      delivered: true,
      finalPlan: 'plan',
      finalPlanVersion: 1,
      artifacts: { planA: '1', planB: '1', rebuttalA: '1' },
      audit: { passed: true, issues: ['无安全缺陷'], body: 'full' },
    }, {
      hasContextSeed: true,
      contextSeedCount: 1,
    });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    // 点击横条展开（完赛态是唯一保留原地展开的档位）
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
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

    // 选手行合并方案与反驳为单行；零 emoji
    const rows = Array.from(container.querySelectorAll('[data-mobile-race-artifact-row]')).map((el) =>
      el.getAttribute('data-mobile-race-artifact-row'),
    );
    expect(rows).toEqual(['finalPlan', 'racerA', 'racerB', 'audit']);
    const text = container.textContent ?? '';
    expect(text).toContain('最终方案 v1');
    expect(text).toContain('选手 A');
    expect(text).toContain('选手 B');
    expect(text).toContain('方案');
    expect(text).toContain('反驳');
    expect(text).toContain('独立审计');
    expect(text).not.toContain('带入 1 条上下文');
    expect(text).not.toContain('📋');
    expect(text).not.toContain('🏎');
    expect(text).not.toContain('⚔');

    // 单文档行有「查看」与「引用」；主行无 ↗ 双箭头，展开区底部给「打开赛马视图」直达入口
    expect(container.querySelector('.lucide-arrow-up-right')).toBeNull();
    expect(text).toContain('查看');
    expect(text).toContain('引用');
    expect(text).toContain('打开赛马视图');

    // 选手 A 同时有方案和反驳：点「引用 ▾」菜单可选「引用反驳」
    const triggerA = container.querySelector<HTMLButtonElement>('[data-mobile-race-quote-trigger="racerA"]')!;
    expect(triggerA).not.toBeNull();
    expect(triggerA.querySelector('.lucide-message-square-plus')).not.toBeNull();
    await act(async () => {
      triggerA.click();
    });
    const menuA = document.querySelector('[data-mobile-race-quote-menu="racerA"]');
    expect(menuA).not.toBeNull();
    expect(menuA!.textContent).toContain('引用方案');
    expect(menuA!.textContent).toContain('引用反驳');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('[data-mobile-race-quote-menu="racerA"]')).toBeNull();

    const openRaceBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('打开赛马视图'),
    );
    expect(openRaceBtn).toBeTruthy();
    location.hash = '';
    await act(async () => {
      openRaceBtn!.click();
    });
    expect(location.hash).toBe('#race/race-done-1');
  });

  it('点击「查看」打开居中弹窗并展示对应产物正文', async () => {
    const race = makeRace({
      id: 'race-done-1',
      stage: 'done',
      delivered: true,
      finalPlan: 'plan',
      finalPlanVersion: 1,
    });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
    });

    const finalPlanRow = container.querySelector('[data-mobile-race-artifact-row="finalPlan"]');
    const viewBtn = Array.from(finalPlanRow?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent?.trim() === '查看',
    );
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn!.click();
    });

    const dialog = document.querySelector('[data-testid="race-artifact-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.textContent).toContain('最终实施方案');
    expect(dialog?.textContent).toContain('已交付代码');

    const closeBtn = dialog?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(document.querySelector('[data-testid="race-artifact-dialog"]')).toBeNull();
  });

  it('换场（race.id 变化）不沿用上一场的展开态，新场回到默认收起', async () => {
    const raceA = makeRace({ id: 'race-a', stage: 'done', delivered: true, finalPlan: 'plan', finalPlanVersion: 1 });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [raceA.id]: raceA } });
    });
    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    expect(container.textContent ?? '').toContain('通读代码并设计架构');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
    });
    expect(container.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');

    const raceB = makeRace({
      id: 'race-b',
      prompt: '第二场赛马',
      stage: 'done',
      delivered: true,
      finalPlan: 'plan',
      finalPlanVersion: 1,
    });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [raceB.id]: raceB } });
    });
    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    expect(container.textContent ?? '').toContain('第二场赛马');
    expect(container.textContent ?? '').not.toContain('通读代码并设计架构');
    expect(container.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('点击行的「引用到对话」注入 race_artifact 魔法贴进草稿而非裸填 markdown 原文，且同产物去重', async () => {
    const race = makeRace({
      id: 'race-done-1',
      stage: 'done',
      delivered: true,
      finalPlan: 'plan',
      finalPlanVersion: 1,
    });
    const toastMock = vi.fn();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, showToast: toastMock });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    // 点击展开
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
    });

    // 找到「引用」（aria-label="引用到对话"）按钮并点击两次
    const quoteBtn = container.querySelector<HTMLButtonElement>(
      '[data-mobile-race-artifact-row="finalPlan"] button[aria-label="引用到对话"]',
    );
    expect(quoteBtn).toBeTruthy();

    await act(async () => {
      quoteBtn!.click();
    });
    await act(async () => {
      quoteBtn!.click();
    });

    // 裸文本 drafts 不再被塞进 markdown 原文；draftSelections 去重存成魔法贴
    expect(useRemoteStore.getState().drafts['sess-host'] ?? '').toBe('');
    const sels = useRemoteStore.getState().draftSelections['sess-host'];
    expect(sels).toHaveLength(1);
    expect(sels?.[0]).toMatchObject({
      kind: 'race_artifact',
      raceId: 'race-done-1',
      artifactKind: 'finalPlan',
      title: '最终方案 v1',
      roleLabel: '裁判',
      text: '# 最终实施方案\n\n已交付代码',
    });
    expect(toastMock).toHaveBeenCalledWith('已引用产物到输入框草稿');
  });
});

describe('MobileRaceStatusPill · SwipeRail 左滑隐藏、撤销与变更复活', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    // 模块级隐藏记忆跨用例不自动重置：显式清账，否则上一个用例的隐藏态会污染下一个。
    resetRaceRailDismissed();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
      toast: null,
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
    localStorage.clear();
    vi.restoreAllMocks();
  });

  async function swipeToReveal(): Promise<void> {
    const track = container.querySelector('.swipe-track') as HTMLDivElement | null;
    expect(track).not.toBeNull();
    await act(async () => {
      track!.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 200, clientY: 100 } as unknown as Touch],
        }),
      );
      track!.dispatchEvent(
        new TouchEvent('touchmove', {
          bubbles: true,
          cancelable: true,
          touches: [{ clientX: 165, clientY: 100 } as unknown as Touch],
        }),
      );
      track!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
  }

  it('★ 进行中左滑可隐藏：210ms 后落库、弹 Toast，有新进展时自动重现', async () => {
    const race = makeRace({ stage: 'planning', prompt: '竞速规划架构', updatedAt: 2000 });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    expect(container.querySelector('[data-swipe-disabled]'), '进行中赛马也必须允许左滑隐藏').toBeNull();

    await swipeToReveal();
    const hideBtn = container.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement | null;
    expect(hideBtn).not.toBeNull();
    await act(async () => {
      hideBtn!.click();
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    const expectedSig = race.noticeSignature;
    expect(readRaceRailDismissed('sess-host')).toBe(expectedSig);
    const persisted = JSON.parse(localStorage.getItem('cs.raceRailDismissed') ?? '{}') as Record<string, string>;
    expect(persisted['sess-host']).toBe(expectedSig);
    expect(container.innerHTML, '隐藏后行条必须从 DOM 消失').toBe('');
    expect(useRemoteStore.getState().toast?.message).toBe('赛马条已隐藏，有新进展时会自动出现，也可从 + 菜单进入');

    // 赛马推进（judging + awaitingDecision + updatedAt 推进）→ 自动重新出现
    const nextRace = makeRace({ stage: 'judging', prompt: '竞速规划架构', updatedAt: 5000 });
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [nextRace.id]: nextRace },
      });
    });
    expect(container.textContent).toContain('竞速规划架构');
  });

  it('★ 隐藏后点 Toast 撤销：清除隐藏键并让赛马行条重新出现', async () => {
    const race = makeRace({ stage: 'done', delivered: true, finalPlan: 'plan', finalPlanVersion: 1, updatedAt: 3000 });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    await swipeToReveal();
    await act(async () => {
      (container.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    expect(container.innerHTML).toBe('');

    const toast = useRemoteStore.getState().toast;
    expect(toast?.actionLabel).toBe('撤销');
    await act(async () => {
      toast?.onAction?.();
    });

    expect(readRaceRailDismissed('sess-host')).toBeUndefined();
    expect(container.textContent).toContain('最终方案 v1');
  });

  it('★ 210ms 离场窗口内赛马有进展：不落库、不弹「已隐藏」Toast', async () => {
    const race = makeRace({ stage: 'planning', prompt: '动态赛马', updatedAt: 2000 });
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });
    await swipeToReveal();
    await act(async () => {
      (container.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement).click();
    });

    // 210ms 动画窗口内赛马进入执行阶段 → 签名变化 → 不落库、不弹 Toast
    const nextRace = makeRace({ stage: 'building', prompt: '动态赛马', updatedAt: 2500 });
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [nextRace.id]: nextRace },
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(readRaceRailDismissed('sess-host')).toBeUndefined();
    expect(useRemoteStore.getState().toast).toBeNull();
    expect(container.textContent).toContain('动态赛马');
  });
});
