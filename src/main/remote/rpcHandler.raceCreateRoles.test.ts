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
vi.mock('../config/customAcpProfileStore', () => ({
  customAcpProfileStore: {
    getModelCatalog: () => ({ labels: { 'acp-raw': 'Custom ACP Pretty' }, models: [{ id: 'acp-raw', name: 'Custom ACP Pretty' }] }),
  },
}));

import type { RaceCreateRequest, RaceGroup } from '@shared/race';
import type { RaceDistillStartRequest } from '@shared/raceDistill';
import { RpcHandler } from './rpcHandler';

const DEFAULT_ROLES = {
  racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
  racerB: { engine: 'codex', modelId: 'gpt-5', effort: 'medium' },
  judge: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
  builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
  auditor: { engine: 'codex', modelId: 'old-legacy', effort: 'max' },
};

function makeHandler(group?: RaceGroup): {
  raceCreate: (p: Record<string, unknown>) => Promise<unknown>;
  raceList: () => Promise<unknown>;
  distillStart: (p: Record<string, unknown>) => Promise<unknown>;
  created: RaceCreateRequest[];
  distillCalls: RaceDistillStartRequest[];
  systemNotes: Array<{ sessionId: string; text: string }>;
} {
  const created: RaceCreateRequest[] = [];
  const distillCalls: RaceDistillStartRequest[] = [];
  const systemNotes: Array<{ sessionId: string; text: string }> = [];
  const raceControl = {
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
    list: () => group ? [group] : [],
  };
  const deps = {
    sessions: {
      list: () => [{ id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 }],
      getMessages: () => [],
      metaOf: (id: string) =>
        id === 'sess-1' ? { id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 } : undefined,
      hasSession: (id: string) => id === 'sess-1',
      isArchived: () => false,
      linkChanges: () => undefined,
      appendSystemText: async (sessionId: string, text: string) => {
        systemNotes.push({ sessionId, text });
      },
    },
    settings: {
      get: () => ({
        race: { enableRacerC: false, defaultPreJudgeMode: 'off', roles: DEFAULT_ROLES },
      }),
    },
    race: raceControl,
    ...(group ? {
        dshCatalog: {
          peekCatalog: () => ({
            models: [{ slug: 'common-agent', provider: 'deepseek', model: 'deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash', efforts: [] }],
            presets: [],
          }),
        },
      } : {}),
    application: {
      raceControl: {
        ...raceControl,
        distillStart: async (req: RaceDistillStartRequest) => {
          distillCalls.push(req);
          return { taskId: 'distill-1' };
        },
      },
      sessionDispatch: { autoTitleIfDefault: () => undefined },
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceCreate(p: Record<string, unknown>): Promise<unknown>;
    handle(method: string, params: Record<string, unknown>, ctx: unknown): Promise<unknown>;
  };
  return {
    raceCreate: (p) => handler.raceCreate(p),
    raceList: () => handler.handle('race.list', {}, { connId: 'test', deviceId: 'test' }),
    distillStart: (p) => handler.handle('race.distillStart', p, { connId: 'test', deviceId: 'test' }),
    created,
    distillCalls,
    systemNotes,
  };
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

  it('race.list 兜底投影使用活目录别名，不被冷启动技术 ID 固化', async () => {
    const group: RaceGroup = {
      id: 'race-live-dsh',
      prompt: 'dsh label',
      cwd: '',
      roles: {
        racerA: { engine: 'dsh', modelId: 'common-agent' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      stage: 'planning',
      sessions: {},
      finalPlanVersion: 0,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    };
    const { raceList } = makeHandler(group);
    const projected = await raceList() as Array<{ viewModel?: { roleViews: Record<string, { displayModelLabel?: string }> } }>;
    expect(projected[0]?.viewModel?.roleViews.racerA?.displayModelLabel).toBe('deepseek-v4.1-flash');
  });

  it('race.list 兼容投影使用 custom ACP 生产目录别名', async () => {
    const group: RaceGroup = {
      id: 'race-live-acp',
      prompt: 'acp label',
      cwd: '',
      roles: {
        racerA: { engine: 'acp', modelId: 'acp-raw' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      stage: 'planning',
      sessions: {},
      finalPlanVersion: 0,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    };
    const { raceList } = makeHandler(group);
    const projected = await raceList() as Array<{ viewModel?: { roleViews: Record<string, { displayModelLabel?: string }> } }>;
    expect(projected[0]?.viewModel?.roleViews.racerA?.displayModelLabel).toBe('Custom ACP Pretty');
  });

  it('race.distillStart 将 inheritedImageLimit 透传到提炼服务', async () => {
    const { distillStart, distillCalls } = makeHandler();
    await distillStart({
      hostSessionId: 'sess-1',
      mode: 'build_audit',
      launchRunId: 'lr-1',
      inheritedImageLimit: 1,
    });
    expect(distillCalls).toHaveLength(1);
    expect(distillCalls[0]?.inheritedImageLimit).toBe(1);
  });

  it('★ 移动端 race.create 会向宿主写入单行「已发起赛马」锚点，并清洗多行 Markdown 标题', async () => {
    const { raceCreate, systemNotes } = makeHandler();
    await raceCreate({
      parentSessionId: 'sess-1',
      prompt: '## 目标\n执行并审计：一、最终方案',
      contextSeed: '',
    });
    expect(systemNotes).toEqual([
      { sessionId: 'sess-1', text: '已发起赛马 · 执行并审计：一、最终方案' },
    ]);
  });

  it('幂等 continuationRequestId 命中既有赛马时不重复写入发起锚点', async () => {
    const existing: RaceGroup = {
      id: 'race-1',
      mode: 'build_audit',
      prompt: '执行并审计：一、最终方案',
      cwd: '',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        racerB: { engine: 'codex', modelId: 'gpt-5', effort: 'medium' },
        judge: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
        auditor: { engine: 'codex', modelId: 'old-legacy', effort: 'max' },
      },
      stage: 'building',
      sessions: {},
      finalPlanVersion: 0,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      continuationRequestId: 'cont-req-1',
      createdAt: 1,
      updatedAt: 1,
    };
    const { raceCreate, systemNotes } = makeHandler(existing);
    await raceCreate({
      parentSessionId: 'sess-1',
      mode: 'build_audit',
      continuationRequestId: 'cont-req-1',
      sourcePlan: '一、最终方案\n\n详细施工步骤',
      prompt: '执行并审计：一、最终方案',
      contextSeed: '',
    });
    expect(systemNotes).toEqual([]);
  });
});
