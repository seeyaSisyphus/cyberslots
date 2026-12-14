// @vitest-environment jsdom
/**
 * 对抗单测：WebBrowser 子浮层/抽屉全状态纯内存保活、epoch/tabId 隔离、写代次三游标、
 * 迟到快照代次拦截与在途粘贴（卸载续存 / 取消作废）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type {
  WebConsoleEntry,
  WebDebugEvent,
  WebDebugSnapshot,
  WebErrorReport,
  WebNetworkEntry,
  WebRecordingStep,
  WebWriteAck,
} from '@shared/webBrowser';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import {
  allocateWebWriteGen,
  deleteWebTabMemory,
  getOrCreateWebTabMemory,
  isSessionMemoryDeleted,
  peekSessionMemory,
  peekWebTabCoord,
  peekWebTabMemory,
  pruneStaleWebEpochs,
  recordSettledWebWriteGen,
  resetAllRightPanelMemoryForTest,
} from '../store/rightPanelMemoryStore';
import WebBrowserPanel from './WebBrowserPanel';
import WebDebugDrawer from './WebDebugDrawer';
import WebDownloadDrawer from './WebDownloadDrawer';
import WebErrorReportReview from './WebErrorReportReview';
import WebRecordingReview from './WebRecordingReview';

const SA = 's-web-a';
const SB = 's-web-b';
const roots: Root[] = [];

function makeMeta(id: string): SessionMeta {
  return {
    engine: 'claude',
    id,
    title: id,
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
}

function setReactValue(el: HTMLInputElement | HTMLTextAreaElement, val: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeFakeImagePasteEvent(): ClipboardEvent {
  const file = new File(['png-bytes'], 'snap.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
  });
  const clipboardData = {
    items: [
      {
        kind: 'file',
        type: 'image/png',
        getAsFile: () => file,
      },
    ],
  } as unknown as DataTransfer;
  const ev = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
  Object.defineProperty(ev, 'clipboardData', { value: clipboardData });
  return ev;
}

async function flushUi(ms = 0): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('WebBrowser 栈纯内存保活、竞态代次与在途粘贴对抗测试', () => {
  const initial = useChatStore.getState();
  const origWin = window.cyberslots;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;

  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    resetUiPreferenceStoreForTest();
    localStorage.clear();
    sessionStorage.clear();
    URL.createObjectURL = vi.fn(() => 'blob:mock-preview');
    URL.revokeObjectURL = vi.fn();
    useChatStore.setState({
      settings: { language: 'zh', browser: { envAnnotateConfirm: false } } as unknown as AppSettings,
      sessions: [makeMeta(SA), makeMeta(SB)],
      activeSessionId: SA,
      webViews: {
        [SA]: { status: 'ready', epoch: 1, activeTabId: 't1', ownership: 'local', url: 'http://localhost:3000/app', title: 'App', tabs: [] } as never,
        [SB]: { status: 'ready', epoch: 2, activeTabId: 'tb', ownership: 'local', url: 'http://localhost:4000/b', title: 'B', tabs: [] } as never,
      },
      webRecordings: {},
      webDownloads: {},
    });
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    resetUiPreferenceStoreForTest();
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    window.cyberslots = origWin;
    useChatStore.setState({
      settings: initial.settings,
      sessions: initial.sessions,
      activeSessionId: initial.activeSessionId,
      webViews: initial.webViews,
      webRecordings: initial.webRecordings,
      webDownloads: initial.webDownloads,
      sendWebErrorReport: initial.sendWebErrorReport,
      deliverWebRecording: initial.deliverWebRecording,
      discardWebRecording: initial.discardWebRecording,
    });
    vi.restoreAllMocks();
  });

  it('WebDebugDrawer：跨卸载/切换 tab 保活（含 netDetailId / JSON 树展开 / Compose 草稿与图）及快照代次隔离', async () => {
    let resolveSlowSnap!: (s: WebDebugSnapshot) => void;
    const netEntry: WebNetworkEntry = {
      id: 'n-api-1',
      method: 'POST',
      url: 'http://localhost:3000/api/items',
      type: 'xhr',
      status: 500,
      reqHeaders: { 'content-type': 'application/json' },
      resHeaders: {},
      postData: JSON.stringify({ nested: { secretFlag: true } }),
      ts: 100,
    };
    const consoleEntry: WebConsoleEntry = { id: 1, level: 'error', text: 'boom', ts: 10 };

    window.cyberslots = {
      ...window.cyberslots,
      webDebugWatch: vi.fn(async () => undefined),
      webDebugClear: vi.fn(async () => undefined),
      webLocalStorage: vi.fn(async () => ({ entries: [] })),
      onWebDebugEvent: vi.fn(() => () => undefined),
      webDebugSnapshot: vi.fn((sid: string) => {
        const view = useChatStore.getState().webViews[sid];
        if (view?.activeTabId === 't2') {
          return new Promise<WebDebugSnapshot>((res) => {
            resolveSlowSnap = res;
          });
        }
        return Promise.resolve<WebDebugSnapshot>({ console: [consoleEntry], network: [netEntry] });
      }),
    } as never;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<WebDebugDrawer sessionId={SA} />);
    });
    await flushUi();

    // 切到 Network tab、点开请求详情、切到 Payload 并展开 nested JSON 节点
    const netBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('dbgNetwork')))!;
    await act(async () => {
      netBtn.click();
    });
    const rowBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('/api/items'))!;
    expect(rowBtn).toBeTruthy();
    await act(async () => {
      rowBtn.click();
    });
    const payloadBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('dbgPayload'))!;
    await act(async () => {
      payloadBtn.click();
    });
    const nestedBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('nested'))!;
    expect(nestedBtn).toBeTruthy();
    await act(async () => {
      nestedBtn.click();
    });
    expect(host.textContent).toContain('secretFlag');

    // 打开 Compose 提示框并输入草稿
    const sendBtn = [...host.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-send'))!;
    await act(async () => {
      sendBtn.click();
    });
    const promptInput = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('dbgPromptPlaceholder')}"]`)!;
    await act(async () => {
      setReactValue(promptInput, '帮我看下 500 载荷');
    });

    // 切到 t2 发起慢快照，随后立刻切回 t1 → t2 晚归回包必须丢弃，t1 全态保留
    await act(async () => {
      useChatStore.setState({
        webViews: {
          ...useChatStore.getState().webViews,
          [SA]: { status: 'ready', epoch: 1, activeTabId: 't2', ownership: 'local', url: 'http://localhost:3000/2', title: 'T2', tabs: [] } as never,
        },
      });
    });
    await flushUi();
    // t2 是全新 tab，看不到 t1 的 compose 弹窗和 netDetailId
    expect(host.querySelector(`textarea[placeholder="${translate('dbgPromptPlaceholder')}"]`)).toBeNull();

    // 卸载抽屉，切回 t1 并重挂 → netDetailId / JSON 展开树 / composeOpen / promptDraft 全套完整恢复！
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    await act(async () => {
      useChatStore.setState({
        webViews: {
          ...useChatStore.getState().webViews,
          [SA]: { status: 'ready', epoch: 1, activeTabId: 't1', ownership: 'local', url: 'http://localhost:3000/app', title: 'App', tabs: [] } as never,
        },
      });
    });
    // t2 慢回包此刻才落地，不应污染 t1
    await act(async () => {
      resolveSlowSnap({ console: [{ id: 99, level: 'error', text: 'STALE T2 LOG', ts: 1 }], network: [] });
    });

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<WebDebugDrawer sessionId={SA} />);
    });
    await flushUi();

    expect(host2.textContent).not.toContain('STALE T2 LOG');
    expect(host2.textContent).toContain('secretFlag');
    expect(host2.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('dbgPromptPlaceholder')}"]`)?.value).toBe('帮我看下 500 载荷');
  });

  it('WebErrorReportReview + usePasteImages：卸载期间在途粘贴正常落库；取消清理提高 epoch 拦截晚归保存', async () => {
    const saves: Array<(path: string) => void> = [];
    window.cyberslots = {
      ...window.cyberslots,
      webErrorReport: vi.fn(async (): Promise<WebErrorReport> => ({
        url: 'http://localhost:3000/app',
        title: 'App',
        ownership: 'local',
        viewport: { width: 1280, height: 800 },
        consoleErrors: ['Uncaught crash'],
        netErrors: [],
      })),
      attachmentSaveTemp: vi.fn(() => new Promise<string>((res) => saves.push(res))),
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,hydrated'),
    } as never;

    const sendError = vi.fn(async () => false); // 脱敏闸点取消：不许清草稿
    useChatStore.setState({ sendWebErrorReport: sendError as never });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SA} onClose={() => undefined} />);
    });
    await flushUi();

    const textarea = host.querySelector('textarea')!;
    await act(async () => {
      setReactValue(textarea, '期望页面不白屏');
      textarea.dispatchEvent(makeFakeImagePasteEvent());
    });
    expect(saves.length).toBe(1);

    // 1) 在途落盘未返回前直接卸载组件（切走会话 / 关右栏）
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    // 此时异步写盘完成 → 仍准确写入 Tier A `(SA, epoch=1, tabId='t1')`
    await act(async () => {
      saves[0]!('/tmp/pasted-survived.png');
    });
    await flushUi();
    expect(peekWebTabMemory(SA, 1, 't1')?.errorReview.pastedImagePaths).toEqual(['/tmp/pasted-survived.png']);
    expect(peekWebTabMemory(SA, 1, 't1')?.errorReview.draft).toBe('期望页面不白屏');

    // 重新挂载复核层：备注、粘贴图、sending 恢复完整，脱敏闸返回 false 仍保留
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<WebErrorReportReview sessionId={SA} onClose={() => undefined} />);
    });
    await flushUi();

    expect(host2.querySelector('textarea')?.value).toBe('期望页面不白屏');
    expect(host2.querySelectorAll('img').length).toBe(1);

    const sendBtn = [...host2.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('dbgPromptSend')))!;
    await act(async () => {
      sendBtn.click();
    });
    await flushUi();
    expect(sendError).toHaveBeenCalledWith(SA, { note: '期望页面不白屏', attachments: ['/tmp/pasted-survived.png'] });
    expect(host2.querySelector('textarea')?.value).toBe('期望页面不白屏');

    // 2) 再贴一张图，在未落盘时点「取消 X」使 pasteEpoch 递增 → 迟到回写必须作废
    await act(async () => {
      host2.querySelector('textarea')!.dispatchEvent(makeFakeImagePasteEvent());
    });
    expect(saves.length).toBe(2);
    const closeBtn = host2.querySelector<HTMLButtonElement>(`button[aria-label="${translate('cancel')}"]`)!;
    await act(async () => {
      closeBtn.click();
    });
    await act(async () => {
      saves[1]!('/tmp/late-dropped.png');
    });
    await flushUi();
    expect(peekWebTabMemory(SA, 1, 't1')?.errorReview.pastedImagePaths).toEqual([]);
    expect(peekWebTabMemory(SA, 1, 't1')?.errorReview.draft).toBe('');
  });

  it('WebRecordingReview + WebDownloadDrawer + Web epoch/tabId 生命周期与三游标', async () => {
    const steps: WebRecordingStep[] = [
      { id: 'st-1', action: 'click', selector: '#go', ownership: 'local', createdAt: 1000 },
    ];
    useChatStore.setState({ webRecordings: { [SA]: steps } });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<WebRecordingReview sessionId={SA} steps={steps} onClose={() => undefined} />);
    });
    await flushUi();

    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const noteArea = host.querySelector('textarea')!;
    await act(async () => {
      checkbox.click();
      setReactValue(noteArea, '复现登录按钮卡死');
    });
    expect(peekWebTabMemory(SA, 1, 't1')?.recordingReview).toMatchObject({
      includeNet: true,
      draft: '复现登录按钮卡死',
    });

    // 卸载重挂仍保留
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<WebRecordingReview sessionId={SA} steps={steps} onClose={() => undefined} />);
    });
    await flushUi();
    expect(host2.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    expect(host2.querySelector('textarea')?.value).toBe('复现登录按钮卡死');

    // WebDownloadDrawer 滚动保活
    window.cyberslots = {
      ...window.cyberslots,
      webDownloadMarkRead: vi.fn(async () => undefined),
      webDownloadSnapshot: vi.fn(async () => [
        { id: 'd1', filename: 'a.zip', url: 'http://x/a.zip', state: 'completed', receivedBytes: 10, totalBytes: 10, startTime: 1 } as never,
      ]),
    } as never;
    await act(async () => {
      root2.render(<WebDownloadDrawer sessionId={SA} onClose={() => undefined} />);
    });
    await flushUi();
    const dlList = host2.querySelector<HTMLElement>('.overflow-y-auto')!;
    Object.defineProperty(dlList, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(dlList, 'clientHeight', { value: 200, configurable: true });
    await act(async () => {
      dlList.scrollTop = 95;
      dlList.dispatchEvent(new Event('scroll'));
    });
    expect(peekSessionMemory(SA)?.web.session.downloadDrawer.scrollTop).toBe(95);

    // 关 tab / epoch 推进清掉旧代次内存与协调表
    const wgOld = allocateWebWriteGen(SA, 1, 't1');
    const wgNew = allocateWebWriteGen(SA, 1, 't1');
    expect(recordSettledWebWriteGen(SA, 1, 't1', wgOld)).toBe(false);
    expect(recordSettledWebWriteGen(SA, 1, 't1', wgNew)).toBe(true);

    deleteWebTabMemory(SA, 1, 't1');
    expect(peekWebTabMemory(SA, 1, 't1')).toBeNull();
    expect(isSessionMemoryDeleted(SA)).toBe(false);

    pruneStaleWebEpochs(SA, 2);
    expect(peekWebTabMemory(SA, 1, 't1')).toBeNull();
  });

  it('P1-7/P1-8/P1-10/P1-11/P1-12：旧代次 DebugEvent 过滤、恢复态不抢焦点、首次直贴不丢、跨 tab 粘贴 saving 隔离与关 tab 失败回滚', async () => {
    // 1) P1-8 & P1-7：WebDebugDrawer 过滤旧 epoch/tabId 尾随包，且恢复 composeOpen 不抢外部焦点
    let onDbgCb: ((e: WebDebugEvent) => void) | null = null;
    const restoredDbg = getOrCreateWebTabMemory(SA, 1, 't1')!;
    restoredDbg.debugDrawer.composeOpen = true;
    restoredDbg.debugDrawer.promptDraft = 'saved-prompt';
    window.cyberslots = {
      ...window.cyberslots,
      webDebugWatch: vi.fn(async () => undefined),
      webDebugSnapshot: vi.fn(async (): Promise<WebDebugSnapshot> => ({
        console: [{ id: 1, level: 'log', text: 't1-init', ts: 1 }],
        network: [],
      })),
      webLocalStorage: vi.fn(async () => ({ entries: [] })),
      onWebDebugEvent: vi.fn((cb: (e: WebDebugEvent) => void) => {
        onDbgCb = cb;
        return () => undefined;
      }),
    } as never;

    const extInput = document.createElement('input');
    document.body.appendChild(extInput);
    extInput.focus();

    const dbgHost = document.createElement('div');
    document.body.appendChild(dbgHost);
    const dbgRoot = createRoot(dbgHost);
    roots.push(dbgRoot);
    await act(async () => {
      dbgRoot.render(<WebDebugDrawer sessionId={SA} />);
    });
    await flushUi();
    // 恢复态 composeOpen 不得抢焦点
    expect(document.activeElement).toBe(extInput);
    expect(dbgHost.querySelector('textarea')?.value).toBe('saved-prompt');

    // 旧 tab / 旧 epoch 的增量事件与 reset 不得污染当前 tab t1
    await act(async () => {
      onDbgCb?.({ sessionId: SA, epoch: 1, tabId: 't-old', console: [{ id: 9, level: 'error', text: 'stale-tab-err', ts: 9 }], network: [] });
      onDbgCb?.({ sessionId: SA, epoch: 99, tabId: 't1', console: [{ id: 10, level: 'error', text: 'stale-epoch-err', ts: 10 }], network: [] });
      onDbgCb?.({ sessionId: SA, epoch: 1, tabId: 't-old', console: [], network: [], reset: true });
    });
    expect(dbgHost.textContent).toContain('t1-init');
    expect(dbgHost.textContent).not.toContain('stale-tab-err');
    expect(dbgHost.textContent).not.toContain('stale-epoch-err');

    // 2) P1-11 & P1-12：WebRecordingReview 首次直接贴图不丢 + 粘贴途中切 tab 不让目标 tab 卡死 saving
    const saveResolvers: Array<(p: string) => void> = [];
    window.cyberslots = {
      ...window.cyberslots,
      attachmentSaveTemp: vi.fn(() => new Promise<string>((r) => { saveResolvers.push(r); })),
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,AA=='),
    } as never;
    const steps: WebRecordingStep[] = [
      { id: 'rec-1', action: 'click', selector: '#ok', ownership: 'local', createdAt: 2000 },
    ];
    useChatStore.setState({
      webRecordings: { [SA]: steps },
      webViews: {
        [SA]: { status: 'ready', epoch: 1, activeTabId: 't-paste-a', ownership: 'local', url: 'http://localhost:3000', title: 'A', tabs: [] } as never,
      },
    });
    const recHost = document.createElement('div');
    document.body.appendChild(recHost);
    const recRoot = createRoot(recHost);
    roots.push(recRoot);
    await act(async () => {
      recRoot.render(<WebRecordingReview sessionId={SA} steps={steps} onClose={() => undefined} />);
    });
    await flushUi();
    // 未显式输入/滚动时直接粘贴图片 → recordingReview 自动初始化且不丢图
    await act(async () => {
      recHost.querySelector('textarea')!.dispatchEvent(makeFakeImagePasteEvent());
    });
    expect(saveResolvers.length).toBe(1);
    const sendRecBtn = () => [...recHost.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('webRecordSend')));
    expect(sendRecBtn()?.disabled).toBe(true);

    // 未落盘即切换到 t-paste-b：目标 tab 发送按钮不得卡在 disabled
    await act(async () => {
      useChatStore.setState({
        webViews: {
          [SA]: { status: 'ready', epoch: 1, activeTabId: 't-paste-b', ownership: 'local', url: 'http://localhost:3000', title: 'B', tabs: [] } as never,
        },
      });
    });
    await flushUi();
    expect(sendRecBtn()?.disabled).toBe(false);

    // 旧 t-paste-a 落盘完成仍准确写回 t-paste-a，不污染 t-paste-b
    await act(async () => {
      saveResolvers[0]!('/tmp/rec-direct.png');
    });
    await flushUi();
    expect(peekWebTabMemory(SA, 1, 't-paste-a')?.recordingReview?.pastedImagePaths).toEqual(['/tmp/rec-direct.png']);
    expect(peekWebTabMemory(SA, 1, 't-paste-b')?.recordingReview?.pastedImagePaths ?? []).toEqual([]);

    // 3) P1-10：WebBrowserPanel 关 tab 失败/拒绝时不删除用户记忆，成功后才清理
    getOrCreateWebTabMemory(SA, 1, 'tab-keep')!.findText = 'preserve-query';
    let failClose = true;
    const webTabCloseSpy = vi.fn(async (): Promise<WebWriteAck> => {
      if (failClose) return { ok: false, sessionId: SA, epoch: 1, tabId: 'tab-keep', reason: 'unavailable' };
      return { ok: true, sessionId: SA, epoch: 1, tabId: 'tab-keep' };
    });
    useChatStore.setState({
      webViews: {
        [SA]: {
          status: 'ready',
          epoch: 1,
          activeTabId: 'tab-1',
          ownership: 'local',
          url: 'http://localhost:3000',
          title: 'Main',
          tabLimit: 6,
          recording: { active: false, paused: false, stepCount: 0 },
          tabs: [
            { id: 'tab-1', title: 'Tab 1', url: 'http://localhost:3000', frozen: false, keepAlive: true, owner: 'user', sessionId: SA },
            { id: 'tab-keep', title: 'Keep Me', url: 'http://localhost:3001', frozen: false, keepAlive: true, owner: 'user', sessionId: SA },
          ],
        } as never,
      },
      rightPanels: { [SA]: { open: true, activeTab: 'web' } },
    });
    window.cyberslots = {
      ...window.cyberslots,
      webTabClose: webTabCloseSpy,
      webSetBounds: vi.fn(async () => undefined),
      webUrlPool: vi.fn(async () => []),
      webChromeHistory: vi.fn(async () => []),
      webBookmarkList: vi.fn(async () => []),
      webDownloadSnapshot: vi.fn(async () => []),
      webRecordSnapshot: vi.fn(async () => ({ sessionId: SA, active: false, paused: false, startedAt: 0, steps: [] })),
    } as never;

    const panelHost = document.createElement('div');
    document.body.appendChild(panelHost);
    const panelRoot = createRoot(panelHost);
    roots.push(panelRoot);
    await act(async () => {
      panelRoot.render(<WebBrowserPanel sessionId={SA} meta={makeMeta(SA)} width={560} />);
    });
    await flushUi();

    const closeTabKeepBtn = [...panelHost.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.parentElement?.textContent?.includes('Keep Me') && b.querySelector('svg.lucide-x'),
    )!;
    expect(closeTabKeepBtn).toBeTruthy();

    await act(async () => {
      closeTabKeepBtn.click();
    });
    await flushUi();
    expect(webTabCloseSpy).toHaveBeenCalledTimes(1);
    expect(peekWebTabMemory(SA, 1, 'tab-keep')?.findText).toBe('preserve-query');

    // 改为确认成功后：删除记忆并回收对应 coord
    failClose = false;
    await act(async () => {
      closeTabKeepBtn.click();
    });
    await flushUi();
    expect(webTabCloseSpy).toHaveBeenCalledTimes(2);
    expect(peekWebTabMemory(SA, 1, 'tab-keep')).toBeNull();
    expect(peekWebTabCoord(SA, 1, 'tab-keep')).toBeNull();
  });
});
