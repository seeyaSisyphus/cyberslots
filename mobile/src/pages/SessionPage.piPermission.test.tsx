/**
 * @vitest-environment jsdom
 *
 * Pi 权限投影的**跨层集成**回归（M6 复审 → M9 修复后的移动端消费侧）。
 *
 * 背景：全局 `defaultPermissionMode=auto/yolo` 时，新建/恢复且 adapter 尚未启动的
 * Pi 会话曾把 auto/yolo 投影给手机端；M9 在 `@shared/permissionModes` +
 * `RemoteService.buildRuntimeView` 收敛为 default。本文件**不手写「正确 runtime」**：
 * 它直接实例化主进程 `RemoteService`，用真实 `buildRuntimeView()` 产出 runtime，
 * 再挂到手机端 `SessionPage` 上，断言权限菜单只出现 default。
 *
 * 断言链：
 *   1. 主进程真实创建：全局 defaultPermissionMode=auto/yolo → SessionManager.create
 *      的 Pi meta 必须是 default（M9 单一真源）；
 *   2. 主进程真实投影：Pi + 旧盘 auto/yolo → RemoteService.buildRuntimeView 的
 *      modes.current/available 均为 default；
 *   3. 手机端消费：＋ 菜单权限触发器显示「手动审批」，展开后没有「全自动 / YOLO」；
 *   4. 对照：同一渲染路径下 codex 的 auto 仍正常显示（证明断言不是「恒不显示」）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => state.dir },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// SessionManager 的窗口解析不在本用例范围；目录不可用 → 窗口 0（诚实未知）。
vi.mock('../../../src/main/engine/modelContextWindow', () => ({
  resolveModelContextWindow: async () => 0,
  catalogEntryBySlug: () => undefined,
}));

let runtimeView: unknown = {};
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string) => {
      if (method === 'session.getRuntime') return Promise.resolve(runtimeView);
      if (method === 'session.getMeta') return Promise.resolve(meta);
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return Promise.resolve({ messages: [], total: 0, items: [] });
      }
      return Promise.resolve({});
    },
  }),
);

import type { SessionMeta } from '@shared/types';
import type { SettingsStore } from '../../../src/main/config/settings';
import type { RemoteServiceDeps } from '../../../src/main/remote/remoteService';
import { RemoteService } from '../../../src/main/remote/remoteService';
import { SessionManager } from '../../../src/main/engine/SessionManager';
import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-10-27T00:00:00.000Z';

let meta: SessionMeta;

function metaOf(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'pi-perm-integration',
    engine: 'pi',
    title: 'Pi 权限集成',
    cwd: '',
    chatMode: 'chat',
    modelId: 'pi/model',
    permissionMode: 'default',
    planMode: false,
    status: 'closed',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  } as SessionMeta;
}

/** 主进程真实 runtime：deps 只给 buildRuntimeView 会读到的面（同 M9 回归口径）。 */
function makeService(session: SessionMeta): RemoteService {
  const remote = {
    enabled: true,
    relayUrl: '',
    hostId: '',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  const deps = {
    settings: {
      get: () => ({ remote }),
      set: () => ({ remote }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [session],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      backgroundTasksSnapshot: () => null,
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
      turnElapsedFor: () => undefined,
      towerSnapshotFor: () => undefined,
      towerRunningFor: () => 0,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

function seed(session: SessionMeta, view: unknown): void {
  meta = session;
  runtimeView = view;
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [session as never],
    runtimeBySession: { [session.id]: view as never },
    settings: {} as never,
    streamBySession: {},
  });
}

const managers: SessionManager[] = [];

/** 真实 SessionManager（只 stub startRuntime，绝不 spawn 引擎）：用于验证
 *  「全局 defaultPermissionMode=auto/yolo → create 出的 Pi meta」这一层。 */
function makeSessionManager(defaultPermissionMode: 'auto' | 'yolo'): SessionManager {
  const values: Record<string, unknown> = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [], deadlineMs: 90_000, timeoutMs: 45_000 },
    mcpManager: false,
    mcpServers: [],
    errorRetry: { enabled: false },
    notifications: { taskComplete: false, error: false },
    defaultPermissionMode,
    defaultPlanMode: false,
  };
  const settings = {
    get: () => values,
    set: (patch: Record<string, unknown>) => {
      Object.assign(values, patch);
      return values;
    },
  };
  const sm = new SessionManager(
    settings as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  (sm as unknown as { startRuntime: () => Promise<void> }).startRuntime = async () => undefined;
  managers.push(sm);
  return sm;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'pi-mobile-perm-'));
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  // 200ms 防抖落盘：先停定时器、排空写链，再删临时目录（同 M9 主进程回归）。
  for (const sm of managers.splice(0)) {
    const priv = sm as unknown as {
      persistMetasTimer: ReturnType<typeof setTimeout> | null;
      metaWriteChain: Promise<void>;
    };
    if (priv.persistMetasTimer) {
      clearTimeout(priv.persistMetasTimer);
      priv.persistMetasTimer = null;
    }
    await priv.metaWriteChain.catch(() => undefined);
  }
  if (state.dir) {
    rmSync(state.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    state.dir = '';
  }
  vi.restoreAllMocks();
});

async function mountSession(): Promise<void> {
  await act(async () => {
    root.render(<SessionPage sessionId={meta.id} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

async function openMoreMenu(): Promise<void> {
  const moreBtn = host.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement | null;
  expect(moreBtn).toBeTruthy();
  await act(async () => {
    moreBtn!.click();
  });
}

function permissionTrigger(label: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === label);
}

/**
 * 契约 479：`runtime.modes.available` 只有一档时，手机端权限行整行不渲染
 * （没有可切换的权限面）。Pi 归一后恒为 `['default']`，因此菜单里既没有
 * `手动审批` 触发钮，也不该冒出 `全自动` / `YOLO` 选项。
 */
async function assertPermissionEntryHidden(): Promise<void> {
  expect(permissionTrigger('手动审批')).toBeUndefined();
  expect(permissionTrigger('全自动')).toBeUndefined();
  expect(permissionTrigger('YOLO')).toBeUndefined();
  const optionTexts = Array.from(document.body.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim());
  expect(optionTexts).not.toContain('全自动');
  expect(optionTexts).not.toContain('YOLO');
}

describe('Pi 未启动会话：主进程真实归一 → 手机端权限消费', () => {
  it.each(['auto', 'yolo'] as const)(
    '全局 defaultPermissionMode=%s 新建 Pi：SessionManager.create → RemoteService → 手机端整行隐藏权限入口（单档无可切换）',
    async (defaultMode) => {
      const sm = makeSessionManager(defaultMode);
      const session = await sm.create({ engine: 'pi', cwd: '' });
      // 创建层真实归一（M9 单一真源）：meta 不得残留 auto/yolo。
      expect(session.permissionMode).toBe('default');

      const view = makeService(session).buildRuntimeView(session);
      expect(view.modes).toEqual({ current: 'default', available: ['default'], planMode: false });

      seed(session, view);
      await mountSession();
      await openMoreMenu();
      await assertPermissionEntryHidden();
    },
  );

  it.each(['auto', 'yolo'] as const)('旧盘/全局默认 %s → 真实 buildRuntimeView 收敛 default，手机端不出现 auto/yolo 且权限行隐藏', async (staleMode) => {
    // staleMode 即「全局 defaultPermissionMode=auto/yolo 时恢复出的旧 meta」：
    // 恢复路径的收敛由 M9 的 SessionManager.permissionModes.test.ts 钉住；
    // 本用例从该 meta 开始，验证真实 RemoteService 投影 + 手机端消费。
    const session = metaOf({ permissionMode: staleMode });
    const svc = makeService(session);
    const view = svc.buildRuntimeView(session);
    // 主进程真实投影：current/available 只能 default（M9 单一真源）。
    expect(view.modes).toEqual({ current: 'default', available: ['default'], planMode: false });

    seed(session, view);
    await mountSession();
    await openMoreMenu();
    await assertPermissionEntryHidden();
  });

  it('对照：同一渲染路径下 codex 的 auto 仍正常显示（证明断言能红）', async () => {
    const session = metaOf({ id: 'codex-perm-integration', engine: 'codex', modelId: 'gpt-x', permissionMode: 'auto' });
    const svc = makeService(session);
    const view = svc.buildRuntimeView(session);
    // codex 的权限面是三档（@shared/permissionModes 单一真源），轨道不能被 Pi 的单档隐藏连坐。
    expect(view.modes).toEqual({ current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false });

    seed(session, view);
    await mountSession();
    await openMoreMenu();

    const trigger = permissionTrigger('全自动');
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
    });
    const optionTexts = Array.from(document.body.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim());
    expect(optionTexts.filter((t) => t === '全自动').length).toBeGreaterThanOrEqual(2);
    expect(optionTexts).toContain('手动审批');
    expect(optionTexts).toContain('YOLO');
  });
});
