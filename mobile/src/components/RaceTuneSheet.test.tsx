/**
 * @vitest-environment jsdom
 *
 * RaceTuneSheet「按环节调整角色」回归测试 —— 2026-10-04 用户报障。
 *
 * 报障：独立审计环节的审计停摆横幅承诺「可调整/更换审计角色」，但抽屉的角色
 * 集合由 `TUNE_ROLE_ORDER = ['racerA','racerB','racerC','judge']` 硬编码，
 * 审计/执行环节没有对应行。现改走共享真源 `tuneableRolesForStage`。
 *
 * 本组锁：审计环节只列审计员、执行环节只列执行者、修复回环列执行者+审计、
 * 裁判融合列选手+裁判 —— 与桌面 RoleTuneDialog 同源同口径。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as RpcClientModule from '../rpc/client';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof RpcClientModule>()),
);

import type { RaceRole, RaceStage } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel, type TestRaceGroupOverrides, type TestRaceRoleOverrides } from '@test/raceViewModelFixture';
import RaceTuneSheet from './RaceTuneSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const ROLES: TestRaceRoleOverrides = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  racerC: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'claude', modelId: 'opus' },
};

function race(stage: RaceStage, over: TestRaceGroupOverrides = {}): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'r-tune',
      prompt: '把 X 改成 Y',
      stage,
      roles: ROLES,
      finalPlanVersion: 1,
      ...(stage === 'building' || stage === 'auditing' || stage === 'repairing' || stage === 'done'
        ? { finalPlan: 'plan' }
        : {}),
      createdAt: 1,
      updatedAt: 1,
      ...over,
    },
    {},
    { includeBodies: false },
  );
}

describe('RaceTuneSheet 按环节可调角色', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
          { id: 'claude', label: 'Claude Code', available: true },
        ];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: [
              { value: 'm', label: 'm', efforts: [], provider: 'openai', providerLabel: 'OpenAI' },
              { value: 'wb/glm-5.3', label: 'wb / GLM 5.3', efforts: [], provider: 'wb', providerLabel: 'WorkBuddy' },
            ],
          },
          kimi: { models: [{ value: 'k3', label: 'k3', efforts: [] }] },
          claude: { models: [{ value: 'opus', label: 'opus', efforts: [] }] },
        };
      }
      return {};
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => {
        r.unmount();
      });
    }
    host.remove();
    vi.restoreAllMocks();
  });

  async function mount(g: RaceViewModel<string>, focusRole?: RaceRole, overall = false): Promise<string> {
    root = createRoot(host);
    await act(async () => {
      root!.render(<RaceTuneSheet race={g} open onClose={() => undefined} focusRole={focusRole} overall={overall} />);
    });
    // 目录 effect 需再冲刷一拍（Promise.allSettled → setState）。
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return document.body.textContent ?? '';
  }

  /** 角色行判定：角色名 span 的文本恰为角色标签（hint 文案里也含角色名，
   *  故不能用 body.includes，必须按「整段文本 == 角色标签」的 span 判）。 */
  const hasRoleRow = (label: string): boolean =>
    Array.from(host.querySelectorAll('span')).some((s) => s.textContent?.trim() === label);

  it('独立审计 → 只列审计员（报障现场：审计角色必须可调）', async () => {
    await mount(race('auditing'));
    expect(host.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    expect(hasRoleRow('综合审计')).toBe(true);
    expect(hasRoleRow('选手 A')).toBe(false);
    expect(hasRoleRow('裁判')).toBe(false);
    expect(hasRoleRow('执行者')).toBe(false);
  });

  it('执行 → 只列执行者', async () => {
    await mount(race('building'));
    expect(hasRoleRow('执行者')).toBe(true);
    expect(hasRoleRow('审计')).toBe(false);
    expect(hasRoleRow('选手 A')).toBe(false);
  });

  it('修复回环 → 执行者 + 审计', async () => {
    await mount(race('repairing'));
    expect(hasRoleRow('执行者')).toBe(true);
    expect(host.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
    expect(hasRoleRow('综合审计')).toBe(true);
    expect(hasRoleRow('选手 A')).toBe(false);
  });

  it('裁判融合 → 参赛选手 + 裁判', async () => {
    await mount(race('judging'));
    expect(hasRoleRow('选手 A')).toBe(true);
    expect(hasRoleRow('选手 B')).toBe(true);
    expect(hasRoleRow('裁判')).toBe(true);
    expect(hasRoleRow('执行者')).toBe(false);
    expect(hasRoleRow('审计')).toBe(false);
  });

  it('双规划 → 仅参赛选手（无裁判/执行者/审计）', async () => {
    await mount(race('planning'));
    expect(hasRoleRow('选手 A')).toBe(true);
    expect(hasRoleRow('裁判')).toBe(false);
    expect(hasRoleRow('执行者')).toBe(false);
    expect(hasRoleRow('审计')).toBe(false);
  });

  it('focusRole 命中 → 只列该角色（角色卡 / 执行过程抽屉 ⚙ 预聚焦）', async () => {
    await mount(race('judging'), 'racerB');
    expect(hasRoleRow('选手 B')).toBe(true);
    expect(hasRoleRow('选手 A')).toBe(false);
    expect(hasRoleRow('裁判')).toBe(false);
  });

  it('focusRole 不在当前环节可调集 → 回落为全集（不出现空表单）', async () => {
    await mount(race('planning'), 'auditor');
    expect(hasRoleRow('选手 A')).toBe(true);
    expect(hasRoleRow('选手 B')).toBe(true);
  });

  it('模型选择器：provider 组头 + 短名 + 当前值恰一行勾选（与对话内模型列表同源）', async () => {
    await mount(race('building'));
    const modelBtn = host.querySelector('button[data-role-field="model"]') as HTMLButtonElement | null;
    expect(modelBtn, '执行者的模型触发器').not.toBeNull();
    await act(async () => {
      modelBtn!.click();
    });
    await act(async () => {});

    const list = document.body.querySelector('[data-model-list]');
    expect(list, '模型选择器必须走共享 ModelList（契约 455）').toBeTruthy();
    const groups = Array.from(list!.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['openai', 'wb']);
    expect(groups[0]!.textContent).toContain('OpenAI');
    expect(groups[1]!.textContent).toContain('WorkBuddy');
    // 行内只留短名（组头已表达 provider）
    const labels = Array.from(list!.querySelectorAll('[data-model-option]')).map((el) => (el.textContent ?? '').trim());
    expect(labels).toContain('GLM 5.3');
    expect(labels).not.toContain('wb / GLM 5.3');
    // 当前值恰一行且打勾（契约 102）
    const currentRows = Array.from(list!.querySelectorAll('[data-model-option][data-current]'));
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('m');
    expect(list!.querySelectorAll('svg.lucide-check')).toHaveLength(1);
  });

  it('卡面模型回显：使用短展示名，剥离 provider 前缀杜绝重复', async () => {
    // 角色模型配成带 provider 的 wb/glm-5.3（wire 预拼长名为 "wb / GLM 5.3"）
    const customRace = race('building', {
      roles: {
        builder: { engine: 'codex', modelId: 'wb/glm-5.3' },
      },
    });
    await mount(customRace);

    const modelSpan = host.querySelector('[data-role-field="model"] [data-model-pill-name]');
    expect(modelSpan, '卡面应有模型名展示（ModelPillLabel）').not.toBeNull();
    // 必须是短名 GLM 5.3，绝不能出现双重前缀（如 "wb / wb/glm-5.3" 或 "wb / GLM 5.3"）
    expect(modelSpan?.textContent?.trim()).toBe('GLM 5.3');
  });

  it('单角色预聚焦：标题栏展示角色微胶囊，未改动时保存按钮禁用', async () => {
    await mount(race('judging'), 'judge');

    // 标题区域包含微胶囊
    const headerPill = Array.from(host.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === '裁判',
    );
    expect(headerPill, '标题栏角色胶囊').toBeDefined();

    // 默认无改动：保存按钮处于 disabled
    const saveBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').includes('保存配置'),
    );
    expect(saveBtn?.disabled).toBe(true);
  });

  /**
   * 总控档（顶栏 SlidersHorizontal）：不再按环节过滤 —— 用户要能「提前更改
   * 执行选手，不用等到执行环节再改」。逐角色标注环节归属防止误读。
   */
  it('总控档：双规划阶段列出全部角色（可提前配执行者/审计）', async () => {
    await mount(race('planning'), undefined, true);
    for (const label of ['选手 A', '选手 B', '选手 C', '裁判', '执行者', '综合审计']) {
      expect(hasRoleRow(label), label).toBe(true);
    }
    expect(host.querySelector('[data-tune-role="auditor"]')).not.toBeNull();
  });

  it('总控档：环节归属徽标（规划时选手=当前、执行者/审计=待执行）', async () => {
    await mount(race('planning'), undefined, true);
    const phaseOf = (role: string): string | null =>
      host.querySelector(`[data-tune-role="${role}"] [data-tune-phase]`)?.getAttribute('data-tune-phase') ?? null;
    expect(phaseOf('racerA')).toBe('current');
    expect(phaseOf('judge')).toBe('upcoming');
    expect(phaseOf('builder')).toBe('upcoming');
    expect(phaseOf('auditor')).toBe('upcoming');
  });

  it('总控档：执行阶段选手/裁判标为已过，执行者当前、审计待执行', async () => {
    await mount(race('building'), undefined, true);
    const phaseOf = (role: string): string | null =>
      host.querySelector(`[data-tune-role="${role}"] [data-tune-phase]`)?.getAttribute('data-tune-phase') ?? null;
    expect(phaseOf('racerA')).toBe('past');
    expect(phaseOf('judge')).toBe('past');
    expect(phaseOf('builder')).toBe('current');
    expect(phaseOf('auditor')).toBe('upcoming');
  });

  it('总控档：done 无角色可调（updateRole 门是 NOT_DONE）', async () => {
    await mount(race('done'), undefined, true);
    expect(hasRoleRow('选手 A')).toBe(false);
    expect(hasRoleRow('执行者')).toBe(false);
  });

  // 执行者 dsh 模式：preset 是创建角色会话时的参数 —— 会话未创建时可调（用户
  // 「builder 都没开始呢，应该可以调整 dsh 模式」），创建后转只读锁形（与桌面
  // RoleTuneDialog 同口径）。
  const withDshBuilder = (over: TestRaceGroupOverrides = {}): RaceViewModel<string> =>
    race('building', {
      roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' } },
      ...over,
    });

  it('执行者会话未创建 → 模式可切，预选极简模式', async () => {
    await mount(withDshBuilder());
    expect(host.querySelector('[data-preset-wing="editable"]')).not.toBeNull();
    expect(host.textContent).toContain('极简模式');
    const presetButtons = Array.from(host.querySelectorAll('[data-tune-role="builder"] button'));
    expect(presetButtons.some((b) => (b.textContent ?? '').includes('标准模式'))).toBe(true);
  });

  it('切到极简模式后保存 → race.updateRole 载荷带 agentPreset=minimal（整链，不只看控件）', async () => {
    await mount(
      withDshBuilder({
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'standard' } },
      }),
    );
    const row = host.querySelector('[data-tune-role="builder"]');
    expect(row).not.toBeNull();
    const minimalBtn = Array.from(row!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('极简模式'),
    );
    expect(minimalBtn, '极简档按钮').toBeDefined();
    await act(async () => {
      minimalBtn!.click();
    });

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    expect(saveBtn, '保存按钮').toBeDefined();
    await act(async () => {
      saveBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const calls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const update = calls.find((c) => c[0] === 'race.updateRole');
    expect(update, '必须真的调用 race.updateRole').toBeDefined();
    const payload = update![1] as { role: string; cfg: { agentPreset?: string } };
    expect(payload.role).toBe('builder');
    expect(payload.cfg.agentPreset).toBe('minimal');
  });

  it('锁定态换引擎往返（dsh→codex→dsh）保存后仍带 agentPreset=minimal（整链）', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'dsh', label: 'DeepSeek Harness', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
          { id: 'claude', label: 'Claude Code', available: true },
        ];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: { models: [{ value: 'm', label: 'm', efforts: [], provider: 'openai', providerLabel: 'OpenAI' }] },
          dsh: { models: [{ value: 'deepseek-r1', label: 'DeepSeek R1', efforts: [] }] },
          kimi: { models: [{ value: 'k3', label: 'k3', efforts: [] }] },
          claude: { models: [{ value: 'opus', label: 'opus', efforts: [] }] },
        };
      }
      return {};
    });
    await mount(
      withDshBuilder({
        roles: { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' } },
        sessions: { builder: 's1' },
      }),
    );
    const engineBtn = (): HTMLButtonElement =>
      host.querySelector('[data-tune-role="builder"] button[data-role-field="engine"]') as HTMLButtonElement;
    const pickEngine = async (label: string): Promise<void> => {
      await act(async () => {
        engineBtn().click();
      });
      const btn = Array.from(document.body.querySelectorAll('button')).find(
        (b) => !host.contains(b) && (b.textContent ?? '').trim() === label,
      );
      expect(btn, label).toBeDefined();
      await act(async () => {
        btn!.click();
      });
    };
    await pickEngine('Codex');
    await pickEngine('DSH');

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const calls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const update = calls.find((c) => c[0] === 'race.updateRole');
    expect(update).toBeDefined();
    const payload = update![1] as { cfg: { agentPreset?: string } };
    expect(payload.cfg.agentPreset).toBe('minimal');
  });

  it('执行者会话已创建 → 只读锁形展示当前模式，不再给可点档位', async () => {
    await mount(withDshBuilder({ sessions: { builder: 's1' } }));
    expect(host.textContent).toContain('极简模式');
    expect(host.querySelector('[data-preset-wing="readonly"]')).not.toBeNull();
    expect(host.querySelector('[data-preset-wing="editable"]')).toBeNull();
    const presetButtons = Array.from(host.querySelectorAll('[data-tune-role="builder"] button'));
    expect(presetButtons.some((b) => (b.textContent ?? '').includes('标准模式'))).toBe(false);
  });

  it('AI 初审失败/运行中：支持 preJudge 聚焦并下发 race.updateRole(preJudge)', async () => {
    const withPre = race('judging', {
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      roles: { ...ROLES, preJudge: { engine: 'codex', modelId: 'm' } },
    });
    await mount(withPre, 'preJudge');
    expect(host.querySelector('[data-tune-role="preJudge"]')).not.toBeNull();

    const engineBtn = host.querySelector('[data-tune-role="preJudge"] button[data-role-field="engine"]') as HTMLButtonElement;
    await act(async () => {
      engineBtn.click();
    });
    const kimiBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    );
    expect(kimiBtn).toBeDefined();
    await act(async () => {
      kimiBtn!.click();
    });

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    );
    await act(async () => {
      saveBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const calls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const update = calls.filter((c) => c[0] === 'race.updateRole').pop();
    expect(update).toBeDefined();
    expect((update![1] as { role: string; cfg: { engine: string } }).role).toBe('preJudge');
    expect((update![1] as { role: string; cfg: { engine: string } }).cfg.engine).toBe('kimi');
  });

  it('总控从 off 切入 auto 时动态显露 preJudge 行（按 judge 预填），保存原子携带 preJudgeConfig 调 race.setPreJudgeMode 且不先发 updateRole', async () => {
    (client.call as unknown as { mockClear?: () => void }).mockClear?.();
    const planOff = race('planning', { preJudgeMode: 'off' });
    await mount(planOff, undefined, true);
    expect(host.querySelector('[data-tune-role="preJudge"]')).toBeNull();

    const midBar = host.querySelector('[data-testid="mobile-race-mid-prejudge"]')!;
    const autoBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('全自动'))!;
    await act(async () => {
      autoBtn.click();
    });

    const preRow = host.querySelector('[data-tune-role="preJudge"]');
    expect(preRow).not.toBeNull();
    const engineBtn = preRow!.querySelector('button[data-role-field="engine"]') as HTMLButtonElement;
    await act(async () => {
      engineBtn.click();
    });
    const kimiBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    );
    expect(kimiBtn).toBeDefined();
    await act(async () => {
      kimiBtn!.click();
    });

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const calls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'race.updateRole' || c[0] === 'race.setPreJudgeMode',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('race.setPreJudgeMode');
    expect(calls[0]![1]).toEqual({
      raceId: 'r-tune',
      mode: 'auto',
      preJudgeConfig: { engine: 'kimi', modelId: 'k3' },
    });
  });

  it('P1-6：前次换执行者回退失败（sessions.builder 已清但仍有前任改动）时，同模型选清空回退允许保存并透传 revertBuilderChanges', async () => {
    (client.call as unknown as { mockClear?: () => void }).mockClear?.();
    const retryRace = race('building', {
      interrupted: true,
      sessions: {},
    });
    retryRace.roleViews.builder = {
      ...retryRace.roleViews.builder!,
      hasSession: false,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] },
    };
    await mount(retryRace, 'builder');

    // 未切第 3 模型也必须展示交接/回退栏
    const handover = host.querySelector('[data-testid="mobile-race-builder-handover"]');
    expect(handover).not.toBeNull();

    const saveBtn = (): HTMLButtonElement =>
      Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置')) as HTMLButtonElement;
    // 默认选 keep 且未改配置时禁用保存
    expect(saveBtn().disabled).toBe(true);

    // 点选「清空前任改动重做」后立即解锁保存
    const revertBtn = Array.from(handover!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空前任改动重做'),
    )!;
    await act(async () => {
      revertBtn.click();
    });
    expect(saveBtn().disabled).toBe(false);

    await act(async () => {
      saveBtn().click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const updateCalls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'race.updateRole',
    );
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]![1]).toEqual({
      raceId: 'r-tune',
      role: 'builder',
      cfg: { engine: 'codex', modelId: 'm' },
      revertBuilderChanges: true,
    });
  });

  it('P0-1：off 切 auto 且同时改其他角色时先调 race.setPreJudgeMode；若其失败则中止，不提前改其他角色', async () => {
    const planOff = race('planning', { preJudgeMode: 'off' });
    await mount(planOff, undefined, true);

    const midBar = host.querySelector('[data-testid="mobile-race-mid-prejudge"]')!;
    const autoBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('全自动'))!;
    await act(async () => {
      autoBtn.click();
    });

    // 同时修改 builder 引擎为 kimi
    const builderEngineBtn = host.querySelector('[data-tune-role="builder"] button[data-role-field="engine"]') as HTMLButtonElement;
    await act(async () => {
      builderEngineBtn.click();
    });
    const kimiBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    )!;
    await act(async () => {
      kimiBtn.click();
    });

    // 1. 先验证 setPreJudgeMode 失败时不发 updateRole
    const baseImpl = (client.call as unknown as { getMockImplementation: () => ((m: string, p?: unknown) => Promise<unknown>) | undefined }).getMockImplementation()!;
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'race.setPreJudgeMode') {
        throw new Error('race_invalid_state');
      }
      return baseImpl(method, params);
    });
    (client.call as unknown as { mockClear: () => void }).mockClear();

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const failedCalls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'race.updateRole' || c[0] === 'race.setPreJudgeMode',
    );
    expect(failedCalls.map((c) => c[0])).toEqual(['race.setPreJudgeMode']);

    // 2. 恢复成功响应后再保存：顺序必须是先 race.setPreJudgeMode 再 race.updateRole('builder')
    vi.spyOn(client, 'call').mockImplementation(baseImpl);
    (client.call as unknown as { mockClear: () => void }).mockClear();

    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const okCalls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'race.updateRole' || c[0] === 'race.setPreJudgeMode',
    );
    expect(okCalls.map((c) => [c[0], (c[1] as { role?: string } | undefined)?.role])).toEqual([
      ['race.setPreJudgeMode', undefined],
      ['race.updateRole', 'builder'],
    ]);
  });

  it('builder 初始 modelId 为空被目录默认值物化后，不应误现 MobileBuilderHandoverBar', async () => {
    const blankBuilder = race('building', {
      roles: { ...ROLES, builder: { engine: 'codex', modelId: '' } },
      sessions: { builder: 's-b-blank' },
    });
    blankBuilder.roleViews.builder = {
      ...blankBuilder.roleViews.builder!,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] },
    };
    await mount(blankBuilder, 'builder');
    expect(host.querySelector('[data-testid="mobile-race-builder-handover"]')).toBeNull();
  });

  it('未交付（stage=done）换执行者续修：正确显露 builder 行与交接条并透传 builderConfig', async () => {
    (client.call as unknown as { mockClear?: () => void }).mockClear?.();
    const undeliv = race('done', {
      outcome: 'undelivered',
      repairRound: 3,
      maxRepairRounds: 3,
      delivered: false,
      audit: { passed: false, issues: ['lint'] },
      sessions: { builder: 's-b-undeliv' },
    });
    undeliv.roleViews.builder = {
      ...undeliv.roleViews.builder!,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] },
    };
    root = createRoot(host);
    await act(async () => {
      root!.render(<RaceTuneSheet race={undeliv} open onClose={() => undefined} focusRole="builder" reopenRounds={3} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-tune-role="builder"]')).not.toBeNull();

    const engineBtn = host.querySelector('[data-tune-role="builder"] button[data-role-field="engine"]') as HTMLButtonElement;
    await act(async () => {
      engineBtn.click();
    });
    const kimiBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    );
    await act(async () => {
      kimiBtn!.click();
    });
    expect(host.querySelector('[data-testid="mobile-race-builder-handover"]')).not.toBeNull();

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('续修'))!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const reopenCall = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find(
      (c) => c[0] === 'race.reopen',
    );
    expect(reopenCall?.[1]).toEqual(
      expect.objectContaining({
        raceId: 'r-tune',
        addRounds: 3,
        builderConfig: expect.objectContaining({ engine: 'kimi' }),
      }),
    );
  });

  it('P1-2：repairing 同批修改 builder(清空前任改动重做) 与 auditor 时先以 deferResume 保存 auditor，最后发 builder 回退', async () => {
    (client.call as unknown as { mockClear?: () => void }).mockClear?.();
    const repairingRace = race('repairing', {
      sessions: { builder: 's-b-1', auditor: 's-a-1' },
      audit: { passed: false, issues: ['err'] },
    });
    repairingRace.roleViews.builder = {
      ...repairingRace.roleViews.builder!,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['a.ts', 'b.ts'] },
    };
    await mount(repairingRace);

    // 1. 改 builder 为 Kimi Code，并选「清空前任改动重做」
    const builderEngineBtn = host.querySelector(
      '[data-tune-role="builder"] button[data-role-field="engine"]',
    ) as HTMLButtonElement;
    await act(async () => {
      builderEngineBtn.click();
    });
    const kimiBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    )!;
    await act(async () => {
      kimiBtn.click();
    });
    const handover = host.querySelector('[data-testid="mobile-race-builder-handover"]')!;
    const revertBtn = Array.from(handover.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空前任改动重做'),
    )!;
    await act(async () => {
      revertBtn.click();
    });

    // 2. 改 auditor 为 Codex
    const auditorEngineBtn = host.querySelector(
      '[data-tune-role="auditor"] button[data-role-field="engine"]',
    ) as HTMLButtonElement;
    await act(async () => {
      auditorEngineBtn.click();
    });
    const codexBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Codex',
    )!;
    await act(async () => {
      codexBtn.click();
    });

    // 3. 保存：必须先发 auditor(deferResume: true)，再发 builder(revertBuilderChanges: true)
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const updateCalls = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'race.updateRole',
    );
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[0]![1]).toEqual(
      expect.objectContaining({
        raceId: 'r-tune',
        role: 'auditor',
        deferResume: true,
      }),
    );
    expect(updateCalls[1]![1]).toEqual(
      expect.objectContaining({
        raceId: 'r-tune',
        role: 'builder',
        revertBuilderChanges: true,
      }),
    );
  });

  it('进行中选手仅改思考深度保存 → 按 hot/next-turn 回执分流提示', async () => {
    const toastSpy = vi.spyOn(useRemoteStore.getState(), 'showToast').mockImplementation(() => undefined);
    let nextEffortEffect: 'hot' | 'next-turn' | undefined = 'next-turn';
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
          { id: 'claude', label: 'Claude Code', available: true },
        ];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: [{ value: 'm', label: 'm', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', provider: 'openai', providerLabel: 'OpenAI' }],
          },
          kimi: { models: [{ value: 'k3', label: 'k3', efforts: [] }] },
          claude: { models: [{ value: 'opus', label: 'opus', efforts: [] }] },
        };
      }
      if (method === 'race.updateRole') {
        return nextEffortEffect ? { effortEffect: nextEffortEffect } : {};
      }
      return {};
    });

    const runningPlanning = race('planning', {
      roles: { ...ROLES, racerA: { engine: 'codex', modelId: 'm', effort: 'high' } },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    runningPlanning.roleViews.racerA = { ...runningPlanning.roleViews.racerA!, memberStatus: 'running' };
    await mount(runningPlanning, 'racerA');

    const effortBtn = host.querySelector(
      '[data-tune-role="racerA"] button[data-role-field="effort"]',
    ) as HTMLButtonElement;
    expect(effortBtn).not.toBeNull();
    await act(async () => {
      effortBtn.click();
    });
    const xhighBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase().includes('extra high'),
    );
    expect(xhighBtn).toBeDefined();
    await act(async () => {
      xhighBtn!.click();
    });

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toastSpy).toHaveBeenCalledWith('思考深度已保存，当前回合不打断，下一回合生效', { duration: 4000 });

    // hot 回执 -> 提示下一次调用生效
    toastSpy.mockClear();
    nextEffortEffect = 'hot';
    await act(async () => {
      effortBtn.click();
    });
    const lowBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase() === 'low',
    );
    expect(lowBtn).toBeDefined();
    await act(async () => {
      lowBtn!.click();
    });
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toastSpy).toHaveBeenCalledWith('已热切思考深度，下一次调用生效', { duration: 4000 });
  });

  it('空 modelId 角色被目录默认物化后仅改思考深度 → RPC 保持 modelId 为空（不误触发重建）', async () => {
    const rpcSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [{ id: 'codex', label: 'Codex', available: true }];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: [{ value: 'm', label: 'm', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', provider: 'openai', providerLabel: 'OpenAI' }],
          },
        };
      }
      if (method === 'race.updateRole') return { effortEffect: 'hot' };
      return {};
    });
    rpcSpy.mockClear();

    const emptyModelRace = race('planning', {
      roles: { ...ROLES, racerA: { engine: 'codex', modelId: '', effort: 'high' } },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    emptyModelRace.roleViews.racerA = { ...emptyModelRace.roleViews.racerA!, memberStatus: 'running' };
    await mount(emptyModelRace, 'racerA');

    const effortBtn = host.querySelector(
      '[data-tune-role="racerA"] button[data-role-field="effort"]',
    ) as HTMLButtonElement;
    await act(async () => {
      effortBtn.click();
    });
    const xhighBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase().includes('extra high'),
    )!;
    await act(async () => {
      xhighBtn.click();
    });
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    const updateCalls = rpcSpy.mock.calls.filter((c) => c[0] === 'race.updateRole');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]![1]).toEqual(
      expect.objectContaining({
        raceId: 'r-tune',
        role: 'racerA',
        cfg: { engine: 'codex', modelId: '', effort: 'xhigh' },
      }),
    );
  });

  it('混合保存弹「运行中角色已热切，其余已保存」；保存中冻结全部控件；切到另一场赛马后忽略旧回包', async () => {
    const toastSpy = vi.spyOn(useRemoteStore.getState(), 'showToast').mockImplementation(() => undefined);
    const onClose = vi.fn();
    let resolveFirst!: (val: unknown) => void;
    const rpcSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [{ id: 'codex', label: 'Codex', available: true }];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: [{ value: 'm', label: 'm', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', provider: 'openai', providerLabel: 'OpenAI' }],
          },
        };
      }
      if (method === 'race.updateRole') {
        const p = params as { role?: string };
        if (p?.role === 'racerA') {
          return new Promise((res) => {
            resolveFirst = res;
          });
        }
        return {};
      }
      return {};
    });

    const r1 = race('planning', {
      id: 'r1',
      roles: {
        ...ROLES,
        racerA: { engine: 'codex', modelId: 'm', effort: 'high' },
        builder: { engine: 'codex', modelId: 'm', effort: 'high' },
      },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    r1.roleViews.racerA = { ...r1.roleViews.racerA!, memberStatus: 'running' };
    r1.roleViews.builder = { ...r1.roleViews.builder!, memberStatus: 'waiting' };

    root = createRoot(host);
    await act(async () => {
      root!.render(<RaceTuneSheet race={r1} open overall onClose={onClose} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const pickEffort = async (role: string, textIncludes: string): Promise<void> => {
      const btn = host.querySelector(`[data-tune-role="${role}"] button[data-role-field="effort"]`) as HTMLButtonElement;
      await act(async () => {
        btn.click();
      });
      const matches = Array.from(document.body.querySelectorAll('button')).filter(
        (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase().includes(textIncludes),
      );
      const opt = matches[matches.length - 1]!;
      expect(opt).toBeDefined();
      await act(async () => {
        opt.click();
      });
    };

    await pickEffort('racerA', 'extra high');
    await pickEffort('builder', 'low');

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });

    // 保存中：角色字段、审计人数分段钮、初审控件全部冻结
    const roleBtns = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-tune-role="racerA"] button[data-role-field]'),
    );
    expect(roleBtns.every((b) => b.disabled)).toBe(true);
    const preJudgeBtns = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-race-mid-prejudge"] button'),
    );
    expect(preJudgeBtns.length).toBeGreaterThan(0);
    expect(preJudgeBtns.every((b) => b.disabled)).toBe(true);

    // 正常完成：弹混合文案并关闭
    await act(async () => {
      resolveFirst({ effortEffect: 'hot' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toastSpy).toHaveBeenCalledWith('运行中角色已热切，其余已保存', { duration: 4000 });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 代次守卫：切换 race.id 后旧回包不得继续发 builder、不得弹 Toast、不得关闭新抽屉
    toastSpy.mockClear();
    onClose.mockClear();
    rpcSpy.mockClear();
    await act(async () => {
      root!.render(<RaceTuneSheet race={{ ...r1, id: 'r1b' }} open overall onClose={onClose} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await pickEffort('racerA', 'extra high');
    await pickEffort('builder', 'low');
    const saveBtn2 = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn2.click();
      await Promise.resolve();
    });
    await act(async () => {
      root!.render(<RaceTuneSheet race={{ ...r1, id: 'r2' }} open overall onClose={onClose} />);
    });
    await act(async () => {
      resolveFirst({ effortEffect: 'hot' });
      await new Promise((r) => setTimeout(r, 0));
    });
    const staleUpdateCalls = rpcSpy.mock.calls.filter((c) => c[0] === 'race.updateRole');
    expect(staleUpdateCalls).toHaveLength(1);
    expect(toastSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('打开中阶段推进：保留草稿与 rawOrigRef(空 modelId 安全)、增量锁定初审/审计人数、进入 done 只读禁保存', async () => {
    const rpcSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'kimi', label: 'Kimi Code', available: true },
          { id: 'claude', label: 'Claude Code', available: true },
        ];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          codex: {
            models: [{ value: 'm', label: 'm', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', provider: 'openai', providerLabel: 'OpenAI' }],
          },
          kimi: { models: [{ value: 'k3', label: 'k3', efforts: ['high'] }] },
          claude: { models: [{ value: 'opus', label: 'opus', efforts: ['high'] }] },
        };
      }
      if (method === 'race.updateRole') return {};
      return {};
    });
    rpcSpy.mockClear();

    const baseRoles: TestRaceRoleOverrides = {
      ...ROLES,
      racerA: { engine: 'codex', modelId: '', effort: 'high' },
      racerB: { engine: 'kimi', modelId: 'k3', effort: 'high' },
    };
    const r0 = race('planning', { roles: baseRoles, preJudgeMode: 'off', sessions: { racerA: 's-a' } });
    root = createRoot(host);
    const renderRace = async (next: RaceViewModel<string>): Promise<void> => {
      await act(async () => {
        root!.render(<RaceTuneSheet race={next} open overall onClose={() => undefined} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderRace(r0);
    expect(host.querySelector('[data-testid="race-tune-stage-notice"]')).toBeNull();

    // 1. 修改初审模式、racerA(空 modelId 仅改 effort -> xhigh)、judge 引擎 -> Kimi Code
    const suggestBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-race-mid-prejudge"] button'),
    ).find((b) => (b.textContent ?? '').includes('仅建议'))!;
    await act(async () => {
      suggestBtn.click();
    });

    const racerAEffortBtn = host.querySelector(
      '[data-tune-role="racerA"] button[data-role-field="effort"]',
    ) as HTMLButtonElement;
    await act(async () => {
      racerAEffortBtn.click();
    });
    const xhighMatches = Array.from(document.body.querySelectorAll('button')).filter(
      (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase().includes('extra high'),
    );
    await act(async () => {
      xhighMatches[xhighMatches.length - 1]!.click();
    });

    const judgeEngBtn = host.querySelector(
      '[data-tune-role="judge"] button[data-role-field="engine"]',
    ) as HTMLButtonElement;
    await act(async () => {
      judgeEngBtn.click();
    });
    const kimiMatches = Array.from(document.body.querySelectorAll('button')).filter(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Kimi Code',
    );
    await act(async () => {
      kimiMatches[kimiMatches.length - 1]!.click();
    });

    // 2. planning -> judging：保留全部修改、同步未改 racerB（kimi -> claude），顶部显示保留提示
    await renderRace(
      race('judging', {
        roles: { ...baseRoles, racerB: { engine: 'claude', modelId: 'opus', effort: 'high' } },
        preJudgeMode: 'off',
        sessions: { racerA: 's-a' },
      }),
    );
    expect(host.querySelector('[data-testid="race-tune-stage-notice"]')?.textContent).toContain(
      '赛马已进入「裁判融合」，已保留你的修改',
    );
    expect(host.querySelector('[data-tune-role="judge"]')?.textContent).toContain('Kimi');
    expect(host.querySelector('[data-tune-role="racerB"]')?.textContent).toContain('Claude');

    // 3. judging -> building：初审模式锁定复位，racerA 与 judge 保留
    await renderRace(
      race('building', {
        roles: { ...baseRoles, racerB: { engine: 'claude', modelId: 'opus', effort: 'high' } },
        preJudgeMode: 'off',
        sessions: { racerA: 's-a' },
      }),
    );
    const noticeBuild = host.querySelector('[data-testid="race-tune-stage-notice"]')?.textContent ?? '';
    expect(noticeBuild).toContain('赛马已进入「执行」');
    expect(noticeBuild).toContain('初审模式');
    expect(host.querySelector('[data-testid="mobile-race-mid-prejudge"]')).toBeNull();

    // 4. 在 building 下同时改审计人数 1 -> 2 并改审计引擎 -> Codex，再推进到 auditing：
    //    人数锁回 1 名，审计引擎修改不丢失（从 auditorCtrl 合回 drafts）！
    const aud2Btn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === '2')!;
    await act(async () => {
      aud2Btn.click();
    });
    const audEngBtn = host.querySelector(
      '[data-tune-role="auditor"] button[data-role-field="engine"]',
    ) as HTMLButtonElement;
    await act(async () => {
      audEngBtn.click();
    });
    const codexMatches = Array.from(document.body.querySelectorAll('button')).filter(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Codex',
    );
    await act(async () => {
      codexMatches[codexMatches.length - 1]!.click();
    });

    await renderRace(
      race('auditing', {
        roles: { ...baseRoles, racerB: { engine: 'claude', modelId: 'opus', effort: 'high' } },
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', auditor: 's-aud' },
      }),
    );
    const noticeAudit = host.querySelector('[data-testid="race-tune-stage-notice"]')?.textContent ?? '';
    expect(noticeAudit).toContain('赛马已进入「独立审计」');
    expect(noticeAudit).toContain('审计人数');
    expect(host.querySelector('[data-tune-role="auditor2"]')).toBeNull();
    expect(host.querySelector('[data-tune-role="auditor"]')?.textContent).toContain('Codex');

    // 5. 推进到 done：保留角色只读与提示，禁用保存按钮
    await renderRace(
      race('done', {
        outcome: 'delivered',
        roles: { ...baseRoles, racerB: { engine: 'claude', modelId: 'opus', effort: 'high' } },
        preJudgeMode: 'off',
        sessions: { racerA: 's-a', auditor: 's-aud' },
      }),
    );
    expect(host.querySelector('[data-testid="race-tune-stage-notice"]')?.textContent).toContain(
      '赛马已结束，当前修改已无法保存',
    );
    const doneSaveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    ) as HTMLButtonElement;
    expect(doneSaveBtn.disabled).toBe(true);

    // 6. 新开一场 validation：stage 推进后点击保存，racerA 仍保持空 modelId（rawOrigRef 未丢）
    await act(async () => {
      root!.render(
        <RaceTuneSheet
          race={race('planning', { id: 'r-raw', roles: baseRoles, sessions: { racerA: 's-a' } })}
          open
          overall
          onClose={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const eff2 = host.querySelector(
      '[data-tune-role="racerA"] button[data-role-field="effort"]',
    ) as HTMLButtonElement;
    await act(async () => {
      eff2.click();
    });
    const xhigh2 = Array.from(document.body.querySelectorAll('button')).filter(
      (b) => !host.contains(b) && (b.textContent ?? '').trim().toLowerCase().includes('extra high'),
    );
    await act(async () => {
      xhigh2[xhigh2.length - 1]!.click();
    });
    await act(async () => {
      root!.render(
        <RaceTuneSheet
          race={race('judging', { id: 'r-raw', roles: baseRoles, sessions: { racerA: 's-a' } })}
          open
          overall
          onClose={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    rpcSpy.mockClear();
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('保存配置'),
    )!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const updateCalls = rpcSpy.mock.calls.filter((c) => c[0] === 'race.updateRole');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]![1]).toEqual(
      expect.objectContaining({
        raceId: 'r-raw',
        role: 'racerA',
        cfg: { engine: 'codex', modelId: '', effort: 'xhigh' },
      }),
    );
  });

  it('preJudgeMode=off 但 roles.preJudge 已存在独立配置：阶段推进静默；切建议显原配置；改后切回关闭仍静默', async () => {
    const distinctRoles: TestRaceRoleOverrides = {
      ...ROLES,
      judge: { engine: 'codex', modelId: 'm' },
      preJudge: { engine: 'kimi', modelId: 'k3' },
    };
    const r0 = race('planning', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off' });
    root = createRoot(host);
    const renderRace = async (next: RaceViewModel<string>): Promise<void> => {
      await act(async () => {
        root!.render(<RaceTuneSheet race={next} open overall onClose={() => undefined} />);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderRace(r0);
    await renderRace(race('rebuttal', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off' }));
    expect(host.querySelector('[data-testid="race-tune-stage-notice"]')).toBeNull();

    const midBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-race-mid-prejudge"] button'));
    await act(async () => {
      midBtns.find((b) => (b.textContent ?? '').includes('仅建议'))!.click();
    });
    const preJudgeRow = host.querySelector('[data-tune-role="preJudge"]')!;
    expect(preJudgeRow).not.toBeNull();
    expect(preJudgeRow.textContent).toContain('Kimi');

    const preEngBtn = preJudgeRow.querySelector('button[data-role-field="engine"]') as HTMLButtonElement;
    await act(async () => {
      preEngBtn.click();
    });
    const claudeOpts = Array.from(document.body.querySelectorAll('button')).filter(
      (b) => !host.contains(b) && (b.textContent ?? '').trim() === 'Claude Code',
    );
    await act(async () => {
      claudeOpts[claudeOpts.length - 1]!.click();
    });
    await act(async () => {
      midBtns.find((b) => (b.textContent ?? '').includes('关闭'))!.click();
    });
    expect(host.querySelector('[data-tune-role="preJudge"]')).toBeNull();

    await renderRace(race('judging', { id: 'r-pre-off', roles: distinctRoles, preJudgeMode: 'off' }));
    expect(host.querySelector('[data-testid="race-tune-stage-notice"]')).toBeNull();
  });
});
