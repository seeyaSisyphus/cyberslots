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

import RaceTuneSheet from './RaceTuneSheet';
import { client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteRaceGroup, RemoteRaceRole, RemoteRaceRoleConfig } from '../rpc/protocol';

const ROLES: Partial<Record<string, RemoteRaceRoleConfig>> = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  racerC: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'claude', modelId: 'opus' },
};

function race(stage: RemoteRaceGroup['stage'], over: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'r-tune',
    prompt: '把 X 改成 Y',
    stage,
    repairRound: 0,
    roles: ROLES,
    sessions: {},
    roleViews: {},
    finalPlanVersion: 1,
    hasFinalPlan: stage === 'building' || stage === 'auditing' || stage === 'repairing' || stage === 'done',
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as RemoteRaceGroup;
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

  async function mount(g: RemoteRaceGroup, focusRole?: RemoteRaceRole): Promise<string> {
    root = createRoot(host);
    await act(async () => {
      root!.render(<RaceTuneSheet race={g} open onClose={() => undefined} focusRole={focusRole} />);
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
    // 模型 chip = 含 font-mono 展示名的那个按钮（引擎 chip / 思考档 chip 都没有）
    const modelBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.querySelector('.font-mono') !== null && (b.textContent ?? '').includes('模型'),
    );
    expect(modelBtn, '执行者的模型 chip').toBeDefined();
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
});
