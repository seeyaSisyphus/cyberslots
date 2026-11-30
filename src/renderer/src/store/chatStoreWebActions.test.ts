// @vitest-environment jsdom
/**
 * chatStoreWebActions 单测：
 * 1. 回合运行中 / awaiting / sending / dispatching / 已有队列 时发送批注（单条、清单批量、外部截图）
 *    一律走 enqueueTo + 排队 toast，不裸调 sendPromptTo；
 * 2. 已归档会话阻止发送/排队，弹 error toast，并完整保留批注清单；
 * 3. 空闲发送以 text='' + selections(AnnotationSelection[]) + attachments 发送，不泄露 thumbDataUrl；
 * 4. 弹出窗触发隐私确认闸前自动唤回主窗定位会话；collect 事件按 id 幂等去重。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import type { WebAnnotation, WebExternalAnnotationPayload } from '@shared/webBrowser';
import { translate } from '../i18n';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import { useToastStore } from './toastStore';
import { useWebAcceptStore } from './webAcceptStore';

const mockGate = vi.fn(async () => true);
vi.mock('./webSendGateStore', () => ({
  gateWebSend: mockGate,
  scanTextSensitive: () => [],
}));

const { createChatWebActions } = await import('./chatStoreWebActions');

const SID = 's-web-act';

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'claude',
    title: 'Web Test',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  };
}

function makeAnn(overrides: Partial<WebAnnotation> = {}): WebAnnotation {
  return {
    id: 'ann-1',
    url: 'http://127.0.0.1:5173/',
    title: 'Dev App',
    ownership: 'local',
    selector: '#submit-btn',
    componentPath: 'SubmitButton',
    componentSource: 'src/SubmitButton.tsx:10',
    box: { x: 10, y: 20, width: 100, height: 32 },
    viewport: { width: 1280, height: 800, dpr: 2 },
    scroll: { x: 0, y: 40 },
    instruction: '把提交按钮改成品牌金',
    frameStale: false,
    attachmentPath: '/tmp/ann-crop.png',
    thumbDataUrl: 'data:image/png;base64,HUGE_THUMB',
    createdAt: 1,
    ...overrides,
  };
}

function createStoreHarness(initial: Partial<ChatState> = {}) {
  const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
  const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
  const state: Record<string, unknown> = {
    sessions: [makeMeta()],
    settings: { language: 'zh', browser: { envAnnotateConfirm: true } },
    sending: {},
    dispatching: {},
    queues: {},
    webViews: {},
    webAnnotations: {},
    webRecordings: {},
    webDownloads: {},
    webDebugDrawerRequests: {},
    webDownloadDrawerRequests: {},
    webErrorReportRequests: {},
    sendPromptTo,
    enqueueTo,
    setRightPanel: vi.fn(),
    toggleDockFocus: vi.fn(),
    ...initial,
  };
  const set: ChatSetFn = (updater) => {
    const patch = typeof updater === 'function' ? (updater as (s: ChatState) => Partial<ChatState>)(state as unknown as ChatState) : updater;
    Object.assign(state, patch);
  };
  const get: ChatGetFn = () => state as unknown as ChatState;
  const actions = createChatWebActions(set, get);
  Object.assign(state, actions);
  return { actions, state, sendPromptTo, enqueueTo };
}

beforeEach(() => {
  mockGate.mockReset().mockResolvedValue(true);
  useToastStore.setState({ active: null });
  useWebAcceptStore.setState({ batches: {} });
  window.cyberslots = {
    webAnnotateProbe: vi.fn(async () => true),
    webAnnotationClear: vi.fn(async () => undefined),
    webAnnotationRemove: vi.fn(async () => undefined),
    webAnnotationUpdate: vi.fn(async () => undefined),
    webFocusSession: vi.fn(async () => undefined),
  } as unknown as typeof window.cyberslots;
});

afterEach(() => {
  useToastStore.setState({ active: null });
});

describe('chatStoreWebActions 批注投递 / 排队 / 魔法贴', () => {
  it('空闲时发送批注：以 text="" + selections(不含 thumbDataUrl，透传 html/htmlTruncated) + attachments 发送', async () => {
    const ann = makeAnn({
      pastedPaths: ['/tmp/pasted.png'],
      html: '<button id="submit-btn">提交</button>',
      htmlTruncated: true,
    });
    const { actions, sendPromptTo, enqueueTo } = createStoreHarness({
      webAnnotations: { [SID]: [ann] },
    });

    await actions.sendWebAnnotations(SID);
    expect(enqueueTo).not.toHaveBeenCalled();
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
    const [sid, text, attachments, enginePrefix, selections] = sendPromptTo.mock.calls[0]! as unknown[];
    expect(sid).toBe(SID);
    expect(text).toBe('');
    expect(attachments).toEqual(['/tmp/ann-crop.png', '/tmp/pasted.png']);
    expect(enginePrefix).toBeUndefined();
    expect(selections).toHaveLength(1);
    const sel = (selections as Array<Record<string, unknown>>)[0]!;
    expect(sel).toMatchObject({
      id: 'ann-1',
      kind: 'annotation',
      instruction: '把提交按钮改成品牌金',
      selector: '#submit-btn',
      title: 'Dev App',
      ownership: 'local',
      html: '<button id="submit-btn">提交</button>',
      htmlTruncated: true,
      attachmentPath: '/tmp/ann-crop.png',
      attachmentPaths: ['/tmp/ann-crop.png', '/tmp/pasted.png'],
    });
    expect('thumbDataUrl' in sel).toBe(false);
    expect(window.cyberslots.webAnnotationClear).toHaveBeenCalledWith(SID, ['ann-1']);
  });

  it('回合进行中（running/awaiting/sending/dispatching/队列非空）发送批注 → 自动入队并弹提示', async () => {
    const busyStates: Array<Partial<ChatState>> = [
      { sessions: [makeMeta({ status: 'running' })] },
      { sessions: [makeMeta({ status: 'awaiting' })] },
      { sending: { [SID]: true } },
      { dispatching: { [SID]: true } },
      { undoing: { [SID]: true } },
      { queues: { [SID]: [{ id: 'q0', text: 'first' }] } },
    ];

    for (const busyPatch of busyStates) {
      useToastStore.setState({ active: null });
      const { actions, sendPromptTo, enqueueTo } = createStoreHarness({
        ...busyPatch,
        webAnnotations: { [SID]: [makeAnn()] },
      });
      await actions.sendWebAnnotations(SID);
      expect(sendPromptTo).not.toHaveBeenCalled();
      expect(enqueueTo).toHaveBeenCalledTimes(1);
      expect(enqueueTo.mock.calls[0]![1]).toBe('');
      expect(enqueueTo.mock.calls[0]![3]).toHaveLength(1);
      expect(useToastStore.getState().active?.message).toBe(translate('webAnnQueued'));
    }

    // 单条 send 与外部窗口批注在忙碌时同样走入队
    const hSingle = createStoreHarness({ sessions: [makeMeta({ status: 'running' })] });
    hSingle.actions.onWebAnnotationEvent({ sessionId: SID, action: 'send', annotation: makeAnn() });
    await new Promise((r) => setTimeout(r, 10));
    expect(hSingle.sendPromptTo).not.toHaveBeenCalled();
    expect(hSingle.enqueueTo).toHaveBeenCalledTimes(1);

    const hExt = createStoreHarness({ dispatching: { [SID]: true } });
    const extPayload: WebExternalAnnotationPayload = {
      windowTitle: 'Chrome - Demo',
      width: 1200,
      height: 800,
      fullShotPath: '/tmp/full.png',
      items: [{ instruction: '修正标题', box: { x: 10, y: 10, width: 100, height: 40 }, attachmentPath: '/tmp/e1.png' }],
    };
    const ok = await hExt.actions.sendExternalAnnotation(SID, extPayload);
    expect(ok).toBe(true);
    expect(hExt.sendPromptTo).not.toHaveBeenCalled();
    expect(hExt.enqueueTo).toHaveBeenCalledTimes(1);
    expect((hExt.enqueueTo.mock.calls[0]![3] as Array<Record<string, unknown>>)[0]).toMatchObject({
      kind: 'annotation',
      windowTitle: 'Chrome - Demo',
      ownership: 'external',
    });
  });

  it('已归档会话阻止发送且保留批注清单，弹出窗环境确认自动唤回主窗', async () => {
    const annEnv = makeAnn({ id: 'ann-env', ownership: 'env', url: 'https://staging.example.com' });
    const archivedHarness = createStoreHarness({
      sessions: [makeMeta({ archived: true })],
      webAnnotations: { [SID]: [annEnv] },
    });
    await archivedHarness.actions.sendWebAnnotations(SID);
    expect(archivedHarness.sendPromptTo).not.toHaveBeenCalled();
    expect(archivedHarness.enqueueTo).not.toHaveBeenCalled();
    expect(archivedHarness.state.webAnnotations).toEqual({ [SID]: [annEnv] });
    expect(useToastStore.getState().active?.kind).toBe('error');

    // 弹出态 env 站点送审先调 webFocusSession
    const poppedHarness = createStoreHarness({
      webViews: { [SID]: { popped: true } as never },
      webAnnotations: { [SID]: [annEnv] },
    });
    await poppedHarness.actions.sendWebAnnotations(SID);
    expect(window.cyberslots.webFocusSession).toHaveBeenCalledWith(SID);
  });

  it('collect 事件由 webAnnotationsSync 唯一写入（onWebAnnotationEvent 不再双写，防清空后复活）', () => {
    const { actions, state } = createStoreHarness();
    const ann = makeAnn({ id: 'ann-dup' });
    actions.syncWebAnnotations(SID, [ann]);
    actions.syncWebAnnotations(SID, []);
    // 迟到的 collect 事件不得复活已清空清单
    actions.onWebAnnotationEvent({ sessionId: SID, action: 'collect', annotation: ann });
    expect((state.webAnnotations as Record<string, WebAnnotation[]>)[SID]).toEqual([]);
  });

  it('sendWebAnnotations：防重入双发、本地为空兜底拉快照、探活期新增批注不被误清、异步归档保留清单', async () => {
    // 1. 兜底快照：主窗本地清单为空时从主进程快照拉取发送
    const snapAnn = makeAnn({ id: 'ann-snap' });
    window.cyberslots.webAnnotationsSnapshot = vi.fn(async () => [snapAnn]);
    const hSnap = createStoreHarness();
    await hSnap.actions.sendWebAnnotations(SID);
    expect(hSnap.sendPromptTo).toHaveBeenCalledTimes(1);
    expect(window.cyberslots.webAnnotationClear).toHaveBeenCalledWith(SID, ['ann-snap']);

    // 2. 防重入 + 精确移除已发 id（保留异步探活期间新收集的批注）
    let resolveProbe!: (v: boolean) => void;
    window.cyberslots.webAnnotateProbe = vi.fn(() => new Promise<boolean>((r) => { resolveProbe = r; }));
    const a1 = makeAnn({ id: 'a-old', attachmentPath: undefined, pastedPaths: ['/tmp/only-paste.png'] });
    const aNew = makeAnn({ id: 'a-new', instruction: '探活期间新加的' });
    const hRace = createStoreHarness({ webAnnotations: { [SID]: [a1] } });
    const p1 = hRace.actions.sendWebAnnotations(SID);
    const p2 = hRace.actions.sendWebAnnotations(SID); // 重入调用应被吞掉
    // 异步探活期间收到新批注
    hRace.actions.syncWebAnnotations(SID, [a1, aNew]);
    resolveProbe(true);
    await Promise.all([p1, p2]);
    expect(hRace.sendPromptTo).toHaveBeenCalledTimes(1);
    // 无裁图但有 1 张粘贴图时，attachmentPath 回退到 pastedPaths[0]
    const sentSels = hRace.sendPromptTo.mock.calls[0]![4] as Array<Record<string, unknown>>;
    expect(sentSels[0]!.attachmentPath).toBe('/tmp/only-paste.png');
    // 仅清理已发的 a-old，保留探活窗口内新加的 a-new
    expect((hRace.state.webAnnotations as Record<string, WebAnnotation[]>)[SID]).toEqual([aNew]);
    expect(window.cyberslots.webAnnotationClear).toHaveBeenCalledWith(SID, ['a-old']);

    // 3. 异步探活期间会话被归档 → deliverOrQueuePrompt 返回 blocked，不误清清单
    let resolveProbeArch!: (v: boolean) => void;
    window.cyberslots.webAnnotateProbe = vi.fn(() => new Promise<boolean>((r) => { resolveProbeArch = r; }));
    const aKeep = makeAnn({ id: 'a-keep' });
    const hArch = createStoreHarness({ webAnnotations: { [SID]: [aKeep] } });
    const pArch = hArch.actions.sendWebAnnotations(SID);
    (hArch.state.sessions as SessionMeta[])[0] = makeMeta({ archived: true });
    resolveProbeArch(true);
    await pArch;
    expect(hArch.sendPromptTo).not.toHaveBeenCalled();
    expect((hArch.state.webAnnotations as Record<string, WebAnnotation[]>)[SID]).toEqual([aKeep]);
  });

  it('deliverWebRecording(send) 与 sendWebErrorReport 复用统一排队闸（含 dispatching/undoing/队列非空/归档阻止）', async () => {
    // 1. deliverWebRecording('send') 在 dispatching/undoing/队列非空 时一律入队并弹 Toast
    window.cyberslots.webRecordAttach = vi.fn(async () => ({
      steps: [{ id: 'st1', createdAt: 1, action: 'click' as const, selector: '#go', url: 'http://localhost:5173', title: 'App', ownership: 'local' as const }],
      evidence: { from: 0, to: 100, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
    }));
    window.cyberslots.webRecordClear = vi.fn(async () => undefined);

    for (const patch of [
      { dispatching: { [SID]: true } },
      { undoing: { [SID]: true } },
      { queues: { [SID]: [{ id: 'q0', text: 'first' }] } },
    ] as Array<Partial<ChatState>>) {
      useToastStore.setState({ active: null });
      const hRec = createStoreHarness({
        ...patch,
        webRecordings: {
          [SID]: [{ id: 'st1', createdAt: 1, action: 'click', selector: '#go', url: 'http://localhost:5173', title: 'App', ownership: 'local' }],
        },
      });
      await hRec.actions.deliverWebRecording(SID, 'send');
      expect(hRec.sendPromptTo).not.toHaveBeenCalled();
      expect(hRec.enqueueTo).toHaveBeenCalledTimes(1);
      expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));
    }

    // 2. sendWebErrorReport 在 dispatching/队列非空 入队并弹 Toast，在 archived 时提前拦截且不记验收台账
    window.cyberslots.webErrorReport = vi.fn(async () => ({
      url: 'http://localhost:5173',
      title: 'App',
      ownership: 'local' as const,
      viewport: { width: 1280, height: 800 },
      consoleErrors: ['TypeError: x'],
      netErrors: [],
    }));
    useToastStore.setState({ active: null });
    const hErrBusy = createStoreHarness({ dispatching: { [SID]: true } });
    expect(await hErrBusy.actions.sendWebErrorReport(SID)).toBe(true);
    expect(hErrBusy.sendPromptTo).not.toHaveBeenCalled();
    expect(hErrBusy.enqueueTo).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));

    useToastStore.setState({ active: null });
    useWebAcceptStore.setState({ batches: {} });
    const hErrArchived = createStoreHarness({ sessions: [makeMeta({ archived: true })] });
    expect(await hErrArchived.actions.sendWebErrorReport(SID)).toBe(false);
    expect(hErrArchived.sendPromptTo).not.toHaveBeenCalled();
    expect(hErrArchived.enqueueTo).not.toHaveBeenCalled();
    expect(useWebAcceptStore.getState().batches[SID]).toBeUndefined();
    expect(useToastStore.getState().active?.kind).toBe('error');
  });

  it('deliverWebRecording(send)：异步归档或投递/入队失败时保留录制清单且不提前调用 webRecordClear', async () => {
    const recStep = {
      id: 'st-keep',
      createdAt: 1,
      action: 'click' as const,
      selector: '#save',
      url: 'http://localhost:5173',
      title: 'App',
      ownership: 'local' as const,
    };
    let resolveAttach!: (v: { steps: typeof recStep[]; evidence: { from: number; to: number; consoleErrors: number; consoleWarns: number; requests: number; posts: number } }) => void;
    window.cyberslots.webRecordAttach = vi.fn(
      () =>
        new Promise<{ steps: typeof recStep[]; evidence: { from: number; to: number; consoleErrors: number; consoleWarns: number; requests: number; posts: number } }>((r) => {
          resolveAttach = r;
        }),
    ) as unknown as typeof window.cyberslots.webRecordAttach;
    window.cyberslots.webRecordClear = vi.fn(async () => undefined);

    // 1) 异步 attach 期间会话被归档 → deliver 返回 blocked，清单与裁图登记完整保留
    const hArch = createStoreHarness({ webRecordings: { [SID]: [recStep] } });
    const pArch = hArch.actions.deliverWebRecording(SID, 'send');
    (hArch.state.sessions as SessionMeta[])[0] = makeMeta({ archived: true });
    resolveAttach({
      steps: [recStep],
      evidence: { from: 0, to: 100, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
    });
    await pArch;
    expect(hArch.state.webRecordings).toEqual({ [SID]: [recStep] });
    expect(window.cyberslots.webRecordClear).not.toHaveBeenCalled();

    // 2) 入队权威拒绝（enqueueTo 返回 false）或直发抛错 → 同样保留录制且不调 webRecordClear
    window.cyberslots.webRecordAttach = vi.fn(async () => ({
      steps: [recStep],
      evidence: { from: 0, to: 100, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
    }));
    const hQueueFail = createStoreHarness({
      sessions: [makeMeta({ status: 'running' })],
      webRecordings: { [SID]: [recStep] },
      enqueueTo: vi.fn(async () => false) as never,
    });
    await hQueueFail.actions.deliverWebRecording(SID, 'send');
    expect(hQueueFail.state.webRecordings).toEqual({ [SID]: [recStep] });
    expect(window.cyberslots.webRecordClear).not.toHaveBeenCalled();

    const hSendFail = createStoreHarness({
      webRecordings: { [SID]: [recStep] },
      sendPromptTo: vi.fn(async () => {
        throw new Error('send boom');
      }) as never,
    });
    await hSendFail.actions.deliverWebRecording(SID, 'send');
    expect(hSendFail.state.webRecordings).toEqual({ [SID]: [recStep] });
    expect(window.cyberslots.webRecordClear).not.toHaveBeenCalled();

    // 3) 权威受理后才清空清单并调用 webRecordClear(SID, true)
    const callOrder: string[] = [];
    window.cyberslots.webRecordClear = vi.fn(async () => {
      callOrder.push('clear');
    });
    const hOk = createStoreHarness({
      webRecordings: { [SID]: [recStep] },
      sendPromptTo: vi.fn(async () => {
        callOrder.push('send');
      }) as never,
    });
    await hOk.actions.deliverWebRecording(SID, 'send');
    expect(callOrder).toEqual(['send', 'clear']);
    expect(hOk.state.webRecordings).toEqual({ [SID]: [] });
  });

  it('sendWebAnnotations / sendWebErrorReport 在入队失败或直发拒绝时不误清清单、不记验收台账', async () => {
    const ann = makeAnn({ id: 'ann-keep' });
    const hAnnFail = createStoreHarness({
      sessions: [makeMeta({ status: 'running' })],
      webAnnotations: { [SID]: [ann] },
      enqueueTo: vi.fn(async () => false) as never,
    });
    await hAnnFail.actions.sendWebAnnotations(SID);
    expect(hAnnFail.state.webAnnotations).toEqual({ [SID]: [ann] });
    expect(window.cyberslots.webAnnotationClear).not.toHaveBeenCalled();
    expect(useWebAcceptStore.getState().batches[SID]).toBeUndefined();

    window.cyberslots.webErrorReport = vi.fn(async () => ({
      url: 'http://localhost:5173',
      title: 'App',
      ownership: 'local' as const,
      viewport: { width: 1280, height: 800 },
      consoleErrors: ['TypeError: x'],
      netErrors: [],
    }));
    const hErrFail = createStoreHarness({
      sendPromptTo: vi.fn(async () => {
        throw new Error('ipc down');
      }) as never,
    });
    expect(await hErrFail.actions.sendWebErrorReport(SID)).toBe(false);
    expect(useWebAcceptStore.getState().batches[SID]).toBeUndefined();

    // 正向控制：权威受理成功后才登记 useWebAcceptStore 验收批次
    const hAnnOk = createStoreHarness({
      webAnnotations: { [SID]: [ann] },
    });
    await hAnnOk.actions.sendWebAnnotations(SID);
    expect(useWebAcceptStore.getState().batches[SID]).toHaveLength(1);
    expect(useWebAcceptStore.getState().batches[SID]![0]!.kind).toBe('annotations');

    useWebAcceptStore.setState({ batches: {} });
    const hErrOk = createStoreHarness({});
    expect(await hErrOk.actions.sendWebErrorReport(SID)).toBe(true);
    expect(useWebAcceptStore.getState().batches[SID]).toHaveLength(1);
    expect(useWebAcceptStore.getState().batches[SID]![0]!.kind).toBe('errorReport');
  });

  it('deliverWebRecording：webRecordClear 失败/超时不静默清空清单并显式告警重同步，且同会话并发调用防重入', async () => {
    const recStep = {
      id: 'st-clear-fail',
      createdAt: 1,
      action: 'click' as const,
      selector: '#go',
      url: 'http://localhost:5173',
      title: 'App',
      ownership: 'local' as const,
    };
    window.cyberslots.webRecordAttach = vi.fn(async () => ({
      steps: [recStep],
      evidence: { from: 0, to: 100, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
    }));

    // 1) webRecordClear 拒绝 → 显式 warn Toast 并从 webRecordSnapshot 回拉权威状态，不静默清空
    window.cyberslots.webRecordClear = vi.fn(async () => {
      throw new Error('cdp clear failed');
    });
    window.cyberslots.webRecordSnapshot = vi.fn(async () => ({
      sessionId: SID,
      tabId: 't1',
      steps: [recStep],
      active: false,
      paused: false,
      startedAt: 1,
    })) as unknown as typeof window.cyberslots.webRecordSnapshot;
    const hReject = createStoreHarness({ webRecordings: { [SID]: [recStep] } });
    await hReject.actions.deliverWebRecording(SID, 'send');
    expect(hReject.state.webRecordings).toEqual({ [SID]: [recStep] });
    expect(useToastStore.getState().active?.kind).toBe('warn');
    expect(window.cyberslots.webRecordSnapshot).toHaveBeenCalledWith(SID);

    // 2) webRecordClear 超时 (>1200ms) → 同样显式 warn Toast 且不静默清零
    vi.useFakeTimers();
    try {
      useToastStore.setState({ active: null });
      window.cyberslots.webRecordClear = vi.fn(() => new Promise<void>(() => undefined));
      window.cyberslots.webRecordSnapshot = vi.fn(async () => ({
        sessionId: SID,
        tabId: 't1',
        steps: [recStep],
        active: false,
        paused: false,
        startedAt: 1,
      })) as unknown as typeof window.cyberslots.webRecordSnapshot;
      const hTimeout = createStoreHarness({ webRecordings: { [SID]: [recStep] } });
      const pTimeout = hTimeout.actions.deliverWebRecording(SID, 'send');
      await vi.advanceTimersByTimeAsync(1300);
      await pTimeout;
      expect(hTimeout.state.webRecordings).toEqual({ [SID]: [recStep] });
      expect(useToastStore.getState().active?.kind).toBe('warn');
    } finally {
      vi.useRealTimers();
    }

    // 3) 重入守卫：首次交付在途时二次并发调用被忽略
    let resolveAttach!: () => void;
    window.cyberslots.webRecordAttach = vi.fn(
      () =>
        new Promise<{ steps: typeof recStep[]; evidence: { from: number; to: number; consoleErrors: number; consoleWarns: number; requests: number; posts: number } }>((r) => {
          resolveAttach = () =>
            r({
              steps: [recStep],
              evidence: { from: 0, to: 100, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
            });
        }),
    ) as unknown as typeof window.cyberslots.webRecordAttach;
    window.cyberslots.webRecordClear = vi.fn(async () => undefined);
    const hReentry = createStoreHarness({ webRecordings: { [SID]: [recStep] } });
    const p1 = hReentry.actions.deliverWebRecording(SID, 'send');
    const p2 = hReentry.actions.deliverWebRecording(SID, 'send');
    resolveAttach();
    await Promise.all([p1, p2]);
    expect(hReentry.sendPromptTo).toHaveBeenCalledTimes(1);
  });
});
