/**
 * worktree 合流 RPC（手机端合流面板数据源）handler 级测试：
 * 1. 可见性守卫：未知/归档会话 4004，非 worktree 会话 precheck 回 null、apply 报错；
 * 2. 忙闸：running/starting/dispatching → 4009（手机端据 code 置灰）；
 * 3. precheck 复合包：lastRef 按 sharesWorktree 扫全部会话算出；
 * 4. mergeDispatch：主进程按 settings.worktreePrompts 模板 + 语言构建 prompt，
 *    经 sessionSend 同链投递（`sessions.prompt` 的正文参数即派发提示词）；title 仅单脏仓注入；
 * 5. finalize 成功显式补推 session.updated（冷会话无引擎事件兜底）。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => true },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { WorktreeMergeFinalizeResult, WorktreeMergePrecheck } from '@shared/ipc';
import type { SessionMeta, SessionWorktree } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

const WT: SessionWorktree = {
  branch: 'cs/task-1',
  entries: [
    {
      sourceRepo: 'C:\\proj',
      repoRoot: 'C:\\proj',
      branch: 'cs/task-1',
      path: 'C:\\wt\\task-1',
      managed: true,
      baseCommit: 'abc',
      baseBranch: 'main',
    },
  ],
};

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: 'C:\\wt\\task-1',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

const entry = (over: Record<string, unknown> = {}): WorktreeMergePrecheck['entries'][number] => ({
  sourceRepo: 'C:\\proj',
  branch: 'cs/task-1',
  path: 'C:\\wt\\task-1',
  baseBranch: 'main',
  baseBranchFallback: false,
  baseMissing: false,
  branchSwitched: false,
  checkoutMissing: false,
  mergeInProgress: false,
  unresolvedFiles: [],
  dirtyFiles: [],
  commitsAhead: 2,
  baseMoved: false,
  behind: 0,
  conflictFiles: [],
  baseCheckedOutAt: 'C:\\proj',
  ...over,
});

const precheckOf = (entries: WorktreeMergePrecheck['entries']): WorktreeMergePrecheck => ({
  entries,
  dirty: entries.some((e) => e.dirtyFiles.length > 0),
  mergeable: entries.some((e) => e.commitsAhead > 0),
  nothingToMerge: entries.every((e) => e.commitsAhead === 0),
});

interface SessionsMock {
  // 保留位：派发链自 2026-11 起走 `prompt`（用户消息唯一落库点），announceUser 只服务
  // goal 类消息。这里仍如实挂上，方便用例断言「没有走另一条路」。
  announceUser: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  notifyMetasChanged: ReturnType<typeof vi.fn>;
  worktreeMergePrecheck: ReturnType<typeof vi.fn>;
  worktreeMergeApply: ReturnType<typeof vi.fn>;
  worktreeMergeAbort: ReturnType<typeof vi.fn>;
  worktreeMergeFinalize: ReturnType<typeof vi.fn>;
  worktreeQuickCommit: ReturnType<typeof vi.fn>;
}

function makeService(
  metas: SessionMeta[],
  opts: { settingsExtra?: Record<string, unknown>; sessionsExtra?: Record<string, unknown> } = {},
): { svc: RemoteService; sessions: SessionsMock; pushes: { method: string; params: unknown }[] } {
  const sessions: SessionsMock = {
    announceUser: vi.fn(),
    prompt: vi.fn(() => Promise.resolve()),
    notifyMetasChanged: vi.fn(),
    worktreeMergePrecheck: vi.fn(async () => precheckOf([entry()])),
    worktreeMergeApply: vi.fn(async () => ({ entries: [], conflicted: false, readyToFinalize: true })),
    worktreeMergeAbort: vi.fn(async () => undefined),
    worktreeMergeFinalize: vi.fn(
      async (): Promise<WorktreeMergeFinalizeResult> => ({
        entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'done', baseTip: 'deadbeefcafe' }],
        ok: true,
        returned: true,
      }),
    ),
    worktreeQuickCommit: vi.fn(async () => ({ entries: [], ok: true })),
  };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
        language: 'zh',
        ...opts.settingsExtra,
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
      isDispatching: () => false,
      isUndoing: () => false,
      ...sessions,
      ...opts.sessionsExtra,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    // e1a1124 起 RemoteService 构造即接 cron.onChanged（全端实时对账）——空对象
    // 会炸构造；给最小 stub（其余 cron 能力本文件用不到）。
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  const pushes: { method: string; params: unknown }[] = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushes.push({ method, params });
  };
  return { svc, sessions, pushes };
}

async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: number }).code;
  }
}

/**
 * mergeDispatch 的投递口径：走 `sessionSend`（= `sessions.prompt`，用户消息唯一落库点），
 * **不再**是 `announceUser`。第 0 参 sessionId，第 1 参是投给引擎的正文 —— 模板拼装结果就看它。
 */
function dispatchedText(sessions: SessionsMock, index = 0): string {
  const call = sessions.prompt.mock.calls[index] as unknown[] | undefined;
  expect(call, `第 ${index + 1} 次 prompt 未发生（派发链断了）`).toBeTruthy();
  return String(call![1]);
}

describe('worktree 合流 RPC', () => {
  it('未知/不可见会话：4004', async () => {
    const { svc } = makeService([meta({ worktree: WT })]);
    expect(await codeOf(svc.rpc.handle('worktree.mergePrecheck', { sessionId: 'ghost' }, ctx))).toBe(4004);
    expect(await codeOf(svc.rpc.handle('worktree.mergeApply', { sessionId: 'ghost' }, ctx))).toBe(4004);
    // 归档会话按不存在处理（远程可见性白名单）
    const archived = makeService([meta({ worktree: WT, archived: true })]);
    expect(await codeOf(archived.svc.rpc.handle('worktree.mergePrecheck', { sessionId: 's1' }, ctx))).toBe(4004);
  });

  it('非 worktree 会话：precheck 回 { precheck: null }，apply 报 -32602', async () => {
    const { svc } = makeService([meta({})]);
    const r = (await svc.rpc.handle('worktree.mergePrecheck', { sessionId: 's1' }, ctx)) as { precheck: unknown; lastRef: boolean };
    expect(r).toEqual({ precheck: null, lastRef: false });
    expect(await codeOf(svc.rpc.handle('worktree.mergeApply', { sessionId: 's1' }, ctx))).toBe(-32602);
    expect(await codeOf(svc.rpc.handle('worktree.mergeFinalize', { sessionId: 's1', cleanup: true }, ctx))).toBe(-32602);
    // abort 镜像桌面：非 worktree 静默成功
    expect(await svc.rpc.handle('worktree.mergeAbort', { sessionId: 's1' }, ctx)).toEqual({});
  });

  it('忙闸：running / starting / dispatching → 4009', async () => {
    const running = makeService([meta({ worktree: WT, status: 'running' })]);
    expect(await codeOf(running.svc.rpc.handle('worktree.mergeApply', { sessionId: 's1' }, ctx))).toBe(4009);
    expect(await codeOf(running.svc.rpc.handle('worktree.mergeFinalize', { sessionId: 's1', cleanup: true }, ctx))).toBe(4009);
    const starting = makeService([meta({ worktree: WT, status: 'starting' })]);
    expect(await codeOf(starting.svc.rpc.handle('worktree.mergeAbort', { sessionId: 's1' }, ctx))).toBe(4009);
    const dispatching = makeService([meta({ worktree: WT })], { sessionsExtra: { isDispatching: () => true } });
    expect(await codeOf(dispatching.svc.rpc.handle('worktree.mergeApply', { sessionId: 's1' }, ctx))).toBe(4009);
  });

  it('precheck 复合包：无共享 → lastRef=true；有共享会话 → lastRef=false', async () => {
    const solo = makeService([meta({ worktree: WT })]);
    const r1 = (await solo.svc.rpc.handle('worktree.mergePrecheck', { sessionId: 's1' }, ctx)) as { precheck: WorktreeMergePrecheck; lastRef: boolean };
    expect(r1.lastRef).toBe(true);
    expect(r1.precheck.entries).toHaveLength(1);

    // 旧版 fork/换引擎分支共享同一检出（同 path 条目）→ 非末引用
    const shared = makeService([meta({ worktree: WT }), meta({ id: 's2', worktree: WT })]);
    const r2 = (await shared.svc.rpc.handle('worktree.mergePrecheck', { sessionId: 's1' }, ctx)) as { lastRef: boolean };
    expect(r2.lastRef).toBe(false);
  });

  it('dispatch commit：按模板构建并投递；title 仅单脏仓注入', async () => {
    const { svc, sessions } = makeService([meta({ worktree: WT })], {
      settingsExtra: { worktreePrompts: { commit: 'TPL 提交 {path}' } },
    });
    sessions.worktreeMergePrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'] })]));
    const r = (await svc.rpc.handle(
      'worktree.mergeDispatch',
      { sessionId: 's1', kind: 'commit', title: 'feat: 我的标题' },
      ctx,
    )) as { accepted: true; messageId: string };
    expect(r.accepted).toBe(true);
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
    const text = dispatchedText(sessions);
    expect(text).toContain('TPL 提交 C:\\wt\\task-1');
    // 模板与 title 可叠加（模板定流程、标题定提交名，同桌面面板口径）
    expect(text).toContain('feat: 我的标题');
    // 气泡原文与引擎正文双轨：displayText 与投给引擎的正文同源（本路径无 sidechat 前缀）
    const opts = (sessions.prompt.mock.calls[0] as unknown[])[6] as { displayText?: string } | undefined;
    expect(opts?.displayText).toBe(text);

    // 内置模板 + title：注入「就用」行
    sessions.prompt.mockClear();
    const solo = makeService([meta({ worktree: WT })]);
    solo.sessions.worktreeMergePrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'] })]));
    await solo.svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'commit', title: 'fix: 单仓标题' }, ctx);
    const soloText = dispatchedText(solo.sessions);
    expect(soloText).toContain('fix: 单仓标题');

    // 双脏仓：title 不注入，两仓 prompt 以 \n\n 拼接
    const multi = makeService([meta({ worktree: WT })]);
    multi.sessions.worktreeMergePrecheck.mockResolvedValue(
      precheckOf([entry({ dirtyFiles: ['a.ts'] }), entry({ path: 'C:\\wt\\task-2', dirtyFiles: ['b.ts'] })]),
    );
    await multi.svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'commit', title: 'x' }, ctx);
    const multiText = dispatchedText(multi.sessions);
    expect(multiText).not.toContain('“x”');
    expect(multiText.split('\n\n')).toHaveLength(2);
  });

  it('dispatch conflict：冲突仓 prompt 携带 unresolvedFiles 清单', async () => {
    const { svc, sessions } = makeService([meta({ worktree: WT })]);
    sessions.worktreeMergePrecheck.mockResolvedValue(
      precheckOf([entry({ mergeInProgress: true, unresolvedFiles: ['src/a.ts', 'src/b.ts'] })]),
    );
    await svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'conflict' }, ctx);
    const text = dispatchedText(sessions);
    expect(text).toContain('src/a.ts');
    expect(text).toContain('src/b.ts');
    expect(text).toContain('cs/task-1');
    expect(text).toContain('main');
  });

  it('dispatch：无目标仓 → -32602；kind 非法 → -32602', async () => {
    const { svc, sessions } = makeService([meta({ worktree: WT })]);
    sessions.worktreeMergePrecheck.mockResolvedValue(precheckOf([entry()])); // 无脏无冲突
    expect(await codeOf(svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'commit' }, ctx))).toBe(-32602);
    expect(await codeOf(svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'conflict' }, ctx))).toBe(-32602);
    expect(await codeOf(svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'bogus' }, ctx))).toBe(-32602);
    expect(sessions.prompt).not.toHaveBeenCalled();
  });

  it('dispatch：会话 busy 由 sessionSend 兜底 4009', async () => {
    const { svc, sessions } = makeService([meta({ worktree: WT, status: 'running' })]);
    sessions.worktreeMergePrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'] })]));
    expect(await codeOf(svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's1', kind: 'commit' }, ctx))).toBe(4009);
    expect(sessions.prompt).not.toHaveBeenCalled();
  });

  it('finalize：cleanup 透传为 cleanup+returnToSource 同真；成功补推 session.updated', async () => {
    const { svc, sessions, pushes } = makeService([meta({ worktree: WT })]);
    const r = (await svc.rpc.handle('worktree.mergeFinalize', { sessionId: 's1', cleanup: true }, ctx)) as WorktreeMergeFinalizeResult;
    expect(r.ok).toBe(true);
    expect(sessions.worktreeMergeFinalize).toHaveBeenCalledWith({ sessionId: 's1', cleanup: true, returnToSource: true });
    expect(sessions.notifyMetasChanged).toHaveBeenCalled();
    const upd = pushes.find((p) => p.method === 'session.updated');
    expect(upd).toBeTruthy();
    expect((upd!.params as { id: string }).id).toBe('s1');
  });

  it('finalize：失败结果不补推', async () => {
    const { svc, sessions, pushes } = makeService([meta({ worktree: WT })]);
    sessions.worktreeMergeFinalize.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'error', error: 'ff refused' }],
      ok: false,
      returned: false,
    } satisfies WorktreeMergeFinalizeResult);
    const r = (await svc.rpc.handle('worktree.mergeFinalize', { sessionId: 's1', cleanup: false }, ctx)) as WorktreeMergeFinalizeResult;
    expect(r.ok).toBe(false);
    expect(sessions.worktreeMergeFinalize).toHaveBeenCalledWith({ sessionId: 's1', cleanup: false, returnToSource: false });
    expect(pushes.find((p) => p.method === 'session.updated')).toBeUndefined();
  });

  it('pendingSummary：按远程可见性过滤（归档/赛马/分支会话不进表）', async () => {
    const metas = [
      meta({ worktree: WT }),
      meta({ id: 's-archived', worktree: WT, archived: true }),
      meta({ id: 's-race', worktree: WT, raceId: 'r1' }),
      meta({ id: 's-side', worktree: WT, sidechat: true }),
    ];
    const { svc } = makeService(metas, {
      sessionsExtra: {
        worktreePendingSummary: vi.fn(async () => ({
          s1: { ahead: 2, merging: false, dirty: true },
          's-archived': { ahead: 1, merging: false, dirty: false },
          's-race': { ahead: 1, merging: true, dirty: false },
          's-side': { ahead: 3, merging: false, dirty: false },
        })),
      },
    });
    const r = (await svc.rpc.handle('worktree.pendingSummary', {}, ctx)) as Record<string, { ahead: number; merging: boolean; dirty: boolean }>;
    expect(r).toEqual({ s1: { ahead: 2, merging: false, dirty: true } });
  });

  it('quickCommit：title 透传 + 空标题/非法标题 -32602 + 忙闸 4009', async () => {
    const { svc, sessions } = makeService([meta({ worktree: WT })]);
    const r = (await svc.rpc.handle('worktree.quickCommit', { sessionId: 's1', title: 'feat: x' }, ctx)) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(sessions.worktreeQuickCommit).toHaveBeenCalledWith({ sessionId: 's1', title: 'feat: x' });

    expect(await codeOf(svc.rpc.handle('worktree.quickCommit', { sessionId: 's1', title: '  ' }, ctx))).toBe(-32602);
    expect(await codeOf(svc.rpc.handle('worktree.quickCommit', { sessionId: 's1' }, ctx))).toBe(-32602);

    const busy = makeService([meta({ worktree: WT, status: 'awaiting' })]);
    expect(await codeOf(busy.svc.rpc.handle('worktree.quickCommit', { sessionId: 's1', title: 'x' }, ctx))).toBe(4009);
  });
});
