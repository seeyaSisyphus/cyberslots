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
    effortOptions: () => [],
  }),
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
  useRaceStore.setState({ tuneOpen: true, tuneOverall: false, activeRaceId: 'r-tune', races: {} });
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

/**
 * 总控档（顶栏 SlidersHorizontal，契约 350 全局档）：不再按环节过滤，允许
 * 提前配置后续环节角色 —— 用户「提前更改执行选手，不用等到执行环节再改」。
 * 逐角色标注环节归属，避免把「待执行」误读成「当前在跑」。
 */
describe('RoleTuneDialog 整场总控档', () => {
  it('双规划阶段总控 → 列出全部角色（含后续执行者/审计）', async () => {
    const c = await mount(race('planning'), true);
    for (const label of ['选手 A', '选手 B', '选手 C', '裁判', '执行者', '审计']) {
      expect(hasRoleRow(c, label), label).toBe(true);
    }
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
});
