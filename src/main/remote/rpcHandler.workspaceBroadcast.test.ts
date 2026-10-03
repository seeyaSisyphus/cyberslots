/**
 * 手机端建工作区的 settings 广播单测（真实事故回归）：
 * workspace.create / session.workspaceUpdate 只要新落了工作区实体（settings 引用
 * 变化），就必须把新快照推给桌面渲染层（onSettingsChanged）与在线手机端
 * （settings.updated 推送）。此前只落库不广播，桌面渲染层拿着旧快照，侧栏
 * groupSessions 的 wsIds 匹配不上新 workspaceId，会话被降级按 cwd 归进
 * 「Projects」分组、工作区自定义名字消失，必须重启桌面才恢复。
 */

import { describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AppSettings, SessionMeta, WorkspaceInfo } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { RpcHandler, type RpcCtx } from './rpcHandler';
import type { RemoteService } from './remoteService';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

/** 足以跑通 toPublicSettings 投影的最小设置集。 */
function baseSettings(workspaces: WorkspaceInfo[] = []): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex', 'kimi'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'input',
    dshEnabled: false,
    autoCompactRatio: 0,
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    displayCurrency: 'usd',
    cnyRate: 7,
    codeCollapseThreshold: 20,
    errorRetry: { enabled: false, maxAttempts: 3 },
    workspaceAutoTrust: false,
    terminalScrollback: true,
    contextFallbackRules: [],
    cronParallelConcurrency: 5,
    fullLoadRttMs: 200,
    workspaces,
    remote: { enabled: false },
  } as unknown as AppSettings;
}

function meta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: 'D:\\ai-agent\\kimi-code',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...partial,
  };
}

interface Harness {
  rpc: RpcHandler;
  push: ReturnType<typeof vi.fn>;
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>
  // （为支持 new 构造），不再能赋给 RpcHandler 依赖的 (settings) => void 形参。
  onSettingsChanged: Mock<(settings: AppSettings) => void>;
  current(): AppSettings;
}

/** 手写最小设置仓库：set() 与真实 SettingsStore 同契约——变更返回新对象，
 *  无变更（复用工作区实体）保持同一引用，供广播判据 r.settings !== before 使用。 */
function makeHarness(): Harness {
  let current = baseSettings();
  const store = {
    get: () => current,
    set: (patch: Partial<AppSettings>) => {
      current = { ...current, ...patch };
      return current;
    },
  };
  const push = vi.fn();
  const onSettingsChanged: Mock<(settings: AppSettings) => void> = vi.fn();
  const sessions = {
    list: () => [meta()],
    isUndoing: () => false,
    isDispatching: () => false,
    workspaceCreate: async ({ name, folders }: { name?: string; folders: string[] }) => {
      const existing = current.workspaces.find((w) => w.folders.join('|') === folders.join('|'));
      if (existing) return { workspace: existing, settings: current, reused: true };
      const workspace: WorkspaceInfo = {
        id: 'ws-new',
        name: name?.trim() || folders.map((f) => f.split(/[\\/]/).pop()).join(' + '),
        folders,
        createdAt: 1,
      };
      const next = store.set({ workspaces: [...current.workspaces, workspace] });
      return { workspace, settings: next, reused: false };
    },
    sessionWorkspaceUpdate: async () => {
      // 目录集合指纹未命中 → 真实实现会新建实体（settings 引用变化）。
      const workspace: WorkspaceInfo = { id: 'ws-new', name: 'agents', folders: ['D:\\a', 'D:\\b'], createdAt: 1 };
      const next = store.set({ workspaces: [...current.workspaces, workspace] });
      return { meta: { ...meta(), workspaceId: workspace.id, workspaceRoots: workspace.folders }, settings: next };
    },
    workspaceRename: async (id: string, name: string) => {
      const cur = current.workspaces.find((w) => w.id === id);
      if (!cur) throw new Error('Workspace not found');
      const workspace: WorkspaceInfo = { ...cur, name: name.trim() || cur.name };
      const next = store.set({ workspaces: current.workspaces.map((w) => (w.id === id ? workspace : w)) });
      return { workspace, settings: next, reused: false };
    },
  };
  const rpc = new RpcHandler({
    settings: store as unknown as SettingsStore,
    sessions: sessions as unknown as SessionManager,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push } as unknown as RemoteService,
    webPush: {} as never,
    onSettingsChanged,
  });
  return { rpc, push, onSettingsChanged, current: () => current };
}

describe('settings.update 的子代理生效接线', () => {
  it('kimi 统一子代理模型值真变 → requestSubagentApply("kimi")；同值不请求', async () => {
    const h = makeHarness();
    const requestSubagentApply = vi.fn();
    (h.rpc as unknown as { deps: { sessions: { requestSubagentApply?: unknown } } }).deps.sessions.requestSubagentApply = requestSubagentApply;
    await h.rpc.handle('settings.update', { kimiSubagentModel: { model: 'kimi-alias', force: true } }, ctx);
    expect(requestSubagentApply).toHaveBeenCalledTimes(1);
    expect(requestSubagentApply).toHaveBeenCalledWith('kimi');
    // 同值重放（含 force）：归一后 JSON 相同 → 不再触发换代请求。
    await h.rpc.handle('settings.update', { kimiSubagentModel: { model: 'kimi-alias', force: true } }, ctx);
    expect(requestSubagentApply).toHaveBeenCalledTimes(1);
  });
});

describe('远程建工作区的 settings 广播', () => {
  it('workspace.create 新建实体 → 桌面渲染层与手机端都收到新快照', async () => {
    const h = makeHarness();
    const res = (await h.rpc.handle('workspace.create', { name: 'agents', folders: ['D:\\a', 'D:\\b'] }, ctx)) as {
      workspace: { id: string; name: string };
      reused: boolean;
    };
    expect(res.reused).toBe(false);
    expect(res.workspace.name).toBe('agents');
    // 桌面渲染层：新 workspaceId 必须在场，侧栏才能归进 Workspaces 命名分组。
    expect(h.onSettingsChanged).toHaveBeenCalledTimes(1);
    const pushed = h.onSettingsChanged.mock.calls[0]![0] as AppSettings;
    expect(pushed.workspaces.map((w) => w.id)).toContain('ws-new');
    // 手机端：settings 投影推送（与 settings.update 同口径）。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0]![0]).toBe('settings.updated');
  });

  it('workspace.create 集合指纹复用已有实体 → 不产生冗余广播', async () => {
    const h = makeHarness();
    await h.rpc.handle('workspace.create', { name: 'agents', folders: ['D:\\a', 'D:\\b'] }, ctx);
    h.onSettingsChanged.mockClear();
    h.push.mockClear();
    const res = (await h.rpc.handle('workspace.create', { name: 'agents', folders: ['D:\\a', 'D:\\b'] }, ctx)) as { reused: boolean };
    expect(res.reused).toBe(true);
    expect(h.onSettingsChanged).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it('session.workspaceUpdate 新落实体 → 同样广播', async () => {
    const h = makeHarness();
    await h.rpc.handle('session.workspaceUpdate', { sessionId: 's1', members: ['D:\\a', 'D:\\b'] }, ctx);
    expect(h.onSettingsChanged).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0]![0]).toBe('settings.updated');
  });

  it('session.workspaceUpdate 无变化（settings 引用不变）→ 不广播', async () => {
    const h = makeHarness();
    const idle = {
      list: () => [meta()],
      isUndoing: () => false,
      isDispatching: () => false,
      sessionWorkspaceUpdate: async () => ({ meta: meta(), settings: h.current() }),
    };
    const rpc = new RpcHandler({
      settings: { get: () => h.current(), set: () => h.current() } as unknown as SettingsStore,
      sessions: idle as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: h.push } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: h.onSettingsChanged,
    });
    await rpc.handle('session.workspaceUpdate', { sessionId: 's1', activeCwd: 'D:\\a' }, ctx);
    expect(h.onSettingsChanged).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });
});

describe('手机端工作区重命名', () => {
  /** 建一个实体后返回 harness（rename 需要既有实体）。 */
  async function withWorkspace(): Promise<Harness> {
    const h = makeHarness();
    await h.rpc.handle('workspace.create', { name: 'agents', folders: ['D:\\a', 'D:\\b'] }, ctx);
    h.onSettingsChanged.mockClear();
    h.push.mockClear();
    return h;
  }

  it('workspace.rename 改名 → 回包新名与成员显示名并广播（桌面侧栏与其它手机端同步）', async () => {
    const h = await withWorkspace();
    const res = (await h.rpc.handle('workspace.rename', { id: 'ws-new', name: 'agents-2' }, ctx)) as {
      id: string;
      name: string;
      folderCount: number;
      folders?: string[];
    };
    expect(res).toEqual({ id: 'ws-new', name: 'agents-2', folderCount: 2, folders: ['a', 'b'] });
    expect(h.onSettingsChanged).toHaveBeenCalledTimes(1);
    expect(h.current().workspaces[0]!.name).toBe('agents-2');
    expect(h.push.mock.calls[0]![0]).toBe('settings.updated');
  });

  it('workspace.rename 空名 → -32602，且不改动实体', async () => {
    const h = await withWorkspace();
    await expect(h.rpc.handle('workspace.rename', { id: 'ws-new', name: '   ' }, ctx)).rejects.toMatchObject({ code: -32602 });
    expect(h.current().workspaces[0]!.name).toBe('agents');
    expect(h.onSettingsChanged).not.toHaveBeenCalled();
  });

  it('workspace.rename 实体不存在 → 4004（前端据此提示已被移除并刷新）', async () => {
    const h = await withWorkspace();
    await expect(h.rpc.handle('workspace.rename', { id: 'ws-gone', name: 'x' }, ctx)).rejects.toMatchObject({ code: 4004 });
    expect(h.onSettingsChanged).not.toHaveBeenCalled();
  });
});

