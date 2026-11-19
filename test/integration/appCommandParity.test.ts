/**
 * @vitest-environment jsdom
 *
 * Phase 0 · 双端命令与 UI 状态等价性接缝契约测试（appCommandParity）。
 *
 * 锁定跨端已坐实的分叉/缺陷（Phase 0 精准跑红，Phase 2 / 3 逐一转绿）：
 *  1) 项目目录推导：NewSessionView vs RPC `project.list` 对纯归档 `work` 会话的口径分叉，
 *     以及 `fs.browse` 排序/缺目录行为等价；
 *  2) SkillProposalCard：桌面端漏判 `'skill-manager-off'` 错误码（仅认 `'manager-off'`）；
 *  3) ChatView：仅匹配 `task.sessionId === sessionId`，漏判多会话 `task.sessionIds` 顶栏徽标；
 *  4) PlanDocPanel：切换 `sessionId/text` 时旧 `annotations` 在读取前覆写新 `cacheKey` 缓存；
 *  5) Sidechat `SIDECHAT_GUARD` 与 Worktree AI 派发提示词双端同源。
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => join(tmpdir(), 'cyberslots-parity-test') },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/renderer/src/log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { annotationCache } from '@shared/planAnnotation';
import { SIDECHAT_GUARD, sidechatNeedsGuard } from '@shared/sidechat';
import { buildCommitPrompt } from '@shared/worktreeMergePrompt';
import type { RemoteFsListing, RemoteProjectEntry } from '@shared/remote';
import type { AppSettings, CronTask, SessionMeta, SessionWorktree, UnifiedMessage, WorktreeMergePrecheck } from '@shared/types';
import { SettingsStore } from '../../src/main/config/settings';
import { createApplicationServices } from '../../src/main/composition/application';
import { createDomainEventBus } from '../../src/main/app/domainEventBus';
import { RemoteService, type RemoteServiceDeps } from '../../src/main/remote/remoteService';
import type { RpcCtx } from '../../src/main/remote/rpcHandler';
import NewSessionView from '../../src/renderer/src/components/NewSessionView';
import { SkillProposalCard } from '../../src/renderer/src/components/SkillProposalCard';
import ChatView from '../../src/renderer/src/components/ChatView';
import PlanDocPanel from '../../src/renderer/src/components/PlanDocPanel';
import { useChatStore } from '../../src/renderer/src/store/chatStore';
import { useRaceStore } from '../../src/renderer/src/store/raceStore';
import { useNotificationStore } from '../../src/renderer/src/store/notificationStore';

const ctx: RpcCtx = { connId: 'c-parity', deviceId: 'd-parity' };
const WT_SPEC: SessionWorktree = {
  branch: 'cs/t1',
  entries: [
    {
      sourceRepo: '/repo',
      repoRoot: '/repo',
      branch: 'cs/t1',
      path: '/wt/t1',
      managed: true,
      baseCommit: 'abc',
      baseBranch: 'main',
    },
  ],
};

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's-1',
    engine: 'codex',
    title: 'Session',
    cwd: '/tmp/proj-live',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    capabilities: { goal: true, steer: true, fork: true, compact: true },
    ...over,
  };
}

function makeRemoteService(
  metas: SessionMeta[],
  opts: {
    settings: AppSettings;
    worktreePrecheck?: WorktreeMergePrecheck | null;
    prompts?: Array<{ id: string; text: string }>;
  },
): RemoteService {
  const curSettings = opts.settings;
  const prompts = opts.prompts ?? [];
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => curSettings,
      set: () => curSettings,
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
      get: (id: string) => metas.find((m) => m.id === id),
      prompt: vi.fn(async (id: string, text: string) => {
        prompts.push({ id, text });
        return { delivered: true, persisted: true, messageId: 'm-dispatch' };
      }),
      isDispatching: () => false,
      worktreeMergePrecheck: vi.fn(async () => opts.worktreePrecheck ?? null),
      runtimeSnapshotFor: () => undefined,
      backgroundCountsFor: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
      isUndoing: () => false,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { list: () => [], markReadForRequest: vi.fn(), markReadForSession: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
    cron: {
      list: () => [],
      onChanged: vi.fn(() => vi.fn()),
      onRunsChanged: vi.fn(() => vi.fn()),
    } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  return svc;
}

describe('appCommandParity — Phase 0 跨端命令与 UI 等价性契约', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  let baseSettings!: AppSettings;
  const tmpDirs: string[] = [];

  const makeSettings = (over: Partial<AppSettings> = {}): AppSettings => ({
    ...baseSettings,
    language: 'zh',
    ...over,
  });

  const makeService = (
    metas: SessionMeta[],
    opts: Parameters<typeof makeRemoteService>[1] = {},
  ): RemoteService => makeRemoteService(metas, { settings: makeSettings(), ...opts });

  beforeEach(() => {
    const sDir = mkdtempSync(join(tmpdir(), 'cs-parity-settings-'));
    tmpDirs.push(sDir);
    baseSettings = new SettingsStore(sDir).get();

    annotationCache.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // 最小化桌面 preload 桩：仅保留被测组件挂载所需的只读/订阅方法。
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      listEngines: vi.fn(async () => ({ codex: true, claude: true, kimi: true })),
      engineCatalog: vi.fn(async () => ({ models: [] })),
      worktreeInspect: vi.fn(async () => ({ available: false })),
      worktreeDiffCount: vi.fn(async () => 0),
      fsResolve: vi.fn(async () => null),
      fsExists: vi.fn(async () => false),
      skillProposalStatus: vi.fn(async () => ({ ok: true, items: [] })),
      skillProposalSave: vi.fn(async () => ({ ok: true })),
      notificationMarkReadForSession: vi.fn(async () => undefined),
      sessionUsageCost: vi.fn(async () => null),
      sessionChangesList: vi.fn(async () => []),
      setPlanMode: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => undefined),
      worktreeMergeDispatch: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
    };

    useRaceStore.setState({ races: {} });
    useNotificationStore.setState({ items: [] });
    useChatStore.setState({
      sessions: [],
      settings: makeSettings(),
      creating: false,
      creatingEngine: null,
      ui: {},
      pendingMessages: {},
      sending: {},
      dispatching: {},
      cronTasks: [],
      rightPanels: {},
      planPreview: {},
      webViews: {},
      availability: { codex: true, claude: true, kimi: true },
    } as Partial<ReturnType<typeof useChatStore.getState>>);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    host?.remove();
    host = null;
    annotationCache.clear();
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('项目列表归档口径：纯归档 work 会话的目录在桌面 NewSessionView 与远端 project.list 之间必须一致', async () => {
    const metas = [
      makeMeta({ id: 's-live', cwd: '/tmp/proj-live', archived: false, updatedAt: 300 }),
      makeMeta({ id: 's-arch', cwd: '/tmp/proj-archived-only', archived: true, updatedAt: 200 }),
    ];
    useChatStore.setState({ sessions: metas, settings: makeSettings() });

    await act(async () => {
      root!.render(createElement(NewSessionView));
    });

    const buttons = Array.from(host!.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
    const desktopHasArchivedProj = buttons.includes('proj-archived-only');

    const svc = makeService(metas);
    const remoteProjects = (await svc.rpc.handle('project.list', {}, ctx)) as RemoteProjectEntry[];
    const remoteHasArchivedProj = remoteProjects.some((p) => p.name === 'proj-archived-only');

    expect(desktopHasArchivedProj).toBe(remoteHasArchivedProj);
  });

  it('fs.browse 排序与缺目录错误码：目录列表按名称升序，非法目录抛 RemoteError(-32602)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-browse-'));
    tmpDirs.push(dir);
    mkdirSync(join(dir, 'z-folder'));
    mkdirSync(join(dir, 'a-folder'));

    const svc = makeService([]);
    const listing = (await svc.rpc.handle('fs.browse', { path: dir }, ctx)) as RemoteFsListing;
    expect(listing.dirs.map((d) => d.name)).toEqual(['a-folder', 'z-folder']);

    await expect(
      svc.rpc.handle('fs.browse', { path: join(dir, 'does-not-exist') }, ctx),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("桌面 SkillProposalCard 遇到 code='skill-manager-off' 时应展示与 'manager-off' 一致的禁用提示", async () => {
    const READY_HASH = 'a'.repeat(64);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.skillProposalStatus = vi.fn(
      async () => ({
        ok: true,
        items: [
          {
            index: 0,
            state: 'ready',
            target: { kind: 'managed', name: 'review-loop' },
            currentHash: READY_HASH,
          },
        ],
      }),
    );
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.skillProposalSave = vi.fn(
      async () => ({ ok: false, code: 'skill-manager-off', error: 'manager disabled' }),
    );

    const msg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      id: 'm-skill-1',
      kind: 'tool_call',
      role: 'assistant',
      ts: 1000,
      turnId: 1,
      toolCallId: 'tc-skill-1',
      toolName: 'ProposeSkills',
      toolKind: 'skill_proposal',
      status: 'completed',
      content: {
        skillProposals: {
          items: [
            {
              name: 'review-loop',
              kind: 'new',
              description: 'Iterate until clean',
              skillMd: '---\nname: review-loop\ndescription: "Iterate"\n---\nBody',
            },
          ],
        },
      },
    };

    useChatStore.setState({
      sessions: [makeMeta({ id: 's-skill' })],
    });

    await act(async () => {
      root!.render(createElement(SkillProposalCard, { msg, sessionId: 's-skill' }));
    });
    // 等待异步 status 查询落定
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // SkillProposalCard 默认折叠，先点展开再点保存
    const expandBtn = host!.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
    if (expandBtn) {
      await act(async () => {
        expandBtn.click();
      });
    }

    const saveBtn = Array.from(host!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '保存',
    );
    expect(saveBtn, '完成态 Ready 应渲染保存按钮').toBeTruthy();

    await act(async () => {
      saveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host!.textContent).toContain('技能管理器已关闭，请先在设置页开启');
  });

  it('ChatView 多目标定时任务：绑定到 sessionIds=["s1","s2"] 时，第 2 个会话 s2 顶栏也必须显示自动任务徽标', async () => {
    const cronTask: CronTask = {
      id: 'cron-multi-1',
      name: 'Multi Check',
      cron: '*/5 * * * *',
      crons: ['*/5 * * * *'],
      prompt: 'ping',
      engine: 'codex',
      cwd: '',
      sessionId: 's1',
      sessionIds: ['s1', 's2'],
      enabled: true,
      createdAt: 100,
    };

    useChatStore.setState({
      sessions: [
        makeMeta({ id: 's1', title: 'First' }),
        makeMeta({ id: 's2', title: 'Second' }),
      ],
      cronTasks: [cronTask],
      ui: {},
    });

    await act(async () => {
      root!.render(createElement(ChatView, { sessionId: 's2' }));
    });

    const badgeBtn = host!.querySelector('button[aria-label*="自动任务"]');
    expect(badgeBtn, 'session s2 的顶栏必须展示多目标 Cron 徽标').toBeTruthy();
    expect(badgeBtn?.textContent).toContain('1');
  });

  it('PlanDocPanel 切换会话时，不得把上一个会话的 annotations 写串并覆盖目标会话的缓存', async () => {
    annotationCache.set('sA\0# Plan A', [
      { id: 'a1', selectedText: 'Plan A', comment: 'note-from-A' },
    ]);
    annotationCache.set('sB\0# Plan B', [
      { id: 'b1', selectedText: 'Plan B', comment: 'note-from-B-1' },
      { id: 'b2', selectedText: 'Step B', comment: 'note-from-B-2' },
    ]);

    useChatStore.setState({
      sessions: [makeMeta({ id: 'sA' }), makeMeta({ id: 'sB' })],
      ui: { sA: { messages: [] } as never, sB: { messages: [] } as never },
    });

    await act(async () => {
      root!.render(createElement(PlanDocPanel, { sessionId: 'sA', text: '# Plan A', width: 420, onClose: vi.fn() }));
    });
    await act(async () => {
      root!.render(createElement(PlanDocPanel, { sessionId: 'sB', text: '# Plan B', width: 420, onClose: vi.fn() }));
    });

    const cachedB = annotationCache.get('sB\0# Plan B') ?? [];
    expect(cachedB.map((a) => a.comment)).toEqual(['note-from-B-1', 'note-from-B-2']);
    expect(host!.textContent).toContain('根据批注重审方案 (2)');
  });

  it('Sidechat 护栏与 Worktree 合流 AI 派发提示词双端同源', async () => {
    expect(sidechatNeedsGuard('kimi')).toBe(true);
    expect(SIDECHAT_GUARD).toContain('只读');

    const sent: Array<{ id: string; text: string }> = [];
    const precheck: WorktreeMergePrecheck = {
      entries: [
        {
          sourceRepo: '/repo',
          branch: 'cs/t1',
          path: '/wt/t1',
          baseBranch: 'main',
          baseBranchFallback: false,
          baseMissing: false,
          branchSwitched: false,
          checkoutMissing: false,
          mergeInProgress: false,
          unresolvedFiles: [],
          dirtyFiles: ['a.ts'],
          commitsAhead: 1,
          baseMoved: false,
          behind: 0,
          conflictFiles: [],
          baseCheckedOutAt: '/repo',
        },
      ],
      dirty: true,
      mergeable: false,
      nothingToMerge: false,
    };
    const svc = makeService([makeMeta({ id: 's-wt', cwd: '/wt/t1', worktree: WT_SPEC })], {
      worktreePrecheck: precheck,
      prompts: sent,
    });
    await svc.rpc.handle('worktree.mergeDispatch', { sessionId: 's-wt', kind: 'commit', title: 'fix: test' }, ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe(buildCommitPrompt({ path: '/wt/t1' }, 'zh', undefined, 'fix: test'));
  });
});

describe('Commit 2.1 应用服务层双端等价性契约', () => {
  it('WorkspaceCatalogAppService.projectList 排除纯归档工程且桌面 Worktree.mergeDispatch 与远程共用同一 prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-parity-app-'));
    try {
      const store = new SettingsStore(dir);
      const bus = createDomainEventBus();
      const events: string[] = [];
      bus.on('settings.changed', () => events.push('settings.changed'));

      const prompts: Array<{ sessionId: string; text: string; displayText?: string }> = [];
      const metas = [
        makeMeta({ id: 'live', cwd: '/proj/live', archived: false }),
        makeMeta({ id: 'sc-kimi', engine: 'kimi', cwd: '/proj/live', sidechat: true, parentId: 'live' }),
        makeMeta({ id: 'wt-live', cwd: '/wt/t1', archived: false, worktree: WT_SPEC }),
        makeMeta({ id: 'arch', cwd: '/proj/arch-only', archived: true }),
      ];
      const apps = createApplicationServices({
        settings: store,
        sessions: {
          list: () => metas,
          prompt: vi.fn(async (sid, text, _a, _b, _c, _d, opts) => {
            prompts.push({ sessionId: sid, text, displayText: opts?.displayText });
            return { delivered: true, persisted: true, messageId: 'm1' };
          }),
          steer: vi.fn(async () => true),
          cancelSteer: vi.fn(async () => 'cancelled' as const),
          cancel: vi.fn(async () => ({})),
          cancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
          setGoal: vi.fn(async () => {}),
          controlGoal: vi.fn(async () => {}),
          fork: vi.fn(async () => metas[0]!),
          warmUp: vi.fn(async () => {}),
          rename: vi.fn(),
          worktreeMergePrecheck: vi.fn(async () => ({
            dirty: true,
            mergeable: false,
            nothingToMerge: false,
            entries: [
              {
                sourceRepo: '/repo',
                branch: 'cs/t1',
                path: '/wt/t1',
                baseBranch: 'main',
                baseBranchFallback: false,
                baseMissing: false,
                branchSwitched: false,
                checkoutMissing: false,
                mergeInProgress: false,
                unresolvedFiles: [],
                dirtyFiles: ['a.ts'],
                commitsAhead: 1,
                baseMoved: false,
                behind: 0,
                conflictFiles: [],
                baseCheckedOutAt: '/repo',
              },
            ],
          })),
        } as unknown as Parameters<typeof createApplicationServices>[0]['sessions'],
        cron: {
          list: () => [
            {
              id: 'cron-1',
              name: 'multi',
              cron: '0 9 * * *',
              prompt: 'check',
              engine: 'codex',
              cwd: '/proj/live',
              sessionIds: ['live', 'other'],
              enabled: true,
              createdAt: 1,
            },
          ],
          save: vi.fn(() => []),
          delete: vi.fn(() => []),
          runNow: vi.fn(),
          listRuns: vi.fn(() => []),
          cancelRun: vi.fn(),
        } as unknown as Parameters<typeof createApplicationServices>[0]['cron'],
        notifications: { markReadForSession: vi.fn() },
        domainEvents: bus,
      });

      expect(apps.workspaceCatalog.projectList().map((p) => p.cwd)).toEqual(['/proj/live', '/repo']);
      expect(apps.cron.list('other').map((t) => t.id)).toEqual(['cron-1']);

      await apps.sessionDispatch.prompt({ sessionId: 'sc-kimi', text: 'check' });
      await apps.worktree.mergeDispatch({ sessionId: 'wt-live', kind: 'commit', title: 'feat: shared' });

      expect(prompts[0]?.text).toBe(`${SIDECHAT_GUARD}\n\ncheck`);
      expect(prompts[0]?.displayText).toBe('check');
      expect(prompts[1]?.text).toBe(buildCommitPrompt({ path: '/wt/t1' }, store.get().language === 'en' ? 'en' : 'zh', undefined, 'feat: shared'));

      const saveMissing = await apps.skillProposal.save({ sessionId: 'live', messageId: 'm-none', index: 0, targets: [] });
      expect(saveMissing).toMatchObject({ ok: false, code: 'message-not-found' });

      store.set({ skillManager: false });
      const saveOff = await apps.skillProposal.save({ sessionId: 'live', messageId: 'm-none', index: 0, targets: [] });
      expect(saveOff).toMatchObject({ ok: false, code: 'manager-off' });
      expect(events).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
