// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { MAX_MARK_READ_BATCH } from '@shared/ipc';
import { useChatStore } from './chatStore';
import {
  cleanupSessionRuntime,
  estimateMessagesBytes,
  getResidentHistoryStats,
  historyTouchedAt,
  isHistoryPinned,
  pinnedHistories,
  pinHistoryRef,
  resetQueueDispatchForTest,
  unpinHistoryRef,
  WARM_UP_DELAY,
} from './chatStoreRuntime';
import { useToastStore } from './toastStore';
import { useRaceStore } from './raceStore';

const makeMeta = (id: string, over: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'claude',
  title: id,
  cwd: '',
  chatMode: 'chat',
  modelId: 'm0',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 100,
  updatedAt: 200,
  pinned: false,
  ...over,
});

const makeUi = (messages: UnifiedMessage[]) => ({
  hydrated: true,
  messages,
  models: { current: 'm0', available: ['m0'] },
  modes: { current: 'default' as const, available: ['default' as const], planMode: false },
  commands: [],
  lastActivityAt: 0,
});

const makeTextMsg = (id: string, text: string): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId: 1,
  text,
  streaming: false,
  createdAt: 100,
});

describe('chatStore MissionControl runtime, explicit addressing, unread & quick zoom', () => {
  let sessionCompact: ReturnType<typeof vi.fn>;
  let sessionGoalControl: ReturnType<typeof vi.fn>;
  let sessionMarkRead: ReturnType<typeof vi.fn>;
  let sessionMarkReadBatch: ReturnType<typeof vi.fn>;
  let sessionWarmUp: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    useToastStore.setState({ active: null });
    useRaceStore.setState({ races: {}, activeRaceId: null, setupOpen: false, tuneOpen: false });

    sessionCompact = vi.fn(async () => undefined);
    sessionGoalControl = vi.fn(async () => undefined);
    sessionMarkRead = vi.fn(async () => undefined);
    sessionMarkReadBatch = vi.fn(async () => undefined);
    sessionWarmUp = vi.fn(async () => undefined);

    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionCompact,
      sessionGoalControl,
      sessionMarkRead,
      sessionMarkReadBatch,
      sessionWarmUp,
      sessionMessagesGet: vi.fn(async () => []),
      sessionShadowRefusal: vi.fn(async () => null),
    };

    useChatStore.setState({
      sessions: [],
      ui: {},
      activeSessionId: null,
      homeView: 'dashboard',
      missionZoomSessionId: null,
      settings: { language: 'zh' } as never,
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      queues: {},
    });
  });

  afterEach(() => {
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    useToastStore.setState({ active: null });
    vi.useRealTimers();
  });

  it('caches estimateMessagesBytes by array reference in WeakMap (O(1) repeat scans)', () => {
    let textReads = 0;
    const msg = {
      kind: 'text',
      id: 'm1',
      turnId: 1,
      streaming: false,
      createdAt: 0,
      get text() {
        textReads += 1;
        return 'hello';
      },
    } as unknown as UnifiedMessage;

    const arr = [msg];
    const first = estimateMessagesBytes(arr);
    // 128 基线 + 32 sampleUnknownMessageFieldBytes 根对象开销 + 5*2 UTF-16 正文
    expect(first).toBe(160 + 10);
    expect(textReads).toBeGreaterThan(0);
    const readsAfterFirst = textReads;

    expect(estimateMessagesBytes(arr)).toBe(first);
    expect(estimateMessagesBytes(arr)).toBe(first);
    expect(textReads).toBe(readsAfterFirst);

    // 新数组引用不复用旧缓存，重新计量。
    const arr2 = [msg];
    expect(estimateMessagesBytes(arr2)).toBe(first);
    expect(textReads).toBeGreaterThan(readsAfterFirst);
  });

  it('tracks pinHistoryRef counts accurately and clears all refs on session cleanup', () => {
    expect(isHistoryPinned('s1')).toBe(false);
    expect(unpinHistoryRef('s1')).toBe(false);

    expect(pinHistoryRef('s1')).toBe(1);
    expect(pinHistoryRef('s1')).toBe(2);
    expect(isHistoryPinned('s1')).toBe(true);

    expect(unpinHistoryRef('s1')).toBe(false);
    expect(isHistoryPinned('s1')).toBe(true);

    expect(unpinHistoryRef('s1')).toBe(true);
    expect(isHistoryPinned('s1')).toBe(false);
    expect(unpinHistoryRef('s1')).toBe(false);

    // cleanupSessionRuntime 一次清零残留的多重引用。
    pinHistoryRef('s-del');
    pinHistoryRef('s-del');
    cleanupSessionRuntime('s-del');
    expect(isHistoryPinned('s-del')).toBe(false);
  });

  it('computes getResidentHistoryStats across pinned, active, idle evictable, and empty sessions', () => {
    const mPinned = makeTextMsg('m1', 'a'.repeat(100)); // 160 + 200 = 360
    const mIdle = makeTextMsg('m2', 'b'.repeat(50)); // 160 + 100 = 260
    const mActive = makeTextMsg('m3', 'c'.repeat(25)); // 160 + 50 = 210

    pinHistoryRef('s-pinned');
    useChatStore.setState({
      activeSessionId: 's-active',
      sessions: [makeMeta('s-pinned'), makeMeta('s-idle'), makeMeta('s-active'), makeMeta('s-empty')],
      ui: {
        's-pinned': makeUi([mPinned]),
        's-idle': makeUi([mIdle]),
        's-active': makeUi([mActive]),
        's-empty': makeUi([]),
      },
    });

    const stats = getResidentHistoryStats(useChatStore.getState);
    expect(stats).toEqual({
      totalCount: 3,
      pinnedCount: 1,
      evictableCount: 1,
      totalBytes: 360 + 260 + 210,
      pinnedBytes: 360,
      evictableBytes: 260,
    });
  });

  it('addresses explicit sessionId in compactSession and controlGoal when activeSessionId is null', async () => {
    useChatStore.setState({
      activeSessionId: null,
      sessions: [
        makeMeta('s-ok', { capabilities: { compact: true, goal: false, steer: false, fork: false } }),
        makeMeta('s-no-compact', { capabilities: { compact: false, goal: false, steer: false, fork: false } }),
      ],
    });

    // 无 activeSessionId 且未传 sessionId -> 安全空转。
    await useChatStore.getState().compactSession();
    await useChatStore.getState().controlGoal('pause');
    expect(sessionCompact).not.toHaveBeenCalled();
    expect(sessionGoalControl).not.toHaveBeenCalled();

    // 显式传 sessionId 命中对应会话能力门控与 IPC。
    await useChatStore.getState().compactSession('s-no-compact');
    expect(sessionCompact).not.toHaveBeenCalled();
    expect(useToastStore.getState().active?.message).toContain('不支持上下文压缩');

    useToastStore.setState({ active: null });
    await useChatStore.getState().compactSession('s-ok');
    expect(sessionCompact).toHaveBeenCalledWith('s-ok');

    await useChatStore.getState().controlGoal('resume', 's-ok');
    expect(sessionGoalControl).toHaveBeenCalledWith('s-ok', 'resume');

    sessionGoalControl.mockRejectedValueOnce(new Error('goal err'));
    await useChatStore.getState().controlGoal('clear', 's-ok');
    expect(useToastStore.getState().active?.message).toContain('goal err');
  });

  it('supports markSessionRead({ keepInterrupted }) and single-set deduped markSessionsRead with batch/fallback', async () => {
    const interruptedInfo = { interruptedAt: 999, reason: 'user' } as never;
    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true, interrupted: interruptedInfo, updatedAt: 111 }),
        makeMeta('s2', { unread: true, updatedAt: 222 }),
        makeMeta('s3', { unread: true, interrupted: interruptedInfo, updatedAt: 333 }),
      ],
    });

    // keepInterrupted=true：透传 opts 且本地只清 unread，保留 interrupted。
    await useChatStore.getState().markSessionRead('s1', { keepInterrupted: true });
    expect(sessionMarkRead).toHaveBeenCalledWith('s1', { keepInterrupted: true });
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.unread).toBe(false);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.interrupted).toEqual(interruptedInfo);

    // 默认 markSessionRead：不额外传 undefined 参数且清除 interrupted。
    await useChatStore.getState().markSessionRead('s3');
    expect(sessionMarkRead).toHaveBeenLastCalledWith('s3');
    expect(useChatStore.getState().sessions.find((m) => m.id === 's3')?.unread).toBe(false);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's3')?.interrupted).toBeUndefined();

    // 重置未读态并测试 markSessionsRead 批处理 + 单次 set() + 保留 interrupted & updatedAt。
    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true, interrupted: interruptedInfo, updatedAt: 111 }),
        makeMeta('s2', { unread: true, updatedAt: 222 }),
        makeMeta('s3', { unread: false, updatedAt: 333 }),
      ],
    });
    let notifyCount = 0;
    const unsub = useChatStore.subscribe(() => {
      notifyCount += 1;
    });
    await useChatStore.getState().markSessionsRead(['s1', '', 's1', 's2']);
    unsub();

    expect(sessionMarkReadBatch).toHaveBeenCalledTimes(1);
    expect(sessionMarkReadBatch).toHaveBeenCalledWith(['s1', 's2'], { keepInterrupted: true });
    expect(notifyCount).toBe(1);
    const afterBatch = useChatStore.getState().sessions;
    expect(afterBatch.find((m) => m.id === 's1')).toMatchObject({
      unread: false,
      interrupted: interruptedInfo,
      updatedAt: 111,
    });
    expect(afterBatch.find((m) => m.id === 's2')).toMatchObject({ unread: false, updatedAt: 222 });

    // 空输入不发 IPC。
    await useChatStore.getState().markSessionsRead(['']);
    expect(sessionMarkReadBatch).toHaveBeenCalledTimes(1);

    // 当 bridge 无 sessionMarkReadBatch 时回退到逐条 sessionMarkRead({ keepInterrupted: true })。
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMarkRead,
    };
    sessionMarkRead.mockClear();
    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true, interrupted: interruptedInfo, updatedAt: 111 }),
        makeMeta('s2', { unread: true, updatedAt: 222 }),
      ],
    });
    await useChatStore.getState().markSessionsRead(['s1', 's2', 's1']);
    expect(sessionMarkRead).toHaveBeenCalledTimes(2);
    expect(sessionMarkRead).toHaveBeenCalledWith('s1', { keepInterrupted: true });
    expect(sessionMarkRead).toHaveBeenCalledWith('s2', { keepInterrupted: true });
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.interrupted).toEqual(interruptedInfo);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.unread).toBe(false);
  });

  it('clears missionZoomSessionId on closeNavigationOverlays and view/session transitions, and debounces warmUpSessionDebounced', async () => {
    useChatStore.setState({ sessions: [makeMeta('s1'), makeMeta('s2')] });

    useChatStore.getState().setMissionZoomSessionId('s1');
    expect(useChatStore.getState().missionZoomSessionId).toBe('s1');

    useChatStore.getState().closeNavigationOverlays();
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    // selectSession / openSettings / openNewSession / openDashboard 均清掉 Quick Zoom。
    useChatStore.getState().setMissionZoomSessionId('s1');
    useChatStore.getState().selectSession('s2');
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    useChatStore.getState().setMissionZoomSessionId('s1');
    useChatStore.getState().openSettings();
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    useChatStore.getState().setMissionZoomSessionId('s1');
    useChatStore.getState().openNewSession();
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    useChatStore.getState().setMissionZoomSessionId('s1');
    useChatStore.getState().openDashboard();
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    // warmUpSessionDebounced：activeSessionId=null 时也能防抖预热，且后一次覆盖前一次（单例防抖）。
    useChatStore.setState({ activeSessionId: null });
    sessionWarmUp.mockClear();
    useChatStore.getState().warmUpSessionDebounced('s1');
    await vi.advanceTimersByTimeAsync(WARM_UP_DELAY - 100);
    expect(sessionWarmUp).not.toHaveBeenCalled();

    useChatStore.getState().warmUpSessionDebounced('s2');
    await vi.advanceTimersByTimeAsync(WARM_UP_DELAY - 100);
    expect(sessionWarmUp).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(sessionWarmUp).toHaveBeenCalledTimes(1);
    expect(sessionWarmUp).toHaveBeenCalledWith('s2');
  });

  it('isolates mission warmup timer from selectSession, cancels cleanly, and guards markRead IPC errors (O3/O4)', async () => {
    vi.useFakeTimers();
    const sessionWarmUp = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window as unknown as { cyberslots: Record<string, unknown> }).cyberslots,
      sessionWarmUp,
      sessionMessagesGet: vi.fn(async () => []),
      sessionMarkRead,
      sessionMarkReadBatch,
    };

    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true, interrupted: { at: 100 } }),
        makeMeta('s2', { unread: true }),
      ],
      ui: {
        s1: makeUi([]),
        s2: makeUi([]),
      },
      activeSessionId: null,
    });

    // O3: active selectSession 的预热计时器不会被 warmUpSessionDebounced 覆盖；且 selectSession 正常标已读
    useChatStore.getState().selectSession('s1');
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')).toMatchObject({
      unread: false,
      interrupted: undefined,
    });
    await vi.advanceTimersByTimeAsync(WARM_UP_DELAY - 100);
    useChatStore.getState().warmUpSessionDebounced('s2');
    await vi.advanceTimersByTimeAsync(100);
    expect(sessionWarmUp).toHaveBeenCalledWith('s1');

    // cancelWarmUpSessionDebounced 取消挂起的 s2 预热
    useChatStore.getState().cancelWarmUpSessionDebounced('s2');
    await vi.advanceTimersByTimeAsync(WARM_UP_DELAY);
    expect(sessionWarmUp).not.toHaveBeenCalledWith('s2');

    // O4: IPC 失败时捕获异常（不触发未捕获 Rejection），且 selectSession / markSessionRead / markSessionsRead 均不乐观清除未读/打断状态
    sessionMarkRead.mockReset();
    sessionMarkRead.mockRejectedValueOnce(new Error('ipc selectSession markRead failed'));
    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true, interrupted: { at: 200 } }),
        makeMeta('s2', { unread: true }),
      ],
    });
    useChatStore.getState().selectSession('s1');
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')).toMatchObject({
      unread: true,
      interrupted: { at: 200 },
    });

    sessionMarkRead.mockReset();
    sessionMarkRead.mockRejectedValueOnce(new Error('ipc markRead failed'));
    sessionMarkReadBatch.mockReset();
    sessionMarkReadBatch.mockRejectedValueOnce(new Error('ipc markReadBatch failed'));
    useChatStore.setState({
      sessions: [
        makeMeta('s1', { unread: true }),
        makeMeta('s2', { unread: true }),
      ],
    });
    await expect(useChatStore.getState().markSessionRead('s1')).resolves.toBeUndefined();
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.unread).toBe(true);

    await expect(useChatStore.getState().markSessionsRead(['s1', 's2'])).resolves.toBeUndefined();
    expect(useChatStore.getState().sessions.find((m) => m.id === 's1')?.unread).toBe(true);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's2')?.unread).toBe(true);
    vi.useRealTimers();
  });

  it('chunks markSessionsRead beyond MAX_MARK_READ_BATCH and reconciles strictly from applied ids', async () => {
    const total = MAX_MARK_READ_BATCH + 25;
    const allMetas = Array.from({ length: total }, (_, i) => makeMeta(`s-${i}`, { unread: true }));
    const allIds = allMetas.map((m) => m.id);
    sessionMarkReadBatch.mockReset();
    sessionMarkReadBatch.mockImplementation(async (chunk: string[]) => chunk);
    useChatStore.setState({ sessions: allMetas });

    await useChatStore.getState().markSessionsRead(allIds);

    expect(sessionMarkReadBatch).toHaveBeenCalledTimes(2);
    expect(sessionMarkReadBatch.mock.calls[0]![0]).toHaveLength(MAX_MARK_READ_BATCH);
    expect(sessionMarkReadBatch.mock.calls[1]![0]).toHaveLength(25);
    expect(useChatStore.getState().sessions.every((m) => m.unread === false)).toBe(true);

    // 若主进程实际只处理了部分 id（例如截断返回），渲染层仅同步回执内的 id
    sessionMarkReadBatch.mockReset();
    sessionMarkReadBatch.mockResolvedValueOnce(['s-0']);
    useChatStore.setState({
      sessions: [makeMeta('s-0', { unread: true }), makeMeta('s-1', { unread: true })],
    });
    await useChatStore.getState().markSessionsRead(['s-0', 's-1']);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's-0')?.unread).toBe(false);
    expect(useChatStore.getState().sessions.find((m) => m.id === 's-1')?.unread).toBe(true);
  });
});
