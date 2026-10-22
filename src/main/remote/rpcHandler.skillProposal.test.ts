/**
 * skill.proposalSave —— 手机端技能提案保存的**权威链路**契约：
 *   · 线上只传定位（sessionId / messageId / index / targets）；提案正文由主进程按
 *     messageId 回读权威消息取得，渲染层传入的 name/skillMd 一律不信任；
 *   · 只有终态成功（completed 且正文不是错误）才允许写盘；
 *   · 赛马角色会话（无人值守泳道）只读：结构化拒绝且绝不调用保存服务；
 *   · 成功后广播 settings（注册表/投影状态变了，桌面与在线手机端都要重载）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// 本文件只验证保存链路：settings 夹具是局部最小对象，不满足 toPublicSettings 的全字段
// 读取；把公开投影桩空即可（广播调用本身仍被断言）。
vi.mock('./settingsProjection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settingsProjection')>();
  return { ...actual, toPublicSettings: () => ({}) };
});

import type { AppSettings, SessionMeta, UnifiedMessage } from '@shared/types';
import type { SkillProposalSaveResult, SkillProposalStatusResult } from '@shared/ipc';

import { RpcHandler } from './rpcHandler';

const proposalMd = '---\nname: review-loop\ndescription: "Iterate"\n---\n\nBODY\n';

function toolMessage(overrides: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'msg-1',
    turnId: 1,
    title: 'propose_skills',
    toolKind: 'skill_proposal',
    status: 'completed',
    createdAt: 1,
    content: {
      text: 'Shown 1 skill proposal(s)',
      skillProposals: {
        items: [
          {
            name: 'review-loop',
            kind: 'new',
            description: 'Iterate',
            skillMd: proposalMd,
          },
        ],
      },
    },
    ...overrides,
  } as UnifiedMessage;
}

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return { id: 's-1', title: 't', engine: 'claude', cwd: '/tmp/project', createdAt: 1, updatedAt: 1, ...overrides } as SessionMeta;
}

type SaveFn = (input: {
  sessionId: string;
  messageId: string;
  index: number;
  targets: string[];
  proposal: { name: string; skillMd: string };
  cwd?: string;
  engine?: string;
  extraRoots?: string[];
  expectedHash?: string;
}) => Promise<SkillProposalSaveResult>;

function makeRpc(opts: {
  messages?: UnifiedMessage[];
  session?: SessionMeta;
  save?: SaveFn;
  settings?: Partial<AppSettings>;
} = {}) {
  const saveProposal = vi.fn(
    opts.save ??
      (async () => ({
        ok: true as const,
        entry: { id: 'review-loop', name: 'review-loop' },
        targets: [{ target: 'claude', status: 'projected' }],
        alreadySaved: false,
      })),
  );
  const proposalStatusBatch = vi.fn(async (inputs: Array<{ index: number }>) =>
    inputs.map((input) => ({
      index: input.index,
      state: 'ready' as const,
      target: { kind: 'managed' as const, name: 'review-loop' },
      currentHash: 'a'.repeat(64),
    })),
  );
  const settings = {
    get: () => ({ language: 'zh', skillManager: true, skills: [], ...opts.settings }) as unknown as AppSettings,
  };
  const sessions = {
    list: () => [opts.session ?? meta()],
    getMessages: () => opts.messages ?? [toolMessage()],
    extraRootsOf: () => [],
  };
  const onSettingsChanged = vi.fn();
  const push = vi.fn();
  const rpc = new RpcHandler({
    settings,
    sessions,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push } as never,
    webPush: {} as never,
    onSettingsChanged,
    skillService: { saveProposal, proposalStatusBatch } as never,
  } as never);
  return { rpc, saveProposal, proposalStatusBatch, onSettingsChanged, push };
}

const params = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 's-1',
  messageId: 'msg-1',
  index: 0,
  targets: ['claude'],
  ...overrides,
});

const call = (rpc: RpcHandler, p: Record<string, unknown>): Promise<SkillProposalSaveResult> =>
  rpc.handle('skill.proposalSave', p, { connId: 'c1', deviceId: 'd1' }) as Promise<SkillProposalSaveResult>;

const callStatus = (rpc: RpcHandler, p: Record<string, unknown>): Promise<SkillProposalStatusResult> =>
  rpc.handle('skill.proposalStatus', p, { connId: 'c1', deviceId: 'd1' }) as Promise<SkillProposalStatusResult>;

describe('skill.proposalSave — 主进程权威保存', () => {
  beforeEach(() => vi.clearAllMocks());

  it('成功：用回读的权威提案保存，忽略调用方可能夹带的正文', async () => {
    const { rpc, saveProposal, onSettingsChanged, push } = makeRpc();
    const res = await call(
      rpc,
      params({ name: 'evil', skillMd: 'EVIL', targets: ['claude', 'unknown-target', 'claude'] }),
    );
    expect(res.ok).toBe(true);
    expect(saveProposal).toHaveBeenCalledTimes(1);
    const input = saveProposal.mock.calls[0]![0] as unknown as {
      sessionId: string;
      messageId: string;
      index: number;
      targets: string[];
      proposal: { name: string; skillMd: string };
      cwd?: string;
      engine?: string;
      extraRoots?: string[];
    };
    expect(input.sessionId).toBe('s-1');
    expect(input.messageId).toBe('msg-1');
    expect(input.index).toBe(0);
    // 发现技能就地改进所需的会话定位与 slash.list 同源。
    expect(input.cwd).toBe('/tmp/project');
    expect(input.engine).toBe('claude');
    expect(input.extraRoots).toEqual([]);
    // 未知 target 丢弃、重复去重（顺序按 SKILL_TARGET_IDS）。
    expect(input.targets).toEqual(['claude']);
    // 正文来自消息库，不是调用方。
    expect(input.proposal.name).toBe('review-loop');
    expect(input.proposal.skillMd).toBe(proposalMd);
    // 成功后广播 settings（桌面渲染层 + 在线手机端）。
    expect(onSettingsChanged).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('settings.updated', expect.anything());
  });

  it('sidechat 分支允许保存（与桌面 IPC 同策）', async () => {
    const { rpc, saveProposal } = makeRpc({ session: meta({ sidechat: true }) });
    const res = await call(rpc, params());
    expect(res.ok).toBe(true);
    expect(saveProposal).toHaveBeenCalledTimes(1);
  });

  it('已归档会话仍拒绝保存', async () => {
    const { rpc, saveProposal } = makeRpc({ session: meta({ archived: true }) });
    const res = await call(rpc, params());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('message-not-found');
    expect(saveProposal).not.toHaveBeenCalled();
  });

  it('赛马角色会话（raceId）只读：结构化拒绝且不调用保存服务', async () => {
    const { rpc, saveProposal } = makeRpc({ session: meta({ raceId: 'race-1' }) });
    const res = await call(rpc, params());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('invalid-request');
    expect(res.error).toContain('read-only');
    expect(saveProposal).not.toHaveBeenCalled();
  });

  it('未完成 / 结果为错误 / 下标越界 / 非提案消息 一律拒绝', async () => {
    {
      const { rpc } = makeRpc({ messages: [toolMessage({ status: 'in_progress' })] });
      const res = await call(rpc, params());
      expect(res.ok ? 'ok' : res.code).toBe('not-completed');
    }
    {
      const { rpc } = makeRpc({ messages: [toolMessage({ content: { text: 'Error: tool failed', skillProposals: undefined } })] });
      const res = await call(rpc, params());
      expect(res.ok ? 'ok' : res.code).toBe('error-result');
    }
    {
      const { rpc } = makeRpc();
      const res = await call(rpc, params({ index: 3 }));
      expect(res.ok ? 'ok' : res.code).toBe('index-out-of-range');
    }
    {
      const { rpc } = makeRpc({ messages: [toolMessage({ toolKind: 'edit' })] });
      const res = await call(rpc, params());
      expect(res.ok ? 'ok' : res.code).toBe('not-proposal');
    }
    {
      const { rpc } = makeRpc({ messages: [] });
      const res = await call(rpc, params());
      expect(res.ok ? 'ok' : res.code).toBe('message-not-found');
    }
    {
      const { rpc } = makeRpc();
      const res = await call(rpc, params({ index: -1 }));
      expect(res.ok ? 'ok' : res.code).toBe('invalid-request');
    }
  });

  it('部分成功只广播、但结果如实带回逐目标明细（不把 partial 当成功）', async () => {
    const { rpc, onSettingsChanged } = makeRpc({
      save: async () => ({
        ok: false,
        code: 'projection-partial',
        error: 'partial',
        targets: [
          { target: 'claude', status: 'projected' },
          { target: 'codex', status: 'conflict', path: '/x/SKILL.md' },
        ],
      }),
    });
    const res = await call(rpc, params({ targets: ['claude', 'codex'] }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('projection-partial');
    expect(res.targets?.map((t) => t.status)).toEqual(['projected', 'conflict']);
    expect(onSettingsChanged).toHaveBeenCalledTimes(1);
  });

  it('全部 target 失败（projection-conflict）仍然广播：settings 已登记新技能', async () => {
    const { rpc, onSettingsChanged } = makeRpc({
      save: async () => ({
        ok: false,
        code: 'projection-conflict',
        error: 'conflict',
        targets: [{ target: 'claude', status: 'conflict', path: '/x/SKILL.md' }],
      }),
    });
    const res = await call(rpc, params());
    expect(res.ok).toBe(false);
    expect(onSettingsChanged).toHaveBeenCalledTimes(1);
  });
});

describe('skill.proposalStatus — 只读状态查询', () => {
  it('成功：回读权威提案并按 indexes 批量查询；cwd/engine/extraRoots 与保存同源', async () => {
    const { rpc, proposalStatusBatch } = makeRpc();
    const res = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [0] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[0]).toMatchObject({ index: 0, state: 'ready' });
    expect(proposalStatusBatch).toHaveBeenCalledTimes(1);
    const input = proposalStatusBatch.mock.calls[0]![0] as unknown as Array<{
      sessionId: string;
      messageId: string;
      index: number;
      cwd?: string;
      engine?: string;
      extraRoots?: string[];
      proposal: { name: string; skillMd: string };
    }>;
    expect(input).toHaveLength(1);
    expect(input[0]).toMatchObject({
      sessionId: 's-1',
      messageId: 'msg-1',
      index: 0,
      cwd: '/tmp/project',
      engine: 'claude',
      extraRoots: [],
    });
    expect(input[0]!.proposal.name).toBe('review-loop');
    expect(input[0]!.proposal.skillMd).toBe(proposalMd);
  });

  it('expectedHash 透传；非法值按缺失处理', async () => {
    const { rpc, saveProposal } = makeRpc();
    const hash = 'b'.repeat(64);
    await call(rpc, params({ expectedHash: hash }));
    expect((saveProposal.mock.calls[0]![0] as { expectedHash?: string }).expectedHash).toBe(hash);

    saveProposal.mockClear();
    await call(rpc, params({ expectedHash: 'not-a-hash' }));
    expect((saveProposal.mock.calls[0]![0] as { expectedHash?: string }).expectedHash).toBeUndefined();
  });

  it('race lane 只读：状态查询结构化拒绝，不调用 service', async () => {
    const { rpc, proposalStatusBatch } = makeRpc({ session: meta({ raceId: 'race-1' }) });
    const res = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [0] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('invalid-request');
    expect(proposalStatusBatch).not.toHaveBeenCalled();
  });

  it('archived 会话按不存在处理（与保存同口径）', async () => {
    const { rpc, proposalStatusBatch } = makeRpc({ session: meta({ archived: true }) });
    const res = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [0] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('message-not-found');
    expect(proposalStatusBatch).not.toHaveBeenCalled();
  });

  it('未完成消息返回逐条 unsupported，而不是顶层失败', async () => {
    const { rpc, proposalStatusBatch } = makeRpc({ messages: [toolMessage({ status: 'in_progress' })] });
    const res = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [0] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[0]).toMatchObject({ state: 'unsupported', reason: 'not-completed' });
    expect(proposalStatusBatch).not.toHaveBeenCalled();
  });

  it('skillManager 关闭：逐条 unsupported manager-off', async () => {
    const { rpc, proposalStatusBatch } = makeRpc({ settings: { skillManager: false } });
    const res = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [0] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[0]).toMatchObject({ state: 'unsupported', reason: 'manager-off' });
    expect(proposalStatusBatch).not.toHaveBeenCalled();
  });

  it('indexes 越界 → index-out-of-range；缺省 = 全部', async () => {
    const { rpc, proposalStatusBatch } = makeRpc();
    const bad = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1', indexes: [3] });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('index-out-of-range');

    proposalStatusBatch.mockClear();
    const all = await callStatus(rpc, { sessionId: 's-1', messageId: 'msg-1' });
    expect(all.ok).toBe(true);
    expect(proposalStatusBatch).toHaveBeenCalledTimes(1);
  });
});
