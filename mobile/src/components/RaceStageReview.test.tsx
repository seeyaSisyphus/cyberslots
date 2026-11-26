// @vitest-environment jsdom
/**
 * RaceStageReview / MobileRaceRoleCard / 3s 武装确认按钮测试：
 * - EliminateLaneButton & StopRoleButton 统一走 useArmedConfirm 3s 原地二段确认；
 * - EliminateLaneButton 在 isDesignatedTarget=true 时提示剔除会转为人工选策略；
 * - MobileRaceRoleCard 在 stage='done' 时按 terminalRoleState 区分 finished / stopped / skipped 三态。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceRole } from '@shared/race';
import type { RaceRoleViewModel, RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';
import { EliminateLaneButton, MobileRaceRoleCard, StopRoleButton } from './RaceStageReview';
import { useI18nStore } from '../i18n';

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  options: MakeTestRaceViewModelOptions = {},
  roleViewPatches?: Partial<Record<RaceRole, Partial<RaceRoleViewModel>>>,
): RaceViewModel<string> {
  const vm = makeTestRaceViewModel(
    {
      id: 'race-review-1',
      prompt: '终态与武装按钮测试',
      stage: 'done',
      outcome: 'aborted',
      delivered: false,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    {},
    { includeBodies: false, ...options },
  );
  if (!roleViewPatches) return vm;
  const roleViews = { ...vm.roleViews };
  for (const [role, patch] of Object.entries(roleViewPatches)) {
    const key = role as RaceRole;
    if (patch && roleViews[key]) {
      roleViews[key] = { ...roleViews[key]!, ...patch };
    }
  }
  return { ...vm, roleViews };
}

describe('RaceStageReview · 武装确认与终态角色卡', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('EliminateLaneButton：首次点击武装 3s 后自动复位，二次点击触发回调；预设选手提示转人工', async () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();

    await act(async () => {
      root.render(<EliminateLaneButton onConfirm={onConfirm} isDesignatedTarget resetKey="r1:planning:racerA" />);
    });

    const btn = container.querySelector('button')!;
    expect(btn.textContent).toContain('剔除');

    await act(async () => {
      btn.click();
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(btn.textContent).toContain('确认剔除？将转为人工选策略');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(btn.textContent).toContain('剔除');
    expect(btn.textContent).not.toContain('确认剔除');

    await act(async () => {
      btn.click();
    });
    await act(async () => {
      btn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('StopRoleButton：3s 武装确认并在 resetKey 变更时复位', async () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();

    await act(async () => {
      root.render(<StopRoleButton onConfirm={onConfirm} resetKey="r1:racerA" />);
    });

    const btn = container.querySelector('button')!;
    await act(async () => {
      btn.click();
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(btn.textContent).toContain('确认停止？');

    await act(async () => {
      root.render(<StopRoleButton onConfirm={onConfirm} resetKey="r1:racerB" />);
    });
    expect(container.querySelector('button')!.textContent).not.toContain('确认停止？');

    await act(async () => {
      container.querySelector('button')!.click();
    });
    await act(async () => {
      container.querySelector('button')!.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('MobileRaceRoleCard（stage=done）：正确渲染 finished / stopped / skipped 三态，skipped 灰置且不可点击', async () => {
    const race = makeRace(
      {},
      { sessionStatuses: { racerA: 'idle', racerB: 'idle' } },
      {
        racerA: { memberStatus: 'finished', terminalRoleState: 'finished', hasSession: true },
        racerB: { memberStatus: 'stopped', terminalRoleState: 'stopped', hasSession: true },
        judge: { memberStatus: 'waiting', terminalRoleState: 'skipped', hasSession: false },
      },
    );
    const openA = vi.fn();
    const openB = vi.fn();
    const openJudge = vi.fn();

    await act(async () => {
      root.render(
        <div>
          <MobileRaceRoleCard race={race} role="racerA" onOpen={openA} />
          <MobileRaceRoleCard race={race} role="racerB" onOpen={openB} />
          <MobileRaceRoleCard race={race} role="judge" onOpen={openJudge} />
        </div>,
      );
    });

    const cardA = container.querySelector<HTMLElement>('[data-terminal-state="finished"]')!;
    const cardB = container.querySelector<HTMLElement>('[data-terminal-state="stopped"]')!;
    const cardJudge = container.querySelector<HTMLElement>('[data-terminal-state="skipped"]')!;

    expect(cardA.textContent).toContain('已冲线');
    expect(cardB.textContent).toContain('已中止');
    expect(cardB.querySelector('span.bg-warn')).not.toBeNull();
    expect(cardJudge.textContent).toContain('未执行');
    expect(cardJudge.className).toContain('opacity-60');
    expect(cardJudge.getAttribute('aria-disabled')).toBe('true');
    expect(cardJudge.querySelector('span.bg-warn')).toBeNull();
    expect(cardJudge.querySelector('svg.lucide-maximize2')).toBeNull();

    await act(async () => {
      cardA.click();
      cardB.click();
      cardJudge.click();
    });

    expect(openA).toHaveBeenCalledTimes(1);
    expect(openB).toHaveBeenCalledTimes(1);
    expect(openJudge).not.toHaveBeenCalled();
  });

  it('MobileRaceRoleCard waitN 统计包含 accepted 与 queued_after_turn 两种在途状态', async () => {
    const race = makeRace(
      { stage: 'building' },
      { sessionStatuses: { builder: 'running' } },
      {
        builder: {
          memberStatus: 'running',
          pendingSteers: [
            {
              id: 's-acc',
              sessionId: 'sb',
              text: 'one',
              attachmentCount: 0,
              createdAt: 1,
              status: 'accepted',
              confirmable: true,
              cancellable: true,
            },
            {
              id: 's-q',
              sessionId: 'sb',
              text: 'two',
              attachmentCount: 0,
              createdAt: 2,
              status: 'queued_after_turn',
              mode: 'after_turn',
              confirmable: true,
              cancellable: true,
            },
          ],
        },
      },
    );

    await act(async () => {
      root.render(<MobileRaceRoleCard race={race} role="builder" onOpen={vi.fn()} />);
    });

    expect(container.textContent).toContain('2 条待读取');
  });
});
