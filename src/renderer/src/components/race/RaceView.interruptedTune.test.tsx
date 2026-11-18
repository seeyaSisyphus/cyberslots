// @vitest-environment jsdom
/**
 * 打断横幅「调整角色」入口回归 —— 2026-10-05 用户报障。
 *
 * 报障现场：赛马被应用重启打断（`interrupted=true` 且 `error` 为空，见
 * `RaceManager.loadPersisted`：非 judging/done 一律置 interrupted、不写 error），
 * 停在审计阶段，顶部只有「⚠ 被应用重启打断… ▶ 继续赛马」。而「⚙ 调整角色」此前
 * 只挂在**错误横幅**上（门 = `error`），重启后 error 为空 → 横幅不渲染 → 用户
 * 够不着「换审计员」，只能沿用同一审计员重跑。审计是本流程唯一「审计员连续不交卷
 * 即整场停摆」的环节，换审计员是解卡刚需（契约 74 / 94 / 271）。
 *
 * 本组锁三件事：① 审计阶段被打断（无 error）→ 横幅出现「调整角色」且点击即 openTune；
 * ② 非审计阶段不出现（与手机端同门）；③ 审计停摆（interrupted+error）不在打断横幅
 * 重复出现 —— 该态由错误横幅的 ⚙ 覆盖，全页恰一个入口。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';

import RaceView from './RaceView';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

const roots: Root[] = [];

function race(over: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r-int',
    prompt: '看 dsh 源码，快速迭代功能',
    cwd: 'D:/repo',
    stage: 'auditing',
    interrupted: true,
    roles: {
      racerA: { engine: 'codex', modelId: 'm' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'm' },
      builder: { engine: 'codex', modelId: 'm' },
      auditor: { engine: 'kimi', modelId: 'k3-256k' },
    },
    sessions: { auditor: 's-auditor' },
    artifacts: {},
    annotations: [],
    finalPlanVersion: 0,
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });
}

beforeEach(() => {
  // 审计现场泳道会水合角色会话（hydrateSession）；RoleTuneDialog 挂载时会经
  // useEngineCatalogs 拉引擎配置与模型目录。缺 IPC 桩会中断水合 / 触发
  // unhandled rejection 把退出码打成 1（AGENTS.md「测试基建自检」，与
  // RaceView.repairReview.test 同因）。
  window.cyberslots = {
    ...window.cyberslots,
    raceGet: vi.fn().mockResolvedValue(null),
    sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    // refreshEngineConfigs → applySnapshot 会读满整个快照结构，缺字段会在 .then 内抛错
    // （→ unhandled rejection）；给一份最小完整快照。
    engineConfigsGet: vi.fn().mockResolvedValue({
      codex: { catalogModels: [], reasoningEffort: '', model: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
      kimi: { providers: [], exists: false },
      claude: { modelLabels: null, installed: false },
      opencode: { installed: false },
      'omp': { installed: false },
      dsh: { installed: false },
      pi: { installed: false, models: [] },
    }),
    opencodeCatalogGet: vi.fn().mockResolvedValue({ models: [], defaults: {} }),
    ompCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
    dshCatalogGet: vi.fn().mockResolvedValue({ models: [], presets: [] }),
  };
  useChatStore.setState({ sessions: [], activeSessionId: null, ui: {} });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(g: RaceViewModel): Promise<HTMLDivElement> {
  useRaceStore.setState({ races: { [g.id]: g }, activeRaceId: g.id, tuneOpen: false, errorDismissed: {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<RaceView raceId={g.id} />);
  });
  return container;
}

/** 横幅里的「调整角色」按钮（文案含「调整角色」；与错误横幅的 ⚙ 同文案）。 */
function tuneButtons(c: HTMLDivElement): HTMLButtonElement[] {
  return Array.from(c.querySelectorAll('button')).filter((b) =>
    (b.textContent ?? '').includes('调整角色'),
  ) as HTMLButtonElement[];
}
function tuneButton(c: HTMLDivElement): HTMLButtonElement | undefined {
  return tuneButtons(c)[0];
}

describe('RaceView · 打断横幅的调整角色入口', () => {
  it('审计阶段被打断 → 横幅出现「调整角色」，点击即打开调校弹窗', async () => {
    const c = await mount(race({ stage: 'auditing', interrupted: true }));

    // 打断横幅在（error 为空，错误横幅不渲染 —— 这正是报障现场）
    expect(c.textContent).toContain('被应用重启打断');
    expect(c.textContent).not.toContain('审计员未输出裁决行');

    const btn = tuneButton(c);
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });
    expect(useRaceStore.getState().tuneOpen).toBe(true);
  });

  it('执行阶段被打断 → 也出现「调整角色」（单一真源覆盖全部环节，不再只修审计）', async () => {
    const c = await mount(race({ stage: 'building', interrupted: true }));

    expect(c.textContent).toContain('被应用重启打断');
    expect(tuneButton(c)).toBeTruthy();
  });

  it('用户手动停止（error + interrupted）→ 不显示重启文案；✕ 后改用中性「已停下」', async () => {
    // 2026-10-27 用户报障：点泳道 ■ 停选手 B，横幅却说「被应用重启打断」。
    // 修法：失败收尾（race.error 存在）时中断横幅用中性文案；错误横幅可见期间
    // 中断横幅让位（与手机端同一门）。
    const msg = '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）';
    const c = await mount(race({ stage: 'building', error: msg }));

    expect(c.textContent).toContain('已手动停止');
    expect(c.textContent).not.toContain('被应用重启打断');

    // 关掉错误横幅 → 打断横幅接管（入口不灭），但文案是中性「已停下」。
    await act(async () => {
      useRaceStore.getState().dismissError();
    });
    expect(c.textContent).toContain('此赛马已停下');
    expect(c.textContent).not.toContain('被应用重启打断');
    expect(tuneButton(c)).toBeTruthy();
  });

  it('无可调角色的环节（config）被打断 → 不出现「调整角色」', async () => {
    const c = await mount(race({ stage: 'config', interrupted: true }));

    expect(c.textContent).toContain('被应用重启打断');
    expect(tuneButton(c)).toBeUndefined();
  });

  it('审计停摆（interrupted + error）→ 全页恰一个「调整角色」（不重复渲染）', async () => {
    // safe() 审计停摆分支同时落 error 与 interrupted。失败收尾（error 在场）时
    // 中断横幅必须让位给错误横幅 —— 否则同一 CTA 出现两次，且「被应用重启打断」
    // 的文案与真实原因不符（2026-10-27 起按 error 是否存在区分）。
    const c = await mount(
      race({
        stage: 'auditing',
        interrupted: true,
        error: '审计员未输出裁决行，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）',
      }),
    );

    expect(c.textContent).toContain('审计员未输出裁决行');
    expect(c.textContent).not.toContain('被应用重启打断');
    expect(tuneButtons(c)).toHaveLength(1);
  });

  it('裁判阶段被打断（JudgePanel 自带 ⚙）→ 全页恰一个，不双份', async () => {
    // judging 打断态下 JudgePanel 的 AdoptStep 仍渲染且自带 ⚙（门 = !adopt）——
    // 若打断横幅也加 ⚙，同一弹窗出现两个入口（手机端 RaceDecisionCard 打断即 null，
    // 不会重复，双端会 1 vs 2 不对称）。
    const c = await mount(race({ stage: 'judging', interrupted: true, adopt: undefined }));

    expect(c.textContent).toContain('被应用重启打断');
    expect(tuneButtons(c)).toHaveLength(1);
  });
});
