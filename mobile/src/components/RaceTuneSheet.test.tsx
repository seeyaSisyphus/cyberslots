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
import { client } from '../store/remoteStore';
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
    expect(hasRoleRow('审计')).toBe(true);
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
    expect(hasRoleRow('审计')).toBe(true);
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

    const modelSpan = host.querySelector('.font-mono');
    expect(modelSpan, '卡面应有 font-mono 模型展示').not.toBeNull();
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
    for (const label of ['选手 A', '选手 B', '选手 C', '裁判', '执行者', '审计']) {
      expect(hasRoleRow(label), label).toBe(true);
    }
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
});
