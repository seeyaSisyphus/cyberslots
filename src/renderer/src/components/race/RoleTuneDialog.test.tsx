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
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';

// 目录数据源会经 chatStore.refreshEngineConfigs 打 IPC（window.cyberslots），
// 本组只断言「列出哪些角色行」，与目录无关 —— 桩掉避免 unhandled rejection
// 污染退出码（AGENTS.md「测试基建自检」）。
vi.mock('../../hooks/useEngineCatalogs', () => ({
  useEngineCatalogs: () => ({
    snap: null,
    ocCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    modelOptions: () => [],
    defaultModel: () => '',
    effortOptions: (_e: string, modelId?: string) => (modelId === 'm-effort' ? ['low', 'high', 'xhigh'] : []),
  }),
}));

import LayerRoot from '../../layers/LayerRoot';
import RoleTuneDialog from './RoleTuneDialog';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';

const roots: Root[] = [];

const ROLES: RaceGroup['roles'] = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  racerC: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'claude', modelId: 'opus' },
};

function race(stage: RaceGroup['stage'], over: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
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
  });
}

beforeEach(() => {
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    settings: { language: 'zh', engineOrder: ['codex', 'kimi', 'claude'] } as never,
    engineAvailability: { codex: true, kimi: true, claude: true } as never,
  });
  useRaceStore.setState({
    tuneOpen: true,
    tuneOverall: false,
    tuneFocusRole: null,
    tuneReopenRounds: null,
    activeRaceId: 'r-tune',
    races: {},
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(g: RaceViewModel, overall = false): Promise<HTMLDivElement> {
  useRaceStore.setState({ tuneOpen: true, tuneOverall: overall, activeRaceId: g.id, races: { [g.id]: g } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <>
        <LayerRoot scope="window" />
        <RoleTuneDialog />
      </>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  const windowRoots = Array.from(document.body.querySelectorAll<HTMLDivElement>('[data-layer-root="window"]'));
  const windowRoot = windowRoots[windowRoots.length - 1] ?? null;
  expect(windowRoot, 'window LayerRoot 必须已挂载').not.toBeNull();
  const el = windowRoot!.querySelector<HTMLDivElement>('[data-layer-source="race.roleTune"]');
  expect(el, 'RoleTuneDialog 必须挂载在 LayerRoot(window) 上，不得退回内联').not.toBeNull();
  expect(el!.getAttribute('data-layer-scope')).toBe('window');
  return el!;
}

/** 角色行判定：角色名 span 文本恰为角色标签（hint 文案里也含角色名，必须
 *  按「整段文本 == 角色标签」的 span 判，不能用 body.includes）。 */
const hasRoleRow = (container: HTMLDivElement, label: string): boolean =>
  Array.from(container.querySelectorAll('span')).some((s) => s.textContent?.trim() === label);

describe('RoleTuneDialog 按环节可调角色', () => {
  it('独立审计 → 只列审计员（报障现场：审计角色必须可调）', async () => {
    const c = await mount(race('auditing'));
    expect(c.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    expect(hasRoleRow(c, '综合审计')).toBe(true);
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
    expect(c.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    expect(hasRoleRow(c, '综合审计')).toBe(true);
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

/**
 * 总控档（顶栏 SlidersHorizontal，契约 350 全局档）：不再按环节过滤，允许
 * 提前配置后续环节角色 —— 用户「提前更改执行选手，不用等到执行环节再改」。
 * 逐角色标注环节归属，避免把「待执行」误读成「当前在跑」。
 */
describe('RoleTuneDialog 整场总控档', () => {
  it('双规划阶段总控 → 列出全部角色（含后续执行者/审计）', async () => {
    const c = await mount(race('planning'), true);
    for (const label of ['选手 A', '选手 B', '选手 C', '裁判', '执行者', '综合审计']) {
      expect(hasRoleRow(c, label), label).toBe(true);
    }
    expect(c.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    // 环节归属徽标：选手=当前环节，执行者/审计=待执行
    const phaseOf = (role: string): string | null =>
      c.querySelector(`[data-tune-role="${role}"] [data-tune-phase]`)?.getAttribute('data-tune-phase') ?? null;
    expect(phaseOf('racerA')).toBe('current');
    expect(phaseOf('builder')).toBe('upcoming');
    expect(phaseOf('auditor')).toBe('upcoming');
  });

  it('执行阶段总控 → 选手/裁判标为已过，执行者当前、审计待执行', async () => {
    const c = await mount(race('building'), true);
    const phaseOf = (role: string): string | null =>
      c.querySelector(`[data-tune-role="${role}"] [data-tune-phase]`)?.getAttribute('data-tune-phase') ?? null;
    expect(phaseOf('racerA')).toBe('past');
    expect(phaseOf('judge')).toBe('past');
    expect(phaseOf('builder')).toBe('current');
    expect(phaseOf('auditor')).toBe('upcoming');
  });

  it('done → 总控无角色可调（updateRole 门是 NOT_DONE）', async () => {
    const c = await mount(race('done'), true);
    expect(hasRoleRow(c, '选手 A')).toBe(false);
    expect(hasRoleRow(c, '执行者')).toBe(false);
  });

  it('judging + AI 初审开启 → 列出初审行且规划阶段总控标为待执行；off/designate 不列', async () => {
    const withPre = race('judging', {
      preJudgeMode: 'suggest',
      roles: { ...ROLES, preJudge: { engine: 'kimi', modelId: 'k3' } },
    });
    const c = await mount(withPre);
    expect(hasRoleRow(c, '初审')).toBe(true);

    const planOverall = await mount(
      race('planning', {
        preJudgeMode: 'suggest',
        roles: { ...ROLES, preJudge: { engine: 'kimi', modelId: 'k3' } },
      }),
      true,
    );
    expect(hasRoleRow(planOverall, '初审')).toBe(true);
    expect(planOverall.querySelector('[data-tune-role="preJudge"] [data-tune-phase]')?.getAttribute('data-tune-phase')).toBe('upcoming');

    const off = await mount({ ...withPre, preJudgeMode: 'off' }, true);
    expect(hasRoleRow(off, '初审')).toBe(false);
  });
});

/**
 * 执行者 dsh 模式的可改性：preset 是**创建角色会话时的参数**，所以
 * 会话未创建时可调（用户「builder 都没开始呢，应该可以调整 dsh 模式」），
 * 创建后转只读锁形（给了也改不动在跑的会话）。
 */
describe('RoleTuneDialog 执行者 dsh 模式', () => {
  const withDshBuilder = (over: Partial<RaceGroup> = {}): RaceViewModel =>
    race('building', {
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'm', agentPreset: 'minimal' } },
      ...over,
    });

  it('执行者会话未创建 → 模式可切，且预选草稿里的极简模式', async () => {
    const c = await mount(withDshBuilder());
    const combos = Array.from(c.querySelectorAll('button[role="combobox"]'));
    expect(combos.some((b) => (b.textContent ?? '').includes('极简模式'))).toBe(true);
  });

  it('执行者会话已创建 → 只读锁形展示当前模式，不再给可点下拉', async () => {
    const c = await mount(withDshBuilder({ sessions: { builder: 's1' } }));
    expect(c.textContent).toContain('极简模式');
    const combos = Array.from(c.querySelectorAll('button[role="combobox"]'));
    expect(combos.some((b) => (b.textContent ?? '').includes('极简模式'))).toBe(false);
  });
});

/**
 * 保存链路：界面允许改执行者模式时，保存必须真的把 agentPreset 送到
 * `raceUpdateRole`（只断言「下拉存在」会漏掉草稿未透传的回归）。
 */
describe('RoleTuneDialog 保存链路', () => {
  it('改执行者模式为极简后保存 → raceUpdateRole 载荷带 agentPreset=minimal', async () => {
    const update = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: update,
      raceGet: async () => null,
    };
    const c = await mount(
      race('building', {
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'm', agentPreset: 'standard' } },
        sessions: {},
      } as Partial<RaceGroup>),
    );

    const row = c.querySelector('[data-tune-role="builder"]') as HTMLElement;
    const combo = Array.from(row.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find((b) =>
      (b.textContent ?? '').includes('标准模式'),
    );
    expect(combo, '执行者模式下拉').toBeDefined();
    await act(async () => {
      combo!.click();
    });
    const option = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => (el.textContent ?? '').trim() === '极简模式',
    );
    expect(option, '极简模式选项').toBeDefined();
    await act(async () => {
      (option as HTMLElement).click();
    });

    const save = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    expect(save, '保存按钮').toBeDefined();
    await act(async () => {
      save!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(update).toHaveBeenCalledTimes(1);
    const [raceId, role, cfg] = update.mock.calls[0] as unknown as [string, string, { agentPreset?: string }];
    expect(raceId).toBe('r-tune');
    expect(role).toBe('builder');
    expect(cfg.agentPreset).toBe('minimal');
  });

  it('锁定态换引擎往返（dsh→codex→dsh）不得把已固化的极简静默重置成标准', async () => {
    useChatStore.setState({
      settings: { language: 'zh', engineOrder: ['codex', 'dsh', 'kimi', 'claude'] } as never,
      engineAvailability: { codex: true, dsh: true, kimi: true, claude: true } as never,
    });
    const update = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: update,
      raceGet: async () => null,
    };
    const c = await mount(
      race('building', {
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'm', agentPreset: 'minimal' } },
        sessions: { builder: 's1' },
      } as Partial<RaceGroup>),
    );
    const builderRow = (): HTMLElement => c.querySelector('[data-tune-role="builder"]') as HTMLElement;
    const engineCombo = (): HTMLButtonElement =>
      builderRow().querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[0]!;
    const pickEngine = async (value: string): Promise<void> => {
      await act(async () => {
        engineCombo().click();
      });
      const opt = Array.from(document.querySelectorAll('[role="option"]')).find(
        (el) => el.getAttribute('data-value') === value,
      );
      expect(opt, value).toBeDefined();
      await act(async () => {
        (opt as HTMLElement).click();
      });
    };
    await pickEngine('codex');
    await pickEngine('dsh');

    const save = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    expect(save).toBeDefined();
    await act(async () => {
      save!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(update).toHaveBeenCalledTimes(1);
    const cfg = (update.mock.calls[0] as unknown as [string, string, { agentPreset?: string }])[2];
    expect(cfg.agentPreset).toBe('minimal');
  });

  it('未锁定态换引擎往返（dsh 极简 → codex → dsh）清除旧 agentPreset 并重置为 standard', async () => {
    useChatStore.setState({
      settings: { language: 'zh', engineOrder: ['codex', 'dsh', 'kimi', 'claude'] } as never,
      engineAvailability: { codex: true, dsh: true, kimi: true, claude: true } as never,
    });
    const update = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: update,
      raceGet: async () => null,
    };
    const c = await mount(
      race('building', {
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'm', agentPreset: 'minimal' } },
        sessions: {},
      } as Partial<RaceGroup>),
    );
    const builderRow = (): HTMLElement => c.querySelector('[data-tune-role="builder"]') as HTMLElement;
    const engineCombo = (): HTMLButtonElement =>
      builderRow().querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[0]!;
    const pickEngine = async (value: string): Promise<void> => {
      await act(async () => {
        engineCombo().click();
      });
      const opt = Array.from(document.querySelectorAll('[role="option"]')).find(
        (el) => el.getAttribute('data-value') === value,
      );
      expect(opt, value).toBeDefined();
      await act(async () => {
        (opt as HTMLElement).click();
      });
    };
    await pickEngine('codex');
    await pickEngine('dsh');

    const save = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    expect(save).toBeDefined();
    await act(async () => {
      save!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(update).toHaveBeenCalledTimes(1);
    const cfg = (update.mock.calls[0] as unknown as [string, string, { agentPreset?: string }])[2];
    expect(cfg.agentPreset).toBe('standard');
  });
});

describe('RoleTuneDialog 头行徽标与标题水平对齐', () => {
  it('单角色（building）与总控（overall）头行标题与胶囊共用 20px 行盒中线', async () => {
    const c = await mount(race('building'));
    const spans = Array.from(c.querySelectorAll('span'));
    const title = spans.find((s) => s.textContent?.trim() === '调整角色');
    const badge = spans.find((s) => s.textContent?.trim() === '执行者' && s.className.includes('rounded-full'));
    expect(title?.className).toContain('leading-5');
    expect(badge?.className).toContain('inline-flex');
    expect(badge?.className).toContain('h-5');
    expect(badge?.className).toContain('items-center');
    expect(badge?.className).toContain('leading-4');

    const all = await mount(race('planning'), true);
    const allBadge = Array.from(all.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === '整场' && s.className.includes('rounded-full'),
    );
    expect(allBadge?.className).toContain('inline-flex');
    expect(allBadge?.className).toContain('h-5');
    expect(allBadge?.className).toContain('items-center');
    expect(allBadge?.className).toContain('leading-4');
  });

  it('focusRole 指定单个角色时只渲染该角色行；未指定或 totalControl 时维持全集', async () => {
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: false,
      tuneFocusRole: 'racerB',
      activeRaceId: 'r-tune',
      races: { 'r-tune': race('planning') },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RoleTuneDialog />);
    });
    const rows = Array.from(document.body.querySelectorAll('[data-tune-role]')).map((el) =>
      el.getAttribute('data-tune-role'),
    );
    expect(rows).toEqual(['racerB']);

    // repairing 环节聚焦 auditor → 只列 auditor
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: false,
      tuneFocusRole: 'auditor',
      races: { 'r-tune': race('repairing') },
    });
    await act(async () => {
      root.render(<RoleTuneDialog />);
    });
    const repairRows = Array.from(document.body.querySelectorAll('[data-tune-role]')).map((el) =>
      el.getAttribute('data-tune-role'),
    );
    expect(repairRows).toEqual(['auditor']);
  });
});

describe('RoleTuneDialog P0-1 / P1-6 / P2-7 回归', () => {
  it('P0-1：从 designate 切入 suggest 时单次原子调用 setPreJudgeMode 并带 preJudgeConfig；切回 off 省略 preJudgeConfig', async () => {
    const updateIpc = vi.fn(async () => undefined);
    const setPreJudgeIpc = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceSetPreJudgeMode: setPreJudgeIpc,
      raceGet: async () => null,
    };

    await mount(
      race('planning', {
        preJudgeMode: 'designate',
        designateStrategy: 'adoptA',
      }),
      true,
    );

    const midBar = document.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const suggestBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('仅建议'))!;
    await act(async () => {
      suggestBtn.click();
    });
    const preRow = document.querySelector('[data-tune-role="preJudge"]')!;
    const engineCombo = preRow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    await act(async () => {
      engineCombo.click();
    });
    const kimiOpt = document.querySelector('[role="option"][data-value="kimi"]') as HTMLElement;
    await act(async () => {
      kimiOpt.click();
    });

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    expect(updateIpc).not.toHaveBeenCalled();
    expect(setPreJudgeIpc).toHaveBeenCalledTimes(1);
    expect(setPreJudgeIpc).toHaveBeenCalledWith('r-tune', {
      mode: 'suggest',
      preJudgeConfig: { engine: 'kimi', modelId: '' },
    });

    // 切回 off 时不发 preJudgeConfig 且不发 updateRole('preJudge')
    setPreJudgeIpc.mockClear();
    await mount(
      race('planning', {
        preJudgeMode: 'suggest',
        roles: { ...ROLES, preJudge: { engine: 'kimi', modelId: 'k3' } },
      }),
      true,
    );
    const midBar2 = document.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const offBtn = Array.from(midBar2.querySelectorAll('button')).find((b) => b.textContent?.includes('关闭'))!;
    await act(async () => {
      offBtn.click();
    });
    const saveBtn2 = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn2.click();
      await Promise.resolve();
    });
    expect(updateIpc).not.toHaveBeenCalled();
    expect(setPreJudgeIpc).toHaveBeenCalledWith('r-tune', { mode: 'off' });

    // raceStore.setPreJudgeMode 兜底：切入 designate 时即使传入 preJudgeConfig 也剥离
    setPreJudgeIpc.mockClear();
    await useRaceStore.getState().setPreJudgeMode('r-tune', {
      mode: 'designate',
      designateStrategy: 'adoptB',
      preJudgeConfig: { engine: 'kimi', modelId: 'k3' },
    });
    expect(setPreJudgeIpc).toHaveBeenCalledWith('r-tune', {
      mode: 'designate',
      designateStrategy: 'adoptB',
    });
  });

  it('P1-6：builder 会话已清且存在未回滚改动时，沿用同模型也允许选择回退并保存重试', async () => {
    const updateIpc = vi.fn(async () => undefined);
    const reopenIpc = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceReopen: reopenIpc,
      raceGet: async () => null,
    };

    const repairingVm = race('repairing', {
      roles: { ...ROLES, builder: { engine: 'kimi', modelId: 'k3' } },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', auditor: 'saud' },
    });
    repairingVm.roleViews.builder = {
      ...repairingVm.roleViews.builder!,
      hasSession: false,
      builderChangeSummary: { fileCount: 3, canRollback: true, files: ['a.ts', 'b.ts', 'c.ts'] },
    };

    useRaceStore.setState({ tuneFocusRole: 'builder' });
    await mount(repairingVm);

    const handover = document.querySelector('[data-testid="race-builder-handover-bar"]');
    expect(handover).not.toBeNull();
    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置')) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const revertBtn = Array.from(handover!.querySelectorAll('button')).find((b) => b.textContent?.includes('清空前任改动重做'))!;
    await act(async () => {
      revertBtn.click();
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(updateIpc).toHaveBeenCalledWith(
      'r-tune',
      'builder',
      expect.objectContaining({ engine: 'kimi', modelId: 'k3' }),
      { revertBuilderChanges: true },
    );

    // stage === 'done'（reopen 模式）且未改模型时同样可重试回退
    const doneVm = race('done', {
      outcome: 'undelivered',
      delivered: false,
      repairRound: 3,
      maxRepairRounds: 3,
      audit: { passed: false, issues: ['err'] },
      roles: { ...ROLES, builder: { engine: 'kimi', modelId: 'k3' } },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', auditor: 'saud' },
    });
    doneVm.roleViews.builder = {
      ...doneVm.roleViews.builder!,
      hasSession: false,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['x.ts', 'y.ts'] },
    };
    useRaceStore.setState({ tuneFocusRole: 'builder', tuneReopenRounds: 2 });
    await mount(doneVm);

    const handoverDone = document.querySelector('[data-testid="race-builder-handover-bar"]')!;
    const revertDoneBtn = Array.from(handoverDone.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空前任改动重做'),
    )!;
    await act(async () => {
      revertDoneBtn.click();
    });
    const reopenBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('追加 2 轮续修'))!;
    await act(async () => {
      reopenBtn.click();
      await Promise.resolve();
    });
    expect(reopenIpc).toHaveBeenCalledWith('r-tune', { addRounds: 2, revertBuilderChanges: true });
  });

  it('P2-7：弹窗容器限高 max-h-[86vh] flex-col，固定头尾、正文单区内滚不裁切按钮', async () => {
    const vm = race('planning', {
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
    });
    const c = await mount(vm, true);
    const panel = c.querySelector('.rounded-modal') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.className).toContain('max-h-[86vh]');
    expect(panel.className).toContain('flex-col');

    const body = panel.querySelector('[data-testid="role-tune-dialog-body"]') as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.className).toContain('overflow-y-auto');
    expect(body.className).toContain('min-h-0');
    expect(body.className).toContain('flex-1');
    expect(body.querySelector('[data-testid="race-mid-prejudge-bar"]')).not.toBeNull();
    expect(body.querySelector('[data-tune-role="racerA"]')).not.toBeNull();

    const saveBtn = Array.from(panel.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    const cancelBtn = Array.from(panel.querySelectorAll('button')).find((b) => b.textContent?.includes('取消'))!;
    expect(body.contains(saveBtn)).toBe(false);
    expect(body.contains(cancelBtn)).toBe(false);
    expect(saveBtn.parentElement?.className).toContain('shrink-0');
  });

  it('NEW-P1-2 / P2-1：raceSetPreJudgeMode 拒绝抛出时保留弹窗、跳过后续 raceUpdateRole 并弹本地化错误 Toast', async () => {
    useToastStore.getState().dismiss();
    const updateIpc = vi.fn(async () => undefined);
    const setPreJudgeIpc = vi.fn(async () => {
      throw new Error("Error invoking remote method 'race:set-pre-judge-mode': Error: race_invalid_state");
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceSetPreJudgeMode: setPreJudgeIpc,
      raceGet: async () => null,
    };

    await mount(
      race('judging', {
        preJudgeMode: 'off',
      }),
      true,
    );

    const midBar = document.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const suggestBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('仅建议'))!;
    await act(async () => {
      suggestBtn.click();
    });
    const judgeRow = document.querySelector('[data-tune-role="judge"]')!;
    const judgeEngineCombo = judgeRow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    await act(async () => {
      judgeEngineCombo.click();
    });
    const kimiOpt = document.querySelector('[role="option"][data-value="kimi"]') as HTMLElement;
    await act(async () => {
      kimiOpt.click();
    });

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setPreJudgeIpc).toHaveBeenCalledTimes(1);
    expect(updateIpc).not.toHaveBeenCalled();
    expect(useRaceStore.getState().tuneOpen).toBe(true);
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('error');
    expect(toast?.message).toBe('当前状态暂不允许调整角色配置，请稍后重试');
    expect(toast?.message).not.toContain('Error invoking remote method');
    expect(toast?.message).not.toContain('race_invalid_state');
  });

  it('P1-2：repairing 同批修改 builder(清空前任改动重做) 与 auditor 时先以 deferResume 保存 auditor，最后发 builder 回退', async () => {
    const updateIpc = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceGet: async () => null,
    };
    const vm = race('repairing', {
      sessions: { builder: 's-b-1', auditor: 's-a-1' },
      audit: { passed: false, issues: ['err'] },
    });
    vm.roleViews.builder = {
      ...vm.roleViews.builder!,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] },
    };

    await mount(vm, false);

    // 1. 改 builder 引擎为 kimi，并勾选「清空前任改动重做」
    const builderRow = document.querySelector('[data-tune-role="builder"]')!;
    const builderCombo = builderRow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    await act(async () => {
      builderCombo.click();
    });
    await act(async () => {
      (document.querySelector('[role="option"][data-value="kimi"]') as HTMLElement).click();
    });
    const handover = document.querySelector('[data-testid="race-builder-handover-bar"]')!;
    const revertBtn = Array.from(handover.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空前任改动重做'),
    )!;
    await act(async () => {
      revertBtn.click();
    });

    // 2. 同时改 auditor 引擎为 codex（inlineRole 开启后首列第 0 个 combobox 是职责预设，第 1 个才是引擎）
    const auditorRow = document.querySelector('[data-tune-role="auditor"]')!;
    const auditorCombo = auditorRow.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[1]!;
    await act(async () => {
      auditorCombo.click();
    });
    const codexOpts = Array.from(document.querySelectorAll('[role="option"][data-value="codex"]')) as HTMLElement[];
    await act(async () => {
      codexOpts[codexOpts.length - 1]!.click();
    });

    // 3. 保存：必须先发 auditor(deferResume: true)，再发 builder(revertBuilderChanges: true)
    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(updateIpc).toHaveBeenCalledTimes(2);
    expect(updateIpc.mock.calls[0]).toEqual([
      'r-tune',
      'auditor',
      expect.objectContaining({ engine: 'codex' }),
      { deferResume: true },
    ]);
    expect(updateIpc.mock.calls[1]).toEqual([
      'r-tune',
      'builder',
      expect.objectContaining({ engine: 'kimi' }),
      { revertBuilderChanges: true },
    ]);
    expect(useRaceStore.getState().tuneOpen).toBe(false);
  });

  it('R4 P2-3：revertingBuilder=true 时总控弹窗角色列表为空且禁用保存；非 race_invalid_state 报错剥离 IPC 前缀展示', async () => {
    // 1. revertingBuilder=true 时总控不列可编辑角色、保存按钮禁用
    const revVm = race('repairing', {
      revertingBuilder: true,
      sessions: { builder: 's-b', auditor: 's-a' },
    });
    const c = await mount(revVm, true);
    expect(c.querySelectorAll('[data-tune-role]').length).toBe(0);
    const saveBtnDisabled = Array.from(c.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    expect(saveBtnDisabled.disabled).toBe(true);

    // 2. 非 race_invalid_state 的 Electron IPC 报错经 stripIpcError 剥离包装前缀后弹入 error Toast
    useToastStore.getState().dismiss();
    const updateFailIpc = vi.fn(async () => {
      throw new Error("Error invoking remote method 'race:update-role': Error: custom_backend_reason");
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateFailIpc,
      raceGet: async () => null,
    };
    await mount(race('building', { sessions: { builder: 's-b' } }), false);
    const builderRow = Array.from(document.querySelectorAll('[data-tune-role="builder"]')).pop()!;
    const builderCombo = builderRow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    await act(async () => {
      builderCombo.click();
    });
    const kimiOpts = Array.from(document.querySelectorAll('[role="option"][data-value="kimi"]')) as HTMLElement[];
    await act(async () => {
      kimiOpts[kimiOpts.length - 1]!.click();
    });
    const saveBtns = Array.from(document.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement[];
    await act(async () => {
      saveBtns[saveBtns.length - 1]!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateFailIpc).toHaveBeenCalledTimes(1);
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('error');
    expect(toast?.message).toBe('custom_backend_reason');
    expect(toast?.message).not.toContain('Error invoking remote method');
  });

  it('P1-1：R1 批量保存在途期间禁用 Esc/X/取消；即使外部关闭并切入 R2，旧循环也不得继续写 R2', async () => {
    let resolveFirst!: () => void;
    const firstPending = new Promise<void>((res) => {
      resolveFirst = res;
    });
    const updateIpc = vi.fn(async (_raceId: string, _role: string) => {
      if (updateIpc.mock.calls.length === 1) await firstPending;
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceGet: async () => null,
    };

    const r1 = race('repairing', { id: 'r1' });
    const r2 = race('repairing', { id: 'r2' });
    useRaceStore.setState({ races: { r1, r2 }, activeRaceId: 'r1', tuneOpen: true, tuneOverall: false });
    await mount(r1, false);

    // 修改 auditor 与 builder 两个角色，触发两步顺序写入。
    const selectKimi = async (role: string): Promise<void> => {
      const row = Array.from(document.querySelectorAll(`[data-tune-role="${role}"]`)).pop()!;
      const combo = row.querySelector('button[role="combobox"]') as HTMLButtonElement;
      await act(async () => {
        combo.click();
      });
      const opts = Array.from(document.querySelectorAll('[role="option"][data-value="kimi"]')) as HTMLElement[];
      await act(async () => {
        opts[opts.length - 1]!.click();
      });
    };
    await selectKimi('builder');
    const selectCodexForAuditor = async (): Promise<void> => {
      const row = Array.from(document.querySelectorAll('[data-tune-role="auditor"]')).pop()!;
      const combo = row.querySelector('button[role="combobox"]') as HTMLButtonElement;
      await act(async () => {
        combo.click();
      });
      const opts = Array.from(document.querySelectorAll('[role="option"][data-value="codex"]')) as HTMLElement[];
      await act(async () => {
        opts[opts.length - 1]!.click();
      });
    };
    await selectCodexForAuditor();

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(updateIpc).toHaveBeenCalledTimes(1);
    expect(updateIpc.mock.calls[0]?.[0]).toBe('r1');

    // 保存中：Esc、关闭钮、取消钮全部冻结，不得关闭弹窗。
    const cancelBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('取消'),
    ) as HTMLButtonElement;
    const closeBtn = document.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useRaceStore.getState().tuneOpen).toBe(true);

    // 模拟外部强行关闭并切入另一场 repairing 赛马 R2，再让首个 IPC 完成。
    await act(async () => {
      useRaceStore.setState({ tuneOpen: false, activeRaceId: 'r2' });
    });
    await act(async () => {
      resolveFirst();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateIpc).toHaveBeenCalledTimes(1);
    expect(updateIpc.mock.calls.some((call) => call[0] === 'r2')).toBe(false);
  });

  it('进行中选手仅改思考深度保存 → 按 hot/next-turn 回执分流提示；改引擎保存 → 提示配置已保存', async () => {
    useToastStore.getState().dismiss();
    const updateIpc = vi.fn(async () => ({ effortEffect: 'next-turn' as const }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceGet: async () => null,
    };

    const vm = race('planning', {
      roles: { ...ROLES, racerA: { engine: 'codex', modelId: 'm-effort', effort: 'high' } },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    vm.roleViews.racerA = { ...vm.roleViews.racerA!, memberStatus: 'running' };
    useRaceStore.setState({ tuneFocusRole: 'racerA' });
    const c = await mount(vm, false);

    // 1. 仅改思考深度 high -> xhigh（next-turn 回执）
    const row = c.querySelector('[data-tune-role="racerA"]')!;
    const effortCombo = row.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[2]!;
    await act(async () => {
      effortCombo.click();
    });
    const xhighOpt = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.getAttribute('data-value') === 'xhigh',
    ) as HTMLElement;
    expect(xhighOpt).toBeDefined();
    await act(async () => {
      xhighOpt.click();
    });

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateIpc).toHaveBeenCalledWith(
      'r-tune',
      'racerA',
      { engine: 'codex', modelId: 'm-effort', effort: 'xhigh' },
      {},
    );
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'success',
      duration: 4000,
      message: '思考深度已保存，当前回合不打断，下一回合生效',
    });

    // 2. 仅改思考深度（hot 回执）-> 提示下一次调用生效
    useToastStore.getState().dismiss();
    const updateHotIpc = vi.fn(async () => ({ effortEffect: 'hot' as const }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateHotIpc,
      raceGet: async () => null,
    };
    useRaceStore.setState({ tuneFocusRole: 'racerA' });
    const cHot = await mount(vm, false);
    const effortComboHot = cHot.querySelector('[data-tune-role="racerA"]')!.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[2]!;
    await act(async () => {
      effortComboHot.click();
    });
    const lowOpt = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.getAttribute('data-value') === 'low',
    ) as HTMLElement;
    await act(async () => {
      lowOpt.click();
    });
    const saveHotBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveHotBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'success',
      duration: 4000,
      message: '已热切思考深度，下一次调用生效',
    });

    // 3. 改引擎触发重跑 -> 常规「配置已保存」提示
    useToastStore.getState().dismiss();
    updateIpc.mockClear();
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceGet: async () => null,
    };
    useRaceStore.setState({ tuneFocusRole: 'racerA' });
    const c2 = await mount(vm, false);
    const row2 = c2.querySelector('[data-tune-role="racerA"]')!;
    const engineCombo = row2.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[0]!;
    await act(async () => {
      engineCombo.click();
    });
    const kimiOpts = Array.from(document.querySelectorAll('[role="option"][data-value="kimi"]')) as HTMLElement[];
    await act(async () => {
      kimiOpts[kimiOpts.length - 1]!.click();
    });
    const saveBtn2 = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn2.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateIpc).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'success',
      message: '配置已保存',
    });
  });

  it('混合保存（运行中热切 + 待执行仅改思考深度）→ 弹「运行中角色已热切，其余已保存」；保存中冻结全部控件；stage 推进仍弹 Toast 并关闭', async () => {
    useToastStore.getState().dismiss();
    let resolveFirst!: (val: { effortEffect: 'hot' }) => void;
    const updateIpc = vi.fn(
      (_raceId: string, role: string) =>
        role === 'racerA'
          ? new Promise<{ effortEffect: 'hot' }>((res) => {
              resolveFirst = res;
            })
          : Promise.resolve({}),
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: updateIpc,
      raceGet: async () => null,
    };

    const vm = race('planning', {
      roles: {
        ...ROLES,
        racerA: { engine: 'codex', modelId: 'm-effort', effort: 'high' },
        builder: { engine: 'codex', modelId: 'm-effort', effort: 'high' },
      },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    vm.roleViews.racerA = { ...vm.roleViews.racerA!, memberStatus: 'running' };
    vm.roleViews.builder = { ...vm.roleViews.builder!, memberStatus: 'waiting' };
    const c = await mount(vm, true);

    const pickEffort = async (role: string, target: string): Promise<void> => {
      const row = c.querySelector(`[data-tune-role="${role}"]`)!;
      const effortCombo = row.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[2]!;
      await act(async () => {
        effortCombo.click();
      });
      const opt = Array.from(document.querySelectorAll(`[role="option"][data-value="${target}"]`)).pop() as HTMLElement;
      expect(opt).toBeDefined();
      await act(async () => {
        opt.click();
      });
    };

    await pickEffort('racerA', 'xhigh');
    await pickEffort('builder', 'low');

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    // 保存中：角色选择框与初审分段钮均被禁用
    const racerACombos = Array.from(
      c.querySelector('[data-tune-role="racerA"]')!.querySelectorAll<HTMLButtonElement>('button[role="combobox"]'),
    );
    expect(racerACombos.every((b) => b.disabled)).toBe(true);
    const preJudgeBtns = Array.from(
      c.querySelectorAll<HTMLButtonElement>('[data-testid="race-mid-prejudge-bar"] button'),
    );
    expect(preJudgeBtns.length).toBeGreaterThan(0);
    expect(preJudgeBtns.every((b) => b.disabled)).toBe(true);

    // 首个 IPC 返回，第二个 IPC 完成 -> 混合文案 Toast
    await act(async () => {
      resolveFirst({ effortEffect: 'hot' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(updateIpc).toHaveBeenCalledTimes(2);
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'success',
      duration: 4000,
      message: '运行中角色已热切，其余已保存',
    });
    expect(useRaceStore.getState().tuneOpen).toBe(false);

    // stage 在 setEffort pending 期间推进（planning -> judging）-> 仍弹 Toast 并关闭弹窗
    useToastStore.getState().dismiss();
    let resolveMidStage!: (val: { effortEffect: 'hot' }) => void;
    const midStageIpc = vi.fn(
      () =>
        new Promise<{ effortEffect: 'hot' }>((res) => {
          resolveMidStage = res;
        }),
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      raceUpdateRole: midStageIpc,
      raceGet: async () => null,
    };
    useRaceStore.setState({ tuneFocusRole: 'racerA' });
    const c2 = await mount(vm, false);
    const effortCombo2 = c2
      .querySelector('[data-tune-role="racerA"]')!
      .querySelectorAll<HTMLButtonElement>('button[role="combobox"]')[2]!;
    await act(async () => {
      effortCombo2.click();
    });
    const lowOpt2 = Array.from(document.querySelectorAll('[role="option"][data-value="low"]')).pop() as HTMLElement;
    await act(async () => {
      lowOpt2.click();
    });
    const saveBtn2 = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn2.click();
      await Promise.resolve();
    });
    await act(async () => {
      useRaceStore.setState({ races: { ...useRaceStore.getState().races, [vm.id]: { ...vm, stage: 'judging' } } });
    });
    await act(async () => {
      resolveMidStage({ effortEffect: 'hot' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useToastStore.getState().active).toMatchObject({
      kind: 'success',
      duration: 4000,
      message: '已热切思考深度，下一次调用生效',
    });
    expect(useRaceStore.getState().tuneOpen).toBe(false);
  });

  it('打开中赛马阶段推进：无改动静默刷新；有改动保留草稿、同步未改角色、增量锁定并提示；进入 done 保留只读禁保存', async () => {
    const pushRace = async (nextVm: RaceViewModel): Promise<void> => {
      await act(async () => {
        useRaceStore.setState({ races: { ...useRaceStore.getState().races, [nextVm.id]: nextVm } });
      });
    };

    // 1. 无改动时阶段推进 -> 不显示提示条
    const cleanVm = race('planning', { preJudgeMode: 'off' });
    const cClean = await mount(cleanVm, true);
    expect(cClean.querySelector('[data-testid="role-tune-stage-notice"]')).toBeNull();
    await pushRace({ ...cleanVm, stage: 'judging' });
    expect(cClean.querySelector('[data-testid="role-tune-stage-notice"]')).toBeNull();

    // 2. 有改动：修改初审模式、裁判引擎、审计人数，并保留未改 racerA 观察自动同步
    const baseRoles: RaceGroup['roles'] = {
      ...ROLES,
      builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'standard' },
    };
    useChatStore.setState({
      settings: { language: 'zh', engineOrder: ['codex', 'kimi', 'claude', 'dsh'] } as never,
      engineAvailability: { codex: true, kimi: true, claude: true, dsh: true } as never,
    });
    const vm = race('planning', { roles: baseRoles, preJudgeMode: 'off', sessions: {} });
    const c = await mount(vm, true);

    const midBar = c.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const suggestBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('仅建议'))!;
    await act(async () => {
      suggestBtn.click();
    });

    const judgeRow = c.querySelector('[data-tune-role="judge"]')!;
    await act(async () => {
      judgeRow.querySelector<HTMLButtonElement>('button[role="combobox"]')!.click();
    });
    await act(async () => {
      (Array.from(document.querySelectorAll('[role="option"][data-value="kimi"]')).pop() as HTMLElement).click();
    });

    const aud2Btn = c.querySelector<HTMLButtonElement>('button[data-tune-auditor-count="2"]')!;
    await act(async () => {
      aud2Btn.click();
    });

    const builderCombo = Array.from(c.querySelector('[data-tune-role="builder"]')!.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')).find((b) =>
      (b.textContent ?? '').includes('标准模式'),
    )!;
    await act(async () => {
      builderCombo.click();
    });
    const minimalOpt = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => (el.textContent ?? '').trim() === '极简模式',
    ) as HTMLElement;
    await act(async () => {
      minimalOpt.click();
    });

    // 2a. planning -> judging：保留全部改动，同步未改 racerA 引擎（codex -> claude），顶部提示保留
    await pushRace(
      race('judging', {
        roles: { ...baseRoles, racerA: { engine: 'claude', modelId: 'opus' } },
        preJudgeMode: 'off',
        sessions: {},
      }),
    );
    const notice1 = c.querySelector('[data-testid="role-tune-stage-notice"]');
    expect(notice1?.textContent).toContain('赛马已进入「裁判融合」，已保留你的修改');
    expect(c.querySelector('[data-tune-role="judge"]')?.textContent).toContain('Kimi');
    expect(c.querySelector('[data-tune-role="racerA"]')?.textContent).toContain('Claude');

    // 2b. judging -> building（同时建好 builder 会话）：初审模式与 DSH 模式锁定，裁判与审计人数仍保留
    await pushRace(
      race('building', {
        roles: { ...baseRoles, racerA: { engine: 'claude', modelId: 'opus' } },
        preJudgeMode: 'off',
        sessions: { builder: 's-b-live' },
      }),
    );
    const notice2 = c.querySelector('[data-testid="role-tune-stage-notice"]');
    expect(notice2?.textContent).toContain('赛马已进入「执行」');
    expect(notice2?.textContent).toContain('初审模式');
    expect(notice2?.textContent).toContain('DSH 模式');
    expect(c.querySelector('[data-testid="race-mid-prejudge-bar"]')).toBeNull();
    expect(c.querySelector('[data-tune-role="judge"]')?.textContent).toContain('Kimi');
    expect(c.querySelector('button[data-tune-auditor-count="2"]')?.getAttribute('aria-checked')).toBe('true');

    // 2c. building -> auditing：审计人数锁回实际 1 名，裁判改动仍保留，提示汇总锁定项
    await pushRace(
      race('auditing', {
        roles: { ...baseRoles, racerA: { engine: 'claude', modelId: 'opus' } },
        preJudgeMode: 'off',
        sessions: { builder: 's-b-live', auditor: 's-a-live' },
      }),
    );
    const notice3 = c.querySelector('[data-testid="role-tune-stage-notice"]');
    expect(notice3?.textContent).toContain('赛马已进入「独立审计」');
    expect(notice3?.textContent).toContain('审计人数');
    expect(c.querySelector('[data-tune-role="auditor2"]')).toBeNull();
    expect(c.querySelector('[data-tune-role="judge"]')?.textContent).toContain('Kimi');

    // 2d. auditing -> done：保留只读角色视图与提示，禁用保存按钮
    await pushRace(
      race('done', {
        outcome: 'delivered',
        roles: { ...baseRoles, racerA: { engine: 'claude', modelId: 'opus' } },
        preJudgeMode: 'off',
        sessions: { builder: 's-b-live', auditor: 's-a-live' },
      }),
    );
    const notice4 = c.querySelector('[data-testid="role-tune-stage-notice"]');
    expect(notice4?.textContent).toContain('赛马已结束，当前修改已无法保存');
    expect(c.querySelector('[data-tune-role="judge"]')?.textContent).toContain('Kimi');
    const saveBtn = Array.from(c.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存配置'),
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });

  it('preJudgeMode=off 但 roles.preJudge 已存在独立配置：阶段推进保持静默；切到仅建议显示原 preJudge 配置；改后切回 off 仍静默', async () => {
    const pushRace = async (nextVm: RaceViewModel): Promise<void> => {
      await act(async () => {
        useRaceStore.setState({ races: { ...useRaceStore.getState().races, [nextVm.id]: nextVm } });
      });
    };

    const distinctRoles: RaceGroup['roles'] = {
      ...ROLES,
      judge: { engine: 'codex', modelId: 'm-judge' },
      preJudge: { engine: 'kimi', modelId: 'm-pre', effort: 'low' },
    };
    const vm = race('planning', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off', sessions: {} });
    useRaceStore.setState({ activeRaceId: 'r-pre-off' });
    const c = await mount(vm, true);

    // 1. 无改动从 planning -> rebuttal：不得把预填 preJudge 误判 dirty 而弹提示
    await pushRace(race('rebuttal', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off', sessions: {} }));
    expect(c.querySelector('[data-testid="role-tune-stage-notice"]')).toBeNull();

    // 2. 切到「仅建议」：新显露的初审行必须回显 roles.preJudge（Kimi），而不是 judge（Codex）
    const midBar = c.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const suggestBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('仅建议'))!;
    await act(async () => {
      suggestBtn.click();
    });
    const preJudgeRow = c.querySelector('[data-tune-role="preJudge"]')!;
    expect(preJudgeRow).not.toBeNull();
    expect(preJudgeRow.textContent).toContain('Kimi');
    expect(preJudgeRow.textContent).not.toContain('Codex');

    // 3. 在可见态改了 preJudge 引擎后又把模式切回「关闭」：隐藏的 preJudge 草稿不得在阶段推进时误报提示
    await act(async () => {
      preJudgeRow.querySelector<HTMLButtonElement>('button[role="combobox"]')!.click();
    });
    await act(async () => {
      (Array.from(document.querySelectorAll('[role="option"][data-value="claude"]')).pop() as HTMLElement).click();
    });
    const offBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('关闭'))!;
    await act(async () => {
      offBtn.click();
    });
    expect(c.querySelector('[data-tune-role="preJudge"]')).toBeNull();
    await pushRace(race('judging', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off', sessions: {} }));
    expect(c.querySelector('[data-testid="role-tune-stage-notice"]')).toBeNull();
  });
});
