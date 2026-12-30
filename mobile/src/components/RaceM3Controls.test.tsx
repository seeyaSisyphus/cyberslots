// @vitest-environment jsdom
/**
 * RaceM3Controls + MobileHostRaceLock + MobileRaceAuditReopen 组件回归测试（§4.1b / §4.2 / §4.3A / §4.3B / §4.4）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestRaceViewModel } from '@test/raceViewModelFixture';
import type { RaceViewModel } from '@shared/raceViewModel';
import { resolveBuilderSwapRollbackState } from '@shared/raceM3Ui';
import { useI18nStore } from '../i18n';
import RaceAuditCard from './RaceAuditCard';
import {
  MobileBuilderHandoverBar,
  MobileCwdConflictNotice,
  MobileHostRaceLockBanner,
  MobileMidRacePreJudgeBar,
  MobileRaceMenuRows,
} from './RaceM3Controls';
import { useRemoteStore } from '../store/remoteStore';

const roots: Root[] = [];

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
});

function mount(node: JSX.Element): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return el;
}

afterEach(() => {
  while (roots.length) {
    const r = roots.pop()!;
    act(() => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function makeUndeliveredVm(): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'r-undeliv',
      prompt: 'Fix auth bug',
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      repairRound: 2,
      maxRepairRounds: 2,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'kimi', modelId: 'k3' },
      },
      sessions: { builder: 's-b', auditor: 's-u' },
      audit: { passed: false, issues: ['Missing edge test'], body: 'FAIL' },
      finalPlan: '# Plan',
      finalPlanVersion: 1,
    },
    {},
    { includeBodies: false },
  );
}

describe('Mobile RaceM3Controls & RaceAuditCard §4.1b–§4.4', () => {
  it('RaceAuditCard undelivered 渲染追加轮数步进器 / 续修 / 换执行者续修，支持 cwd 冲突二级确认', async () => {
    const reopenSpy = vi.fn().mockResolvedValue(false);
    useRemoteStore.setState({
      reopenRace: reopenSpy,
      raceLastCwdConflict: { raceId: 'r-undeliv', action: 'reopen', seq: 1 },
    } as never);
    const onSwapBuilder = vi.fn();
    const el = mount(
      <RaceAuditCard race={makeUndeliveredVm()} onViewArtifact={vi.fn()} onSwapBuilder={onSwapBuilder} />,
    );

    expect(el.querySelector('[data-testid="mobile-reopen-rounds-value"]')?.textContent).toBe('2');
    const plusBtn = Array.from(el.querySelectorAll('button')).find((b) => b.getAttribute('aria-label')?.endsWith('+'))!;
    act(() => {
      plusBtn.click();
    });
    expect(el.querySelector('[data-testid="mobile-reopen-rounds-value"]')?.textContent).toBe('3');

    const resumeBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('3'))!;
    await act(async () => {
      resumeBtn.click();
    });
    expect(reopenSpy).toHaveBeenCalledWith('r-undeliv', { addRounds: 3 });
    expect(el.querySelector('[data-testid="mobile-race-cwd-conflict"]')).not.toBeNull();

    const swapBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('换执行者续修'))!;
    act(() => {
      swapBtn.click();
    });
    expect(onSwapBuilder).toHaveBeenCalledWith(3);
  });

  it('MobileBuilderHandoverBar 在 4 条件满足时呈现、支持不可回退禁用与文件截断计数一致（fileCount=12, files=6）', () => {
    const vm = makeTestRaceViewModel(
      {
        id: 'r-swap',
        stage: 'repairing',
        roles: { builder: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { builder: 's-b1' },
      },
      undefined,
      { includeBodies: false },
    );
    vm.roleViews.builder = {
      role: 'builder',
      memberStatus: 'waiting',
      finished: false,
      active: true,
      hasSession: true,
      presetLocked: false,
      canStop: false,
      canRetry: false,
      canTune: true,
      canEliminate: false,
      builderChangeSummary: {
        fileCount: 12,
        canRollback: false,
        unavailableReason: '存在手动未交集改动',
        files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
      },
    };
    const state = resolveBuilderSwapRollbackState(
      { ...vm, surfaceCanReopen: false },
      ['builder'],
      { engine: 'kimi', modelId: 'k3' },
    );
    const onModeChange = vi.fn();
    const el = mount(<MobileBuilderHandoverBar state={state} mode="keep" onModeChange={onModeChange} />);
    const revertBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('清空前任改动重做'))!;
    expect(revertBtn.hasAttribute('disabled')).toBe(true);
    expect(el.textContent).toContain('存在手动未交集改动');

    const toggleBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('查看涉及文件'))!;
    expect(toggleBtn.textContent).toContain('查看涉及文件（12）');
    act(() => {
      toggleBtn.click();
    });
    expect(el.textContent).toContain('a.ts');
    expect(el.textContent).toContain('f.ts');
    expect(el.textContent).toContain('等共 6 个文件');
  });

  it('MobileMidRacePreJudgeBar, MobileHostRaceLockBanner, MobileCwdConflictNotice, MobileRaceMenuRows 交互完整', () => {
    const onModeChange = vi.fn();
    const onStrategyChange = vi.fn();
    const elPre = mount(
      <MobileMidRacePreJudgeBar
        mode="designate"
        designateStrategy="adoptA"
        designateComment=""
        hasRacerC={false}
        onModeChange={onModeChange}
        onStrategyChange={onStrategyChange}
        onCommentChange={vi.fn()}
      />,
    );
    expect(elPre.querySelector('[data-testid="mobile-race-mid-prejudge"]')).not.toBeNull();

    const onUnlock = vi.fn();
    const elLock = mount(<MobileHostRaceLockBanner onUnlockOnce={onUnlock} />);
    expect(elLock.textContent).toContain('宿主发送已暂停');
    expect(elLock.textContent).not.toContain('补充指令');
    const lockButtons = Array.from(elLock.querySelectorAll('button'));
    expect(lockButtons).toHaveLength(1);
    const unlockBtn = lockButtons[0]!;
    expect(unlockBtn.textContent).toContain('本阶段放行');
    act(() => {
      unlockBtn.click();
    });
    expect(onUnlock).toHaveBeenCalledTimes(1);

    const onWait = vi.fn();
    const onProceed = vi.fn();
    const elConf = mount(<MobileCwdConflictNotice onWait={onWait} onProceed={onProceed} />);
    act(() => {
      Array.from(elConf.querySelectorAll('button'))[0]!.click();
      Array.from(elConf.querySelectorAll('button'))[1]!.click();
    });
    expect(onWait).toHaveBeenCalledTimes(1);
    expect(onProceed).toHaveBeenCalledTimes(1);

    const onClone = vi.fn();
    const doneRace = makeUndeliveredVm();
    const elMenuBusy = mount(
      <MobileRaceMenuRows
        unfinishedRaceId="r-running"
        doneRaces={[doneRace]}
        lastFinishedRaceId={doneRace.id}
        onOpenRaceFire={vi.fn()}
        onCloneRace={onClone}
        onClose={vi.fn()}
      />,
    );
    const cloneDisabled = elMenuBusy.querySelector('button[aria-label="复用此配置发起新赛马"]') as HTMLButtonElement;
    expect(cloneDisabled.disabled).toBe(true);
    expect(elMenuBusy.textContent).toContain('未交付');

    // designate 剔除已淘汰选手 + 历史列表展示全 4 种终局标签
    const elPreElim = mount(
      <MobileMidRacePreJudgeBar
        mode="designate"
        designateStrategy="adoptB"
        designateComment=""
        hasRacerC
        eliminated={['racerA']}
        onModeChange={vi.fn()}
        onStrategyChange={vi.fn()}
        onCommentChange={vi.fn()}
      />,
    );
    const selectTrigger = Array.from(elPreElim.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('采纳 B'),
    )!;
    act(() => {
      selectTrigger.click();
    });
    const sheetButtons = Array.from(document.body.querySelectorAll('button'))
      .filter((b) => !elPreElim.contains(b) && !elPre.contains(b))
      .map((b) => b.textContent?.trim() ?? '');
    const sheetText = document.body.textContent ?? '';
    expect(sheetButtons).not.toContain('采纳 A');
    expect(sheetButtons).toContain('采纳 B');
    expect(sheetButtons).toContain('采纳 C');
    expect(sheetText).toContain('融合采纳');
    expect(sheetText).toContain('直接采纳');

    const deliveredVm = makeTestRaceViewModel({ id: 'm-d', prompt: 'D', stage: 'done', outcome: 'delivered', delivered: true }, {}, { includeBodies: false });
    const overriddenVm = makeTestRaceViewModel({ id: 'm-o', prompt: 'O', stage: 'done', outcome: 'overridden', delivered: true, auditOverridden: true }, {}, { includeBodies: false });
    const abortedVm = makeTestRaceViewModel({ id: 'm-a', prompt: 'A', stage: 'done', outcome: 'aborted', delivered: false }, {}, { includeBodies: false });
    const elOutcomes = mount(
      <MobileRaceMenuRows
        unfinishedRaceId={null}
        doneRaces={[deliveredVm, overriddenVm, abortedVm]}
        lastFinishedRaceId={deliveredVm.id}
        onOpenRaceFire={vi.fn()}
        onCloneRace={onClone}
        onClose={vi.fn()}
      />,
    );
    expect(elOutcomes.textContent).toContain('已交付');
    expect(elOutcomes.textContent).toContain('已交付（人工放行）');
    expect(elOutcomes.textContent).toContain('已中止');
  });
});
