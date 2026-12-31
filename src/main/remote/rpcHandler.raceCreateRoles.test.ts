/**
 * race.create 角色配置兜底与显式清空契约单测：
 * - 缺席的角色仍按 defaults.roles[key] 继承；
 * - 显式传入空串 effort / agentPreset 必须清空，绝不回落遗留 defaults；
 * - 切换引擎时不串联旧引擎 modelId / effort / agentPreset，同引擎切换模型时不串联旧模型 effort；
 * - auditor2 / auditor3 不继承 slot 1（defaults.roles.auditor）的遗留 modelId / effort；
 * - 非 builder 或不支持 preset 的引擎自动剥离 agentPreset。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceCreateRequest } from '@shared/race';
import { RpcHandler } from './rpcHandler';

const DEFAULT_ROLES = {
  racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
  racerB: { engine: 'codex', modelId: 'gpt-5', effort: 'medium' },
  judge: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
  builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
  auditor: { engine: 'codex', modelId: 'old-legacy', effort: 'max' },
};

function makeHandler(): {
  raceCreate: (p: Record<string, unknown>) => Promise<unknown>;
  created: RaceCreateRequest[];
} {
  const created: RaceCreateRequest[] = [];
  const deps = {
    sessions: {
      list: () => [{ id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 }],
      getMessages: () => [],
      metaOf: (id: string) =>
        id === 'sess-1' ? { id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 } : undefined,
      hasSession: (id: string) => id === 'sess-1',
      isArchived: () => false,
      linkChanges: () => undefined,
    },
    settings: {
      get: () => ({
        race: { enableRacerC: false, defaultPreJudgeMode: 'off', roles: DEFAULT_ROLES },
      }),
    },
    race: {
      create: (req: RaceCreateRequest) => {
        created.push(req);
        return {
          id: 'race-1',
          prompt: req.prompt,
          cwd: '',
          roles: req.roles,
          stage: 'planning',
          sessions: {},
          finalPlanVersion: 1,
          annotations: [],
          repairRound: 0,
          maxRepairRounds: 3,
          createdAt: 1,
          updatedAt: 1,
        };
      },
      list: () => [],
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceCreate(p: Record<string, unknown>): Promise<unknown>;
  };
  return { raceCreate: (p) => handler.raceCreate(p), created };
}

const baseParams = { parentSessionId: 'sess-1', prompt: '测试角色解析', contextSeed: '' };

describe('race.create · 角色 effort / agentPreset 兜底隔离与显式清空', () => {
  it('显式传空串 effort / agentPreset 会清空，绝不回落 defaults 遗留值', async () => {
    const { raceCreate, created } = makeHandler();
    await raceCreate({
      ...baseParams,
      roles: {
        auditor: { engine: 'codex', modelId: 'old-legacy', effort: '' },
        builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: '   ', agentPreset: '' },
      },
    });
    const roles = created[0]!.roles;
    expect(roles.auditor).toEqual({ engine: 'codex', modelId: 'old-legacy' });
    expect(roles.builder).toEqual({ engine: 'dsh', modelId: 'deepseek-r1' });
  });

  it('未传的角色继续继承 defaults；切换引擎不串联 modelId/effort/agentPreset；同引擎换模型不串联 effort', async () => {
    const { raceCreate, created } = makeHandler();
    await raceCreate({
      ...baseParams,
      roles: {
        racerA: { engine: 'claude' },
        auditor: { engine: 'codex', modelId: 'gpt-5-default' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
      },
    });
    const roles = created[0]!.roles;
    expect(roles.racerB).toEqual({ engine: 'codex', modelId: 'gpt-5', effort: 'medium' });
    expect(roles.racerA).toEqual({ engine: 'claude', modelId: '' });
    expect(roles.auditor).toEqual({ engine: 'codex', modelId: 'gpt-5-default' });
    expect(roles.builder).toEqual({ engine: 'codex', modelId: 'gpt-5' });
  });

  it('同引擎且未传 agentPreset 时保留 builder preset；非 builder 一律剥离 agentPreset', async () => {
    const { raceCreate, created } = makeHandler();
    await raceCreate({
      ...baseParams,
      roles: {
        racerA: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' },
        builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'low' },
      },
    });
    const roles = created[0]!.roles;
    expect(roles.racerA).toEqual({ engine: 'dsh', modelId: 'deepseek-r1' });
    expect(roles.builder).toEqual({ engine: 'dsh', modelId: 'deepseek-r1', effort: 'low', agentPreset: 'minimal' });
  });

  it('auditor2 / auditor3 不继承 defaults.roles.auditor 的遗留 modelId 与 effort', async () => {
    const { raceCreate, created } = makeHandler();
    await raceCreate({
      ...baseParams,
      roles: {
        auditor2: { engine: 'codex', modelId: 'old-legacy' },
        auditor3: {},
      },
    });
    const roles = created[0]!.roles;
    expect(roles.auditor2).toEqual({ engine: 'codex', modelId: 'old-legacy' });
    expect(roles.auditor3).toEqual({ engine: 'codex', modelId: '' });
  });
});
