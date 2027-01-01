/**
 * registerIpc × 应用服务层运行时契约（桌面 IPC 半边）。
 *
 * 结构契约（AST）只能证明「委托调用存在」；这里真跑一次注册与目标 handler，
 * 钉住三件行为事实：
 *   ① settingsSet 必须**返回** service 的 next，并把 (next, before) 交给广播；
 *   ② sessionSetArchived 必须**返回** service.archive 的结果（只调不 return 会红）；
 *   ③ sessionDelete 必须返回 service.delete 的 Promise：service 未结算前 handler
 *      不得提前 resolve，且 opts.worktreeForce 原样透传。
 *
 * 只执行三个目标 handler；registerIpc 其余初始化（窗口/监视器/升级队列）全部
 * mock 成 no-op —— 本测试不承担 IPC 全量注册的集成职责。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  factory: vi.fn(),
}));

vi.mock('electron', () => {
  class BrowserWindowMock {
    static getAllWindows(): unknown[] {
      return [];
    }
    static fromWebContents(): undefined {
      return undefined;
    }
    webContents = { send: vi.fn(), once: vi.fn(), isLoading: () => false };
    isDestroyed(): boolean {
      return false;
    }
  }
  return {
    app: {
      getName: () => 'CyberSlots',
      getVersion: () => '0.1.0',
      getPath: () => 'C:/tmp/cyberslots-test',
      on: vi.fn(),
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: BrowserWindowMock,
    dialog: {},
    ipcMain: {
      handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => captured.handlers.set(channel, fn),
      on: vi.fn(),
    },
    nativeImage: { createFromPath: () => ({}) },
    shell: { openPath: async () => '' },
    powerMonitor: { on: vi.fn(), off: vi.fn() },
    safeStorage: { isEncryptionAvailable: () => false },
    desktopCapturer: { getSources: async () => [] },
    screen: { getPrimaryDisplay: () => ({}) },
  };
});
vi.mock('./log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => 'C:/tmp/cyberslots-test/logs',
  writeRendererLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: () => 0,
}));
vi.mock('./webbrowser/externalCapture', () => ({ registerExternalCaptureIpc: vi.fn() }));
vi.mock('./fs/fileWatcher', () => ({ initFileWatcher: vi.fn(), setWatchedFiles: vi.fn(), clearWatcher: vi.fn() }));
vi.mock('./notify/NotificationCenter', () => ({
  notificationCenter: () => ({
    markReadForRequest: vi.fn(),
    markReadForSession: vi.fn(),
    markReadForKind: vi.fn(),
  }),
}));
vi.mock('./engine/engineCliUpdate', () => ({
  computeAllEngineCliPlans: vi.fn(async () => []),
  cancelEngineCliUpdate: vi.fn(),
  engineCliUpdateQueued: vi.fn(() => []),
  engineCliUpdateQueuedRollingBack: vi.fn(() => []),
  engineCliUpdateRollingBack: vi.fn(() => []),
  engineCliUpdateRunning: vi.fn(() => false),
  flushQueuedEngineCliUpdate: vi.fn(async () => undefined),
  runEngineCliRollback: vi.fn(async () => ({ ok: false })),
  runEngineCliUpdate: vi.fn(async () => ({ ok: false })),
  setEngineCliUpdateOutcomeListener: vi.fn(),
  setEngineCliUpdateProgressListener: vi.fn(),
}));
vi.mock('./composition/application', () => ({ createApplicationServices: captured.factory }));

import { IPC } from '@shared/ipc';
import type { AppSettings } from '@shared/types';
import type { SettingsStore } from './config/settings';
import type { ApplicationServices } from './composition/application';
import type { RaceManager } from './race/RaceManager';
import { registerIpc } from './ipc';

function stubApplication(overrides: Partial<ApplicationServices> = {}): ApplicationServices {
  return {
    settings: { update: vi.fn() },
    sessionLifecycle: { archive: vi.fn(), delete: vi.fn() },
    sessionDispatch: { prompt: vi.fn(), steer: vi.fn(), cancelSteer: vi.fn(), cancel: vi.fn(), cancelSubagents: vi.fn(), cancelAutoRetry: vi.fn(), setGoal: vi.fn(), controlGoal: vi.fn(), forkSession: vi.fn(), forkToEngine: vi.fn(), markRead: vi.fn(), answerPermission: vi.fn(), outboxSnapshot: vi.fn(), outboxReplaceAll: vi.fn(), outboxEnqueue: vi.fn(), outboxRemove: vi.fn(), outboxMove: vi.fn(), outboxSteer: vi.fn(), outboxCancelSteer: vi.fn() },
    skillProposal: { save: vi.fn(), status: vi.fn() },
    worktree: { inspect: vi.fn(), deletePrecheck: vi.fn(), currentBranch: vi.fn(), precheck: vi.fn(), mergeApply: vi.fn(), mergeAbort: vi.fn(), mergeFinalize: vi.fn(), mergeDispatch: vi.fn(), pendingSummary: vi.fn(), quickCommit: vi.fn(), migrate: vi.fn(), manageList: vi.fn(), manageRemoveCheckout: vi.fn(), manageDeleteBranch: vi.fn() },
    workspaceCatalog: { projectList: vi.fn(), workspaceCreate: vi.fn(), workspaceRename: vi.fn(), workspaceRemove: vi.fn(), sessionWorkspaceUpdate: vi.fn(), browseRoots: vi.fn(), browseStart: vi.fn(), browseDirs: vi.fn(), browse: vi.fn() },
    cron: { list: vi.fn(), save: vi.fn(), remove: vi.fn(), toggle: vi.fn(), runNow: vi.fn(), runsList: vi.fn(), cancelRun: vi.fn(), railAct: vi.fn() },
    subagentRole: { applyStatusSnapshot: vi.fn(), setSessionModel: vi.fn(), refreshRoles: vi.fn(), refreshBuiltinOverrides: vi.fn(), requestApply: vi.fn() },
    raceControl: { list: vi.fn(), get: vi.fn(), create: vi.fn(), adopt: vi.fn(), revise: vi.fn(), finalize: vi.fn(), resume: vi.fn(), overrideAudit: vi.fn(), updateRole: vi.fn(), retryRacer: vi.fn(), stopRole: vi.fn(), eliminateRacer: vi.fn(), restartPlanning: vi.fn(), cancel: vi.fn(), acceptPreJudge: vi.fn(), dismissPreJudge: vi.fn(), sendSteering: vi.fn() },
    ...overrides,
  } as unknown as ApplicationServices;
}

function register(opts: {
  application?: ApplicationServices;
  settings?: SettingsStore;
  race?: RaceManager;
} = {}): void {
  captured.handlers.clear();
  const settings = opts.settings ?? ({ get: () => ({ userPricing: [], pricingExcluded: [] }) } as unknown as SettingsStore);
  registerIpc(
    {} as never, // sessions
    {} as never, // directUsage
    settings,
    {} as never, // cron
    {} as never, // opencodeHost
    {} as never, // dshCatalog
    {} as never, // terminal
    (opts.race ?? {}) as never, // race
    {} as never, // browser
    {} as never, // computer
    {} as never, // skillService
    undefined, // pet
    undefined, // webBrowser
    undefined, // onEngineCliUpdateOutcome
    undefined, // onEngineCliUpdateProgress
    opts.application,
  );
}

function invoke(channel: string, ...args: unknown[]): unknown {
  const fn = captured.handlers.get(channel);
  if (!fn) throw new Error(`handler not registered: ${channel}`);
  return fn({}, ...args);
}

beforeEach(() => {
  captured.factory.mockReset();
});

describe('registerIpc × 应用服务运行时委托', () => {
  it('settingsSet 返回 service.next（并由 domainBus / SettingsStore 承担广播）', async () => {
    const before = { language: 'zh' } as unknown as AppSettings;
    const next = { language: 'en' } as unknown as AppSettings;
    const update = vi.fn(() => ({ before, patch: { language: 'en' }, next }));
    const application = stubApplication({ settings: { update } as unknown as ApplicationServices['settings'] });
    register({ application });

    const result = await invoke(IPC.settingsSet, { language: 'en' });

    // 返回 next 本身（只调用不 return 的实现会得到 undefined）。
    expect(result).toBe(next);
    expect(update).toHaveBeenCalledWith({ language: 'en' });
  });

  it('sessionSetArchived 返回 service.archive 的结果', async () => {
    const archive = vi.fn(() => 'archived-sentinel');
    const application = stubApplication({
      sessionLifecycle: { archive, delete: vi.fn() } as unknown as ApplicationServices['sessionLifecycle'],
    });
    register({ application });

    await expect(invoke(IPC.sessionSetArchived, 's1', true)).resolves.toBe('archived-sentinel');
    expect(archive).toHaveBeenCalledWith('s1', true);
  });

  it('sessionDelete 等 service Promise 结算后才 resolve，并透传 worktreeForce', async () => {
    let releaseDelete: () => void = () => undefined;
    const deletion = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const remove = vi.fn(() => deletion);
    const application = stubApplication({
      sessionLifecycle: { archive: vi.fn(), delete: remove } as unknown as ApplicationServices['sessionLifecycle'],
    });
    register({ application });

    let settled = false;
    const call = Promise.resolve(invoke(IPC.sessionDelete, 's1', { worktreeForce: true })).then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(remove).toHaveBeenCalledWith('s1', { worktreeForce: true });
    expect(settled, 'service 未结算前 handler 不得提前 resolve').toBe(false);

    releaseDelete();
    await expect(call).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it('未注入 application 时工厂懒建：注册期不调用，首次读取服务才调用且只一次', async () => {
    const next = { language: 'en' } as unknown as AppSettings;
    const update = vi.fn(() => ({ before: {} as AppSettings, patch: {}, next }));
    captured.factory.mockReturnValue(stubApplication({ settings: { update } as unknown as ApplicationServices['settings'] }));
    register();

    expect(captured.factory, '注册期不得提前求值').not.toHaveBeenCalled();
    await invoke(IPC.settingsSet, { language: 'en' });
    expect(captured.factory).toHaveBeenCalledTimes(1);
    await invoke(IPC.sessionSetArchived, 's1', false);
    expect(captured.factory, '懒建实例应复用').toHaveBeenCalledTimes(1);
  });

  it('Commit 2.1 七个应用服务 IPC 入口全部委托到对应 apps.* 并透传参数与返回值', async () => {
    const application = stubApplication();
    vi.mocked(application.sessionDispatch.prompt).mockResolvedValue({ delivered: true, messageId: 'm1' } as never);
    vi.mocked(application.skillProposal.save).mockResolvedValue({ ok: false, code: 'manager-off', error: 'off' } as never);
    vi.mocked(application.worktree.mergeDispatch).mockResolvedValue({ accepted: true, messageId: 'm2' });
    vi.mocked(application.workspaceCatalog.workspaceCreate).mockResolvedValue({ workspace: { id: 'w1', name: 'W', folders: ['/a', '/b'] } as never, reused: false, settings: {} as never });
    vi.mocked(application.cron.save).mockReturnValue([{ id: 'c1' }] as never);
    vi.mocked(application.subagentRole.setSessionModel).mockResolvedValue({ sessionPending: true });
    // apps.raceControl.create 的契约是直接返回 RaceGroup（非 { group } 包装）。
    vi.mocked(application.raceControl.create).mockResolvedValue({ id: 'r1' } as never);
    // raceCreate 只回渲染层的视图模型：绝不兜底返回含主进程私有字段的裸 RaceGroup，
    // 查不到 viewModel 时必须 fail-closed 抛 race_view_model_unavailable。
    const raceView = { id: 'r1', status: 'planning' } as never;
    const race = {
      viewModel: vi.fn((id: string) => (id === 'r1' ? raceView : null)),
      viewModels: vi.fn(() => [raceView]),
    } as unknown as RaceManager;
    register({ application, race });

    await expect(invoke(IPC.sessionPrompt, { sessionId: 's1', text: 'hi' })).resolves.toMatchObject({ delivered: true, messageId: 'm1' });
    await expect(invoke(IPC.skillProposalSave, { sessionId: 's1', messageId: 'm1', index: 0, targets: [] })).resolves.toMatchObject({ ok: false, code: 'manager-off' });
    await expect(invoke(IPC.worktreeMergeDispatch, { sessionId: 's1', kind: 'commit', title: 't' })).resolves.toEqual({ accepted: true, messageId: 'm2' });
    await expect(invoke(IPC.workspaceCreate, { folders: ['/a', '/b'] })).resolves.toMatchObject({ reused: false });
    await expect(invoke(IPC.cronSave, { id: 'c1' })).resolves.toEqual([{ id: 'c1' }]);
    await expect(invoke(IPC.sessionSetSubagentModel, 's1', 'codex', 'explorer', 'gpt-5')).resolves.toEqual({ sessionPending: true });
    expect(application.subagentRole.setSessionModel).toHaveBeenCalledWith({ sessionId: 's1', engine: 'codex', slug: 'explorer', model: 'gpt-5' });
    // 返回的是视图模型（不是裸 RaceGroup），且 create 收到原始入参。
    await expect(invoke(IPC.raceCreate, { parentSessionId: 's1', prompt: 'go' })).resolves.toBe(raceView);
    expect(application.raceControl.create).toHaveBeenCalledWith({ parentSessionId: 's1', prompt: 'go' });
    await invoke(IPC.sessionAnswerPermission, { sessionId: 's1', requestId: 'req-1', optionId: 'allow', note: 'ok' });
    expect(application.sessionDispatch.answerPermission).toHaveBeenCalledWith({
      sessionId: 's1',
      requestId: 'req-1',
      optionId: 'allow',
      note: 'ok',
    });
  });

  it('raceCreate 查不到视图模型时 fail-closed，绝不兜底返回裸 RaceGroup', async () => {
    const application = stubApplication();
    vi.mocked(application.raceControl.create).mockResolvedValue({ id: 'r1' } as never);
    const race = {
      viewModel: vi.fn(() => null),
      viewModels: vi.fn(() => []),
    } as unknown as RaceManager;
    register({ application, race });

    await expect(invoke(IPC.raceCreate, { parentSessionId: 's1', prompt: 'go' })).rejects.toThrow('race_view_model_unavailable');
  });

  it('appInfoGet 返回主进程版本与运行时环境信息', async () => {
    register();
    await expect(invoke(IPC.appInfoGet)).resolves.toEqual({
      version: '0.1.0',
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      platform: process.platform,
      arch: process.arch,
    });
  });
});
