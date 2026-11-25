// @vitest-environment jsdom
/**
 * P1.6 三端运行时投影一致性测试：
 * 复用现有回放夹具（`test/snapshots/<engine>/<scenario>/expected.json` 及真实事件流），
 * 经过 `JSON.parse(JSON.stringify(envelope))` 往返后，分别驱动：
 *   1. 主进程 `foldMessages` + `foldSessionRuntime`
 *   2. 桌面端 `applyDesktopEnvelope`
 *   3. 移动端 `RemoteService` + `foldMobileRuntimePush` / `foldMobileUsagePush`
 * 断言三端在消息、回合状态、用量上完全一致。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId, PendingApproval, SessionMeta, UnifiedMessage } from '@shared/types';

const electronState = vi.hoisted(() => {
  const fs = require('node:fs') as { mkdtempSync: (prefix: string) => string; mkdirSync: (path: string, opts?: { recursive?: boolean }) => void };
  const os = require('node:os') as { tmpdir: () => string };
  const p = require('node:path') as { join: (...parts: string[]) => string };
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'cs-3end-parity-'));
  fs.mkdirSync(p.join(dir, 'logs'), { recursive: true });
  return { dir };
});

vi.mock('electron', () => ({
  app: {
    getName: () => 'CyberSlots',
    getVersion: () => '0.1.0',
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? electronState.dir : '/tmp'),
    getAppPath: () => process.cwd(),
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
    static getFocusedWindow() {
      return {};
    }
    isDestroyed() {
      return false;
    }
  },
  ipcMain: { on: vi.fn(), off: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => electronState.dir,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

import { BASELINE_SNAPSHOTS_ROOT, listScenarios } from './replay';
import { assertThreeEndProjectionParity } from './projectionParity';
import { useChatStore } from '../../src/renderer/src/store/chatStore';
import PermissionSheet from '../../src/renderer/src/components/PermissionSheet';
import { CANCELLED_INTERACTION_OPTION_ID } from '../../src/shared/interactionPolicy';
import { pendingQuestionInsertIndex } from '../../src/shared/messageOrder';
import { recoverInterruptedMessages } from '../../src/main/engine/historyRecovery';
import { reconcilePersistedMessages } from '../../src/main/engine/session/sessionPersistenceHelpers';
import { maybeNotify } from '../../src/main/engine/session/sessionNotifier';
import type { EventRouterHost } from '../../src/main/engine/session/sessionRouterTypes';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from '../../src/main/engine/session/sessionRuntimeLifecycle';
import type { LiveSession } from '../../src/main/engine/session/sessionTypes';
import { TurnInvariantMonitor } from '../../src/main/engine/turnInvariantMonitor';
import { createDomainEventBus } from '../../src/main/app/domainEventBus';
import { attachDesktopShellSubscriber, type DesktopShellPort } from '../../src/main/app/DesktopShellSubscriber';
import { NotificationCenter } from '../../src/main/notify/NotificationCenter';
import { SettingsStore } from '../../src/main/config/settings';
import { remoteSyncGate } from '../../mobile/src/store/syncRequestGate';
import { applyRemoteStoreEvent } from '../../mobile/src/store/remoteStoreEvents';
import type { RemoteStore } from '../../mobile/src/store/remoteStore';

afterAll(() => {
  rmSync(electronState.dir, { recursive: true, force: true });
});

function isEngineEventArray(raw: unknown): raw is EngineEvent[] {
  return (
    Array.isArray(raw) &&
    raw.every((item) => item !== null && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string')
  );
}

describe('P1.6 三端运行时投影 JSON 往返一致性（主进程 ≡ 桌面 ≡ 移动）', () => {
  // 对所有直接以 EngineEvent[] 落盘 expected.json 的回放夹具（opencode / pi）全量遍历
  for (const engine of ['opencode', 'pi'] as const satisfies readonly EngineId[]) {
    const scenarios = listScenarios(engine, BASELINE_SNAPSHOTS_ROOT);
    for (const scenario of scenarios) {
      const expPath = join(BASELINE_SNAPSHOTS_ROOT, engine, scenario, 'expected.json');
      if (!existsSync(expPath)) continue;
      const raw = JSON.parse(readFileSync(expPath, 'utf8')) as unknown;
      if (!isEngineEventArray(raw)) continue;

      it(`${engine}/${scenario}：JSON 往返后主进程/桌面/移动消息、回合状态与用量一致`, () => {
        const res = assertThreeEndProjectionParity(engine, scenario, raw);
        expect(res.desktopStatus).toBe(res.mainStatus);
        expect(res.mobileStatus).toBe(res.mainStatus);
        expect(res.desktopUsage).toEqual(res.mainUsage);
        expect(res.mobileUsage).toEqual(res.mainUsage);
        expect(res.desktopRemoteCount).toBe(res.mainRemoteCount);
        // 权威重水合必须**显式**发生：只在 `applyOpsTolerant` 落不了位时（pi 的提问卡先于
        // 助手正文 = 非空视图头部插入）。任何其它场景突然需要重水合 → 立刻红，逼人审新增
        // 的 op 形态，而不是让恢复静默兜底。反过来，这里也把「本该恢复却永不自愈」的
        // 缺口钉住：名单内场景若不再需要恢复（说明折叠/op 语义变了）同样会红。
        expect(res.desktopResynced, `${engine}/${scenario} 的权威重水合期望与实际不符`).toBe(
          engine === 'pi' && (scenario === 'question' || scenario === 'question-free-text'),
        );
      });
    }
  }

  // 其余 6 家引擎（antigravity / claude / codex / dsh / kimi / omp）的真实录屏消息折叠校验见各自
  // `*.replay.test.ts`；此处覆盖 6 家标准多步回合（含 stream / status / usage / turn.ended）三端投影一致性
  for (const engine of ['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp'] as const satisfies readonly EngineId[]) {
    it(`${engine}：标准多步回合（status + tool + text + usage + turn.ended）三端投影全一致`, () => {
      const sample: EngineEvent[] = [
        { type: 'session.status', status: 'running' },
        { type: 'turn.started', turnId: 1 },
        { type: 'thinking.delta', turnId: 1, text: 'pondering' },
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'tc-1',
          toolName: 'bash',
          toolKind: 'execute',
          status: 'in_progress',
          title: 'echo ok',
        },
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'tc-1',
          toolName: 'bash',
          toolKind: 'execute',
          status: 'completed',
          title: 'echo ok',
          content: { text: 'ok' },
        },
        { type: 'text.delta', turnId: 1, text: 'done' },
        { type: 'usage.update', used: 1400, size: 200_000 },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
        { type: 'session.status', status: 'idle' },
      ];
      const res = assertThreeEndProjectionParity(engine, 'parity-sample', sample);
      expect(res.mainStatus).toBe('idle');
      expect(res.desktopStatus).toBe('idle');
      expect(res.mobileStatus).toBe('idle');
      expect(res.mainUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.desktopUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.mobileUsage).toEqual({ used: 1400, size: 200_000 });
      expect(res.desktopRemoteCount).toBe(res.mainRemoteCount);
      expect(res.mobileRemoteCount).toBe(res.mainRemoteCount);
    });
  }

  it('JSON 往返后运行态字段清零（towerSnapshot / shadowRefusal / retry / goal / thinking）三端一致', () => {
    const transitionEvents: EngineEvent[] = [
      { type: 'models.update', current: 'm1', available: ['m1', 'm2'] },
      { type: 'thinking.update', current: 'high', available: ['low', 'high'], model: 'm1' },
      { type: 'tower.update', active: true },
      {
        type: 'tower.snapshot',
        snapshot: { status: 'ok', missions: [], roster: [], reviewGate: [], inboxCount: 1, findingsCount: 0, readAt: 10 },
      },
      {
        type: 'session.shadowRefusal',
        refusal: { at: 10, dir: '/tmp/w', kind: 'dirty', code: 'x', message: 'blocked' },
      },
      { type: 'turn.retry.scheduled', retryId: 'r1', turnId: 1, attempt: 1, maxAttempts: 3, nextAt: 5000, message: 'retry' },
      { type: 'goal.update', goal: { objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 } },
      // 显式逐项清零
      { type: 'tower.update', active: false },
      { type: 'session.shadowRefusal', refusal: null },
      { type: 'turn.retry.cancelled', turnId: 1, retryId: 'r1' },
      { type: 'goal.update', goal: { objective: 'ship', status: 'complete', tokensUsed: 20, timeUsedSeconds: 9 } },
      { type: 'session.meta', patch: { antigravityAccountSlot: 'slot-2' } },
    ];

    for (const omitRuntimePatch of [false, true]) {
      const res = assertThreeEndProjectionParity('antigravity', 'clear-transitions', transitionEvents, {
        modelId: 'm1',
        omitRuntimePatch,
      });
      const sid = 'parity-antigravity-clear-transitions';
      const desktopStore = useChatStore.getState();

      expect(res.mainFoldedRuntime.towerSnapshot).toBeUndefined();
      expect(res.desktopUi?.towerSnapshot).toBeUndefined();
      expect(res.mobileRuntime?.towerSnapshot).toBeUndefined();

      expect(res.mainFoldedRuntime.shadowRefusal).toBeUndefined();
      expect(res.desktopUi?.shadowRefusal).toBeUndefined();
      expect(res.mobileRuntime?.shadowRefusal).toBeUndefined();

      expect(res.mainFoldedRuntime.retry).toBeUndefined();
      expect(desktopStore.turnRetry[sid]).toBeUndefined();
      expect(res.mobileRuntime?.retry).toBeUndefined();

      expect(res.mainFoldedRuntime.goal).toBeNull();
      expect(desktopStore.goals[sid]).toBeUndefined();
      expect(res.mobileRuntime?.goal).toBeNull();

      expect(res.mainFoldedRuntime.thinking).toBeUndefined();
      expect(res.desktopUi?.thinking).toBeUndefined();
      expect(res.mobileRuntime?.thinking).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// P1.6 后台提问跨 turn.ended 存活 → 延迟作答闭环；重启/交接诚实取消。
// ---------------------------------------------------------------------------

const BG_REQUEST_ID = 'bg-q';
const FG_REQUEST_ID = 'fg-p';

function questionOptions(): Extract<EngineEvent, { type: 'permission.request' }>['options'] {
  return [
    { optionId: 'yes', name: '继续', kind: 'allow_once' },
    { optionId: 'no', name: '停止', kind: 'reject_once' },
  ];
}

/** 后台非阻塞提问 + 正常 turn.ended（回合结束后卡仍可答）。 */
function backgroundQuestionPendingEvents(): EngineEvent[] {
  return [
    { type: 'session.status', status: 'running' },
    { type: 'turn.started', turnId: 1 },
    {
      type: 'permission.request',
      turnId: 1,
      requestId: BG_REQUEST_ID,
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session',
      title: '后台提问：继续吗？',
      options: questionOptions(),
    },
    { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
    { type: 'session.status', status: 'idle' },
  ];
}

function backgroundQuestionAnsweredEvents(): EngineEvent[] {
  return [
    ...backgroundQuestionPendingEvents(),
    { type: 'permission.resolved', requestId: BG_REQUEST_ID, optionId: 'yes' },
  ];
}

/** 进程崩溃形态：回合没收到 turn.ended，后台提问与前台审批都还开着。 */
function crashedOpenInteractionEvents(): EngineEvent[] {
  return [
    { type: 'session.status', status: 'running' },
    { type: 'turn.started', turnId: 1 },
    {
      type: 'permission.request',
      turnId: 1,
      requestId: BG_REQUEST_ID,
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session',
      title: '后台提问：继续吗？',
      options: questionOptions(),
    },
    {
      type: 'permission.request',
      turnId: 1,
      requestId: FG_REQUEST_ID,
      isQuestion: false,
      title: '执行命令',
      body: 'echo ok',
      options: questionOptions(),
    },
  ];
}

function decisionMessage(
  messages: readonly UnifiedMessage[],
  requestId: string,
): Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> | undefined {
  return messages.find(
    (m): m is Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> =>
      (m.kind === 'permission' || m.kind === 'ask_user') && m.requestId === requestId,
  );
}

function seedDesktopMessages(sessionId: string, messages: UnifiedMessage[]): void {
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        title: 'parity',
        cwd: '/tmp/parity-work',
        chatMode: 'work',
        engine: 'kimi',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      } as SessionMeta,
    ],
    ui: {
      [sessionId]: {
        messages,
        hydrated: true,
        models: { current: 'parity-model', available: [] },
        modes: { current: 'default', available: [], planMode: false },
        commands: [],
        lastActivityAt: 0,
      },
    },
    snoozedDecisions: {},
  });
}

async function renderSheet(sessionId: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(PermissionSheet, { sessionId }));
  });
  return {
    host,
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** 移动端 approval 投影：走真实 remoteStoreEvents reducer（approval.new/resolved 双源）。 */
function replayMobileApprovals(
  pushes: ReadonlyArray<{ method: string; params: Record<string, unknown> }>,
): PendingApproval[] {
  remoteSyncGate.resetAll();
  const state = {
    approvals: [] as PendingApproval[],
    notifications: [],
  };
  const set = (partial: Partial<RemoteStore>): void => {
    if (partial.approvals !== undefined) state.approvals = partial.approvals;
  };
  const get = (): RemoteStore => state as unknown as RemoteStore;
  const deps = {
    call: async () => undefined,
    scheduleListRefresh: () => undefined,
    scheduleDigestRefresh: () => undefined,
    isSessionBuried: () => false,
    clearCtxOverflow: () => undefined,
    foldRuntimePush: () => undefined,
    foldUsagePush: () => undefined,
  };
  for (const push of pushes) {
    if (push.method !== 'approval.new' && push.method !== 'approval.resolved') continue;
    applyRemoteStoreEvent(push.method, push.params, set, get, deps);
  }
  return state.approvals;
}

function makeCanSuspendHost(messages: () => UnifiedMessage[]) {
  const session = {
    meta: {
      id: 'suspend-session',
      engine: 'kimi',
      title: 'suspend',
      cwd: '/tmp/parity-work',
      chatMode: 'work',
      modelId: 'parity-model',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    } as SessionMeta,
    adapter: {},
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  } as unknown as LiveSession;
  const host = {
    sessions: new Map([[session.meta.id, session]]),
    isDispatching: () => false,
    hasPendingDispatchAbort: () => false,
    hasPendingSteer: () => false,
    steerEcho: { hasPending: () => false },
    undoingSessions: new Set<string>(),
    compactingSessions: new Set<string>(),
    turnOpen: new Set<string>(),
    goalStatus: new Map<string, string>(),
    hasActiveSwarm: () => false,
    messageStore: { isResident: () => true },
    getMessages: messages,
  } as unknown as RuntimeLifecycleHost;
  return { lifecycle: new SessionRuntimeLifecycle(host), session };
}

describe('P1.6 后台提问跨 turn.ended 存活 → 公开 answerPermission 延迟作答闭环', () => {
  it('主进程/桌面/移动三端在回合末都保留未答卡，延迟作答后只收口一次且无提前取消', () => {
    const engine = 'kimi';
    const pending = assertThreeEndProjectionParity(engine, 'qbg-pending', backgroundQuestionPendingEvents());
    const sid = 'parity-kimi-qbg-pending';

    // 1. 主进程 fold：回合正常收尾，后台卡仍 open，且没有被提前打上取消哨兵。
    expect(pending.mainPendingRequestIds).toEqual([BG_REQUEST_ID]);
    expect(pending.mainCancelledRequestIds).toEqual([]);
    const mainCard = decisionMessage(pending.mainMessages, BG_REQUEST_ID);
    expect(mainCard).toMatchObject({ background: true, blocking: false, persistence: 'session' });
    expect(mainCard?.answeredOptionId).toBeUndefined();

    // 2. 桌面真实投影同一状态；后台卡不参与「未答提问提前提权」的插入位。
    expect(pending.desktopPendingRequestIds).toEqual([BG_REQUEST_ID]);
    expect(pending.desktopUi?.messages && decisionMessage(pending.desktopUi.messages, BG_REQUEST_ID)?.answeredOptionId).toBeUndefined();
    expect(pendingQuestionInsertIndex(pending.mainMessages, 1)).toBe(-1);
    const foregroundControl = pending.mainMessages.map((m) =>
      m.kind === 'ask_user' ? { ...m, background: undefined, blocking: true } : m,
    );
    expect(pendingQuestionInsertIndex(foregroundControl, 1)).toBeGreaterThanOrEqual(0);

    // 3. RemoteService 快照与移动端 approval 投影一致（不是只测纯函数）。
    expect(pending.remoteApprovals.map((a) => a.requestId)).toEqual([BG_REQUEST_ID]);
    expect(replayMobileApprovals(pending.remotePushes).map((a) => a.requestId)).toEqual([BG_REQUEST_ID]);
    expect(pending.approvalNewRequestIds).toEqual([BG_REQUEST_ID]);
    expect(pending.approvalResolvedRequestIds).toEqual([]);

    const answered = assertThreeEndProjectionParity(engine, 'qbg-answered', backgroundQuestionAnsweredEvents());

    // 4. 延迟作答后：三端都收口、只发一次 resolved、没有第二次通知/重复弹卡。
    expect(answered.mainPendingRequestIds).toEqual([]);
    expect(answered.desktopPendingRequestIds).toEqual([]);
    expect(answered.mainCancelledRequestIds).toEqual([]);
    expect(decisionMessage(answered.mainMessages, BG_REQUEST_ID)).toMatchObject({
      answeredOptionId: 'yes',
    });
    expect(answered.remoteApprovals).toEqual([]);
    expect(answered.approvalResolvedRequestIds).toEqual([BG_REQUEST_ID]);
    expect(answered.approvalNewRequestIds).toEqual([BG_REQUEST_ID]);
    expect(replayMobileApprovals(answered.remotePushes)).toEqual([]);

    // 5. G1 交互生命周期四码 = 0（生产 Monitor 观测整段事件，含延迟作答）。
    const g1Codes: string[] = [];
    const monitor = new TurnInvariantMonitor({
      consoleHighlight: false,
      onRuntimeViolation: (_sessionId, _engine, violation) => g1Codes.push(violation.code),
    });
    try {
      for (const event of backgroundQuestionAnsweredEvents()) monitor.observe(sid, engine, event);
      const silent = monitor.evaluateSilentFinalize(sid, engine);
      const four = new Set([
        'permission.tombstone-replay-conflict',
        'permission.blocking-mismatch',
        'permission.premature-cancel-on-turn-end',
        'permission.foreground-unsettled-at-turn-end',
      ]);
      expect(g1Codes.filter((code) => four.has(code))).toEqual([]);
      expect(silent.filter((violation) => four.has(violation.code))).toEqual([]);
      expect(silent).toEqual([]);
    } finally {
      monitor.dispose();
    }

    // 6. 同一 requestId 重放：sessionNotifier 只通知一次（已答旧卡重放也不重复）。
    const notify = vi.fn();
    let notifierMessages: UnifiedMessage[] = [];
    const host = {
      settings: { get: () => ({ notifications: { taskComplete: true, question: true, error: true } }) },
      notify,
      getMessages: () => notifierMessages,
      deferredCompletion: new Set<string>(),
    } as unknown as EventRouterHost;
    const requestEvent: EngineEvent = {
      type: 'permission.request',
      turnId: 1,
      requestId: BG_REQUEST_ID,
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session',
      title: '后台提问：继续吗？',
      options: questionOptions(),
    };
    const meta = { id: sid, title: 'parity', engine: 'kimi', sidechat: false } as SessionMeta;
    // 首帧到达时折叠层还没有卡 → 通知一次；随后同 requestId 重放（卡已落库）→ 不再通知。
    maybeNotify(host, meta, requestEvent, () => false);
    notifierMessages = pending.mainMessages;
    maybeNotify(host, meta, requestEvent, () => false);
    expect(notify).toHaveBeenCalledTimes(1);

    // 7. 开放卡让适配器保持常驻；结清后可挂起。
    const resident = makeCanSuspendHost(() => pending.mainMessages);
    expect(resident.lifecycle.canSuspendAdapter(resident.session)).toBe(false);
    const settled = makeCanSuspendHost(() => answered.mainMessages);
    expect(settled.lifecycle.canSuspendAdapter(settled.session)).toBe(true);
  });

  it('桌面真实 PermissionSheet：未答后台卡可点答；延迟 resolved 后定格为已答（不再可点）', async () => {
    const sid = 'parity-kimi-qbg-pending';
    const pending = assertThreeEndProjectionParity('kimi', 'qbg-pending', backgroundQuestionPendingEvents());
    const answers: Array<{ sessionId: string; requestId: string; optionId?: string | string[]; note?: string }> = [];
    vi.stubGlobal('cyberslots', {
      sessionAnswerPermission: (req: { sessionId: string; requestId: string; optionId?: string | string[]; note?: string }) => {
        answers.push(req);
        return Promise.resolve();
      },
      sessionMarkRead: async () => undefined,
      worktreePendingSummary: async () => [],
      sessionMessagesGet: async () => [],
    });
    seedDesktopMessages(sid, pending.desktopMessages);
    const first = await renderSheet(sid);
    try {
      expect(first.host.textContent).toContain('后台提问：继续吗？');
      const option = [...first.host.querySelectorAll('button')].find((b) => b.textContent?.includes('继续'));
      expect(option, '后台未答卡必须可点击作答').toBeTruthy();
      await act(async () => {
        option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(answers).toEqual([{ sessionId: sid, requestId: BG_REQUEST_ID, optionId: 'yes' }]);
    } finally {
      await first.close();
    }

    const answered = assertThreeEndProjectionParity('kimi', 'qbg-answered', backgroundQuestionAnsweredEvents());
    seedDesktopMessages(sid, answered.desktopMessages);
    const second = await renderSheet(sid);
    try {
      expect(second.host.textContent).not.toContain('后台提问：继续吗？');
      expect(second.host.querySelector('button')).toBeNull();
    } finally {
      await second.close();
    }
    vi.unstubAllGlobals();
  });

  it('DesktopShellSubscriber + NotificationCenter：后台存活卡不借 backgroundPending 清未读，混合通知按 requestId 清', () => {
    const settings = new SettingsStore(electronState.dir);
    const nc = new NotificationCenter(settings);
    const bus = createDomainEventBus();
    let openInteractions: Array<{ kind: 'permission' | 'ask_user'; requestId: string; background?: boolean; blocking?: boolean; persistence?: 'turn' | 'session' }> = [];
    const port: DesktopShellPort = {
      send: () => undefined,
      listMetasForBroadcast: () => [],
      listOpenInteractions: () => openInteractions,
      listQuestionNotificationRequestIds: () =>
        nc.list().filter((it) => it.kind === 'question' && !it.read).map((it) => it.requestId ?? ''),
      listCronTasks: () => [],
      listCronRuns: () => [],
      refreshTrayMenu: () => undefined,
      syncPetStatus: () => undefined,
      markNotificationReadForRequest: (sessionId, requestId) => {
        nc.markReadForRequest(sessionId, requestId);
      },
      markNotificationReadForKind: (sessionId, kind) => {
        nc.markReadForKind(sessionId, kind);
      },
      markNotificationReadForSession: (sessionId) => {
        nc.markReadForSession(sessionId);
      },
    };
    const off = attachDesktopShellSubscriber(bus, port);
    try {
      nc.record({ kind: 'question', title: '后台', body: 'bg', sessionId: 'notify-session', requestId: BG_REQUEST_ID });
      nc.record({ kind: 'question', title: '前台', body: 'fg', sessionId: 'notify-session', requestId: FG_REQUEST_ID });
      openInteractions = [
        { kind: 'ask_user', requestId: BG_REQUEST_ID, background: true, blocking: false, persistence: 'session' },
      ];
      bus.emit({
        type: 'session.eventsBatch',
        batch: [
          {
            sessionId: 'notify-session',
            lane: 'session',
            producerEpoch: 1,
            seq: 1,
            ts: 1,
            event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true },
          },
        ],
      });
      const afterTurn = nc.list();
      expect(afterTurn.find((it) => it.requestId === BG_REQUEST_ID)?.read, '后台存活卡未读必须保留').toBe(false);
      expect(afterTurn.find((it) => it.requestId === FG_REQUEST_ID)?.read, '已无存活的前台卡按 requestId 清').toBe(true);

      bus.emit({
        type: 'session.eventsBatch',
        batch: [
          {
            sessionId: 'notify-session',
            lane: 'session',
            producerEpoch: 1,
            seq: 2,
            ts: 2,
            event: { type: 'permission.resolved', requestId: BG_REQUEST_ID, optionId: 'yes' },
          },
        ],
      });
      expect(nc.list().find((it) => it.requestId === BG_REQUEST_ID)?.read).toBe(true);

      // 反例：没有存活交互时，即使 backgroundPending=true 也必须清空整类 question。
      openInteractions = [];
      nc.record({ kind: 'question', title: '残留', body: 'x', sessionId: 'notify-session', requestId: 'leftover' });
      bus.emit({
        type: 'session.eventsBatch',
        batch: [
          {
            sessionId: 'notify-session',
            lane: 'session',
            producerEpoch: 1,
            seq: 3,
            ts: 3,
            event: { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', backgroundPending: true },
          },
        ],
      });
      expect(nc.list().find((it) => it.requestId === 'leftover')?.read).toBe(true);
    } finally {
      off();
    }
  });
});

describe('P1.6 restart / handover：无活适配器 / 无权威 pending 时历史恢复诚实取消', () => {
  it('冷启动 restart 走真实 reconcilePersistedMessages，handover 走 recoverInterruptedMessages；都收口为取消哨兵且不留可点假卡', async () => {
    const sid = 'parity-kimi-qbg-crash';
    const crash = assertThreeEndProjectionParity('kimi', 'qbg-crash', crashedOpenInteractionEvents());
    expect(crash.mainPendingRequestIds.sort()).toEqual([BG_REQUEST_ID, FG_REQUEST_ID].sort());

    // 两条恢复路径都按**生产入口**跑，而不是只测共享纯函数：
    //  · restart：冷加载走 `SessionManager` → `reconcileLoadedMessages` →
    //    `reconcilePersistedMessages`（内部再按 restart 语义调 recoverInterruptedMessages）；
    //  · handover：fork / 切引擎派生直接 `recoverInterruptedMessages({ mode: 'handover' })`。
    const recoveredByMode = {
      restart: reconcilePersistedMessages(crash.mainMessages),
      handover: recoverInterruptedMessages(crash.mainMessages, { mode: 'handover' }),
    } as const;

    for (const [mode, recovered] of Object.entries(recoveredByMode)) {
      expect(recovered, `${mode}: 必须由恢复入口改写，而不是原样返回`).not.toBe(crash.mainMessages);
      for (const requestId of [BG_REQUEST_ID, FG_REQUEST_ID]) {
        const card = decisionMessage(recovered, requestId);
        expect(card?.answeredOptionId, `${mode}:${requestId}`).toBe(CANCELLED_INTERACTION_OPTION_ID);
        expect(card?.resolvedAt, `${mode}: 诚实取消不伪造作答时刻`).toBeUndefined();
      }
      expect(
        recovered.filter(
          (m) => (m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined,
        ),
      ).toEqual([]);

      seedDesktopMessages(sid, recovered);
      const sheet = await renderSheet(sid);
      try {
        expect(sheet.host.textContent).toBe('');
        expect(sheet.host.querySelector('button')).toBeNull();
      } finally {
        await sheet.close();
      }

      const host = makeCanSuspendHost(() => recovered);
      expect(host.lifecycle.canSuspendAdapter(host.session), `${mode}: 取消后必须可挂起`).toBe(true);
    }
  });
});
