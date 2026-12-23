/**
 * 内置浏览器 IPC 通道注册（从 WebBrowserService 拆出，契约：主进程 IPC 薄入口）。
 */
import { BrowserWindow, ipcMain } from 'electron';
import { assertHarnessIpcAllowed } from '../devHarness/isolationPolicy';
import { IPC } from '../../shared/ipc';
import type { ResolvedMode } from '../../shared/types';
import {
  WEB_VIEW_OFF,
  type PopupLayoutInsets,
  type WebBookmarkCreateInput,
  type WebBookmarkFolderCreateInput,
  type WebBookmarkFolderUpdateInput,
  type WebBookmarkHtmlExportResult,
  type WebBookmarkHtmlImportResult,
  type WebBookmarkMoveInput,
  type WebBookmarkMutationResult,
  type WebBookmarkSnapshot,
  type WebBookmarkUpdateInput,
  type WebBrowserSettings,
  type WebChromeImportRequest,
  type WebChromeImportResult,
  type WebDebugSnapshot,
  type WebDownloadCmd,
  type WebPasswordCapture,
  type WebPasswordSaveDecision,
  type WebPasswordSaveResult,
  type WebPasswordSnapshot,
  type WebPermissionDecision,
  type WebPopupActionRequest,
  type WebPopupActionResponse,
  type WebPopupBookmarkMenuRequest,
  type WebRecaptureRequest,
  type WebRecordingAttachResult,
  type WebRecordingSnapshot,
  type WebRemoteSendGateRequest,
  type WebSessionInfo,
  type WebTabOpenResult,
  type WebViewportPreset,
  type WebWriteAck,
} from '../../shared/webBrowser';
import { handleIpc as handle } from '../util/ipcHandle';
import { setExternalCaptureMainGuard } from './externalCapture';
import type { WebBrowserService } from './WebBrowserService';
import {
  assertAnyHost,
  assertMainWindow,
  assertPasswordAnswerSender,
  assertPermissionAnswerSender,
  requireHost,
  requirePopup,
} from './webHostAuth';

function deniedAck(sessionId?: string): WebWriteAck {
  return { ok: false, sessionId: sessionId ?? '', reason: 'missing' };
}

function deniedOpenResult(reason: 'tab-limit' | 'invalid-url' = 'tab-limit'): WebTabOpenResult {
  return reason === 'tab-limit' ? { ok: false, reason, limit: 0 } : { ok: false, reason };
}

function emptyBookmarkSnap(service: WebBrowserService): WebBookmarkSnapshot {
  return service.bookmarkSnapshot();
}

function emptyBookmarkMutation(service: WebBrowserService): WebBookmarkMutationResult {
  return { ok: false, snapshot: emptyBookmarkSnap(service) };
}

function emptyDebugSnap(): WebDebugSnapshot {
  return { console: [], network: [] };
}

function emptyPwSnap(): WebPasswordSnapshot {
  return { available: false, entries: [], blacklist: [] };
}

/** IPC 注册（main/ipc.ts 在 registerIpc 内调用；cwdOf 来自 SessionManager）。 */
export function registerWebBrowserIpc(service: WebBrowserService, cwdOf: (id: string) => string): void {
  const auth = () => service.authContext();
  setExternalCaptureMainGuard((sender) => {
    const win = auth().getMainWin();
    return Boolean(win && !win.isDestroyed() && sender.id === win.webContents.id);
  });

  handle(IPC.webOpen, (e, a: { sessionId: string; url?: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webOpen)
      ? service.open(a.sessionId, a.url ?? '', cwdOf(a.sessionId) ?? '')
      : deniedOpenResult('invalid-url'));
  handle(IPC.webClose, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webClose)) service.close(a.sessionId);
  });
  // 地址栏手动输入：组尚未建立时需要 root（工作区归属/分区），与 webOpen 同源。
  handle(IPC.webNavigate, (e, a: { sessionId: string; url: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webNavigate)
      ? service.navigate(a.sessionId, a.url, cwdOf(a.sessionId) ?? '')
      : deniedAck(a?.sessionId));
  handle(IPC.webTabNew, (e, a: { sessionId: string; url?: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webTabNew)
      ? service.tabNew(a.sessionId, a.url)
      : deniedOpenResult('tab-limit'));
  handle(IPC.webTabClose, (e, a: { sessionId: string; tabId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webTabClose)
      ? service.tabClose(a.sessionId, a.tabId)
      : deniedAck(a?.sessionId));
  handle(IPC.webTabActivate, (e, a: { sessionId: string; tabId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webTabActivate)
      ? service.activateTab(a.sessionId, a.tabId)
      : deniedAck(a?.sessionId));
  handle(IPC.webTabFreeze, (e, a: { sessionId: string; tabId: string; frozen: boolean }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webTabFreeze)
      ? service.setTabFrozen(a.sessionId, a.tabId, a.frozen === true)
      : deniedAck(a?.sessionId));
  handle(IPC.webGoBack, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webGoBack)
      ? service.goBack(a.sessionId)
      : deniedAck(a?.sessionId));
  handle(IPC.webGoForward, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webGoForward)
      ? service.goForward(a.sessionId)
      : deniedAck(a?.sessionId));
  handle(IPC.webReload, (e, a: { sessionId: string; hard?: boolean }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webReload)
      ? service.reload(a.sessionId, a.hard === true)
      : deniedAck(a?.sessionId));
  handle(IPC.webSetBounds, (e, a: { sessionId: string; rect: Electron.Rectangle | null }) => {
    if (!a || !assertMainWindow(auth(), e.sender, IPC.webSetBounds)) return;
    if (a.rect) service.touch(a.sessionId);
    service.setBounds(a.sessionId, a.rect);
  });
  handle(IPC.webFreezeFrame, (e, a: { sessionId: string }): Promise<string | null> => {
    if (!a?.sessionId || !assertMainWindow(auth(), e.sender, IPC.webFreezeFrame)) {
      return Promise.resolve(null);
    }
    return service.freezeFrame(a.sessionId);
  });
  handle(IPC.webGetState, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webGetState)
      ? service.getState(a.sessionId)
      : { ...WEB_VIEW_OFF, sessionId: a?.sessionId ?? '', viewportPreset: 'adaptive' as const });
  handle(IPC.webSetViewport, (e, a: { sessionId: string; preset: WebViewportPreset }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webSetViewport)) service.setViewport(a.sessionId, a.preset);
  });
  handle(IPC.webOpenDevtools, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webOpenDevtools)) service.toggleDevtools(a.sessionId, cwdOf(a.sessionId) ?? '');
  });
  handle(IPC.webSetDevtoolsMode, (e, a: { sessionId: string; mode: WebBrowserSettings['devtoolsMode'] }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webSetDevtoolsMode)) service.setDevtoolsMode(a.sessionId, a.mode);
  });
  handle(IPC.webDevtoolsModeMenu, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webDevtoolsModeMenu)) service.devtoolsModeMenu(a.sessionId);
  });
  handle(IPC.webAnnotate, (e, a: { sessionId: string; active: boolean }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotate)
      ? service.annotate(a.sessionId, a.active)
      : Promise.resolve());
  handle(IPC.webAnnotationsSnapshot, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotationsSnapshot)
      ? service.annotationsSnapshot(a.sessionId)
      : []);
  handle(IPC.webAnnotationUpdate, (e, a: { sessionId: string; annotationId: string; instruction: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotationUpdate)) service.annotationUpdate(a.sessionId, a.annotationId, a.instruction);
  });
  handle(IPC.webAnnotationRemove, (e, a: { sessionId: string; annotationId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotationRemove)) service.annotationRemove(a.sessionId, a.annotationId);
  });
  handle(IPC.webAnnotationClear, (e, a: { sessionId: string; ids?: string[] }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotationClear)) service.annotationClear(a.sessionId, a.ids);
  });
  handle(IPC.webAnnotateListToggle, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotateListToggle)
      ? service.annotateListToggle(a.sessionId)
      : Promise.resolve());
  handle(IPC.webRecord, (e, a: { sessionId: string; active: boolean; pause?: boolean }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webRecord)
      ? service.setRecord(a.sessionId, a.active, a.pause)
      : Promise.resolve());
  handle(IPC.webRecordSnapshot, (e, a: { sessionId: string; tabId?: string; epoch?: number }): WebRecordingSnapshot =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordSnapshot)
      ? service.recordSnapshot(a.sessionId, a.tabId, a.epoch)
      : { sessionId: a?.sessionId ?? '', active: false, paused: false, startedAt: 0, steps: [] });
  handle(IPC.webRecordClear, (e, a: { sessionId: string; keepCrops?: boolean; tabId?: string; epoch?: number }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordClear)
      ? service.recordClear(a.sessionId, a.keepCrops === true, a.tabId, a.epoch)
      : Promise.reject(new Error('unauthorized')));
  handle(IPC.webRecordRemoveStep, (e, a: { sessionId: string; stepId: string; tabId?: string; epoch?: number }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordRemoveStep)) service.recordRemoveStep(a.sessionId, a.stepId, a.tabId, a.epoch);
  });
  handle(IPC.webRecordMoveStep, (e, a: { sessionId: string; stepId: string; delta: number; tabId?: string; epoch?: number }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordMoveStep)) service.recordMoveStep(a.sessionId, a.stepId, a.delta, a.tabId, a.epoch);
  });
  handle(IPC.webRecordAttach, (e, a: { sessionId: string; stepIds: string[]; includeNetwork?: boolean; tabId?: string; epoch?: number }): Promise<WebRecordingAttachResult> =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordAttach)
      ? service.recordAttach(a.sessionId, a.stepIds, a.includeNetwork === true, a.tabId, a.epoch)
      : Promise.resolve({ steps: [] }));
  handle(IPC.webAnnotateProbe, (e, a: { sessionId: string; selector: string; framePath?: string[]; shadowPath?: string[] }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webAnnotateProbe)
      ? service.annotateProbe(a.sessionId, a.selector, a.framePath, a.shadowPath)
      : Promise.resolve(false));
  handle(IPC.webRecapture, (e, a: WebRecaptureRequest) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webRecapture)
      ? service.recapture(a.sessionId, a)
      : Promise.resolve({ ok: false, reason: 'no-view' as const }));
  handle(IPC.webErrorReport, (e, a: { sessionId: string; tabId?: string; epoch?: number }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webErrorReport)
      ? service.errorReport(a.sessionId, a.tabId, a.epoch)
      : null);
  handle(IPC.webPopToggle, (e, a: { sessionId: string; title?: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webPopToggle)) service.popToggle(a.sessionId, a.title, cwdOf(a.sessionId) ?? '');
  });
  handle(IPC.webPopupPin, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webPopupPin)
      ? service.popupPin(a.sessionId)
      : false);
  handle(IPC.webPopupFocus, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webPopupFocus)) service.popupFocus(a.sessionId);
  });
  handle(IPC.webFocusSession, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webFocusSession)) service.focusSession(a.sessionId);
  });
  handle(IPC.webTrustCert, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webTrustCert)) service.trustCert(a.sessionId);
  });
  handle(IPC.webClearData, (e, a: { sessionId: string; keepCookies: boolean }) =>
    assertMainWindow(auth(), e.sender, IPC.webClearData)
      ? service.clearData(a.sessionId, a.keepCookies, cwdOf(a.sessionId) ?? '')
      : Promise.resolve());
  handle(IPC.webClearAllData, (e, a: { roots: string[]; sessionIds: string[]; keepCookies: boolean }) =>
    assertMainWindow(auth(), e.sender, IPC.webClearAllData)
      ? service.clearAllData(a.roots ?? [], a.sessionIds ?? [], a.keepCookies === true)
      : Promise.resolve());
  handle(IPC.webSyncSessions, (e, a: { sessions: WebSessionInfo[] }) => {
    if (assertMainWindow(auth(), e.sender, IPC.webSyncSessions)) service.syncSessions(a.sessions);
  });
  handle(IPC.webUrlSeen, (e, a: { root: string; url: string; sessionId?: string }) => {
    if (assertMainWindow(auth(), e.sender, IPC.webUrlSeen)) service.noteUrl(a.root, a.url, a.sessionId);
  });
  handle(IPC.webUrlPool, (e, a: { root: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webUrlPool) ? service.urlPool(a.root) : []);
  handle(IPC.webUrlRemove, (e, a: { root: string; url: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webUrlRemove) ? service.urlRemove(a.root, a.url) : []);
  handle(IPC.webUrlProbe, (e, a: { url: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webUrlProbe) ? service.urlProbe(a.url) : Promise.resolve(false));
  // Chrome 数据导入（历史 → 地址栏建议；书签 → 内置浏览器书签条）
  handle(IPC.webChromeProfiles, (e) =>
    assertMainWindow(auth(), e.sender, IPC.webChromeProfiles) ? service.chromeProfiles() : []);
  handle(IPC.webChromeImport, (e, a: WebChromeImportRequest): Promise<WebChromeImportResult> =>
    assertMainWindow(auth(), e.sender, IPC.webChromeImport)
      ? service.importChrome(a)
      : Promise.resolve({
          ok: false,
          profileName: '',
          historyImported: 0,
          bookmarksImported: 0,
          errors: ['unauthorized'],
        }));
  handle(IPC.webChromeHistory, (e) =>
    assertMainWindow(auth(), e.sender, IPC.webChromeHistory) ? service.chromeHistory() : []);
  handle(IPC.webChromeHistoryRemove, (e, a: { url: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webChromeHistoryRemove)
      ? service.chromeHistoryRemove(a.url)
      : []);
  handle(IPC.webBookmarkList, (e) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkList) ? service.bookmarks() : []);
  handle(IPC.webBookmarkAdd, (e, a: { url: string; title: string }) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkAdd) ? service.bookmarkAdd(a.url, a.title) : []);
  handle(IPC.webBookmarkRemove, (e, a: { id: string }) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkRemove) ? service.bookmarkRemove(a.id) : []);
  handle(IPC.webBookmarkSnapshot, (e) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkSnapshot) ? service.bookmarkSnapshot() : emptyBookmarkSnap(service));
  handle(IPC.webBookmarkCreate, (e, a: WebBookmarkCreateInput) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkCreate) ? service.bookmarkCreate(a) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkUpdate, (e, a: WebBookmarkUpdateInput) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkUpdate) ? service.bookmarkUpdate(a) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkDelete, (e, a: { id: string }) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkDelete) ? service.bookmarkDelete(a.id) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkFolderCreate, (e, a: WebBookmarkFolderCreateInput) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkFolderCreate) ? service.bookmarkFolderCreate(a) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkFolderUpdate, (e, a: WebBookmarkFolderUpdateInput) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkFolderUpdate) ? service.bookmarkFolderUpdate(a) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkFolderDelete, (e, a: { id: string }) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkFolderDelete) ? service.bookmarkFolderDelete(a.id) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkMove, (e, a: WebBookmarkMoveInput) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkMove) ? service.bookmarkMove(a) : emptyBookmarkMutation(service));
  handle(IPC.webBookmarkSetBarVisible, (e, a: { visible: boolean }) =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkSetBarVisible) ? service.bookmarkSetBarVisible(a.visible === true) : emptyBookmarkSnap(service));
  handle(IPC.webBookmarkOpenAll, (e, a: { sessionId: string; folderId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webBookmarkOpenAll)
      ? service.bookmarkOpenAll(a.sessionId, a.folderId, cwdOf(a.sessionId) ?? '')
      : { opened: 0, total: 0 });
  handle(IPC.webBookmarkExportHtml, (e): Promise<WebBookmarkHtmlExportResult> =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkExportHtml)
      ? service.bookmarkExportHtml(BrowserWindow?.fromWebContents?.(e.sender) ?? null)
      : Promise.resolve({ ok: false, canceled: true }));
  handle(IPC.webBookmarkImportHtml, (e): Promise<WebBookmarkHtmlImportResult> =>
    assertAnyHost(auth(), e.sender, IPC.webBookmarkImportHtml)
      ? service.bookmarkImportHtml(BrowserWindow?.fromWebContents?.(e.sender) ?? null)
      : Promise.resolve({ ok: false, added: 0, canceled: true, snapshot: emptyBookmarkSnap(service) }));
  handle(IPC.webPopupOverlay, (e, a: { sessionId: string; open: boolean }) => {
    if (requirePopup(auth(), e.sender, a?.sessionId, IPC.webPopupOverlay)) service.popupOverlay(a.sessionId, a.open === true);
  });
  handle(IPC.webPopupLayoutInsets, (e, a: { sessionId: string; insets: PopupLayoutInsets }) => {
    if (requirePopup(auth(), e.sender, a?.sessionId, IPC.webPopupLayoutInsets)) {
      service.setPopupLayoutInsets(a.sessionId, a.insets);
    }
  });
  handle(IPC.webPopupAction, (e, req: WebPopupActionRequest) => {
    if (!requirePopup(auth(), e.sender, req?.sessionId, IPC.webPopupAction)) {
      return Promise.resolve({ requestId: req?.requestId ?? '', outcome: 'failed' } satisfies WebPopupActionResponse);
    }
    return service.relay.dispatchAction(req);
  });
  handle(IPC.webPopupActionCancel, (e, a: { sessionId: string; requestId: string }) => {
    if (requirePopup(auth(), e.sender, a?.sessionId, IPC.webPopupActionCancel)) {
      service.relay.cancelAction(a.sessionId, a.requestId);
    }
  });
  handle(IPC.webMainBridgeReady, (e) => {
    if (assertMainWindow(auth(), e.sender, IPC.webMainBridgeReady)) {
      service.relay.setMainBridgeReady(true);
    }
  });
  handle(IPC.webMainActionAck, (e, a: { requestId?: string; sessionId?: string }) => {
    if (assertMainWindow(auth(), e.sender, IPC.webMainActionAck) && a?.requestId && a?.sessionId) {
      service.relay.ackMainAction(a.requestId, a.sessionId);
    }
  });
  handle(IPC.webMainActionResult, (e, res: WebPopupActionResponse) => {
    if (assertMainWindow(auth(), e.sender, IPC.webMainActionResult)) {
      service.relay.resolveMainAction(res);
    }
  });
  handle(
    IPC.webSendGateRelay,
    (e, a: { sessionId: string; req: Omit<WebRemoteSendGateRequest, 'gateId' | 'sessionId'> }) => {
      if (!a?.sessionId || !a.req || !assertMainWindow(auth(), e.sender, IPC.webSendGateRelay)) {
        return Promise.resolve(false);
      }
      return service.relay.relaySendGate(a.sessionId, a.req);
    },
  );
  handle(IPC.webSendGatePopupAnswer, (e, a: { gateId?: string; ok?: boolean }) => {
    if (typeof a?.gateId === 'string' && a.gateId) {
      service.relay.answerSendGate(a.gateId, a.ok === true, e.sender);
    }
  });
  handle(IPC.webPopupBookmarkMenu, (e, a: WebPopupBookmarkMenuRequest) => {
    if (requirePopup(auth(), e.sender, a?.sessionId, IPC.webPopupBookmarkMenu)) service.popupBookmarkMenu(a);
  });
  // 下载（落盘路径不出主进程：open/reveal 由主进程按 id 查表执行）
  handle(IPC.webDownloadSnapshot, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webDownloadSnapshot)
      ? service.downloadSnapshot(a.sessionId)
      : []);
  handle(IPC.webDownloadCmd, (e, a: { sessionId: string; id: string; cmd: WebDownloadCmd }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webDownloadCmd)
      ? service.downloadCmd(a.sessionId, a.id, a.cmd)
      : false);
  handle(IPC.webDownloadClear, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webDownloadClear)
      ? service.downloadClear(a.sessionId)
      : []);
  handle(IPC.webDownloadMarkRead, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webDownloadMarkRead)) service.downloadMarkRead(a.sessionId);
  });
  handle(IPC.webDownloadDrawerToggle, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webDownloadDrawerToggle)) service.downloadDrawerToggle(a.sessionId);
  });
  handle(IPC.webDownloadOpenFolder, (e) =>
    assertAnyHost(auth(), e.sender, IPC.webDownloadOpenFolder) ? service.downloadOpenFolder() : false);
  // 主题同步：弹出窗原生 titleBarOverlay + popup chrome 页 data-theme 一起跟随。
  handle(IPC.webThemeSync, (e, a: { mode: ResolvedMode }) => {
    if (a && assertMainWindow(auth(), e.sender, IPC.webThemeSync)) service.syncTheme(a.mode);
  });
  handle(IPC.webDebugSnapshot, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webDebugSnapshot)
      ? service.debugSnapshot(a.sessionId)
      : Promise.resolve(emptyDebugSnap()));
  handle(IPC.webDebugWatch, (e, a: { sessionId: string; on: boolean; preserve?: boolean }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webDebugWatch)
      ? service.debugWatch(a.sessionId, a.on, a.preserve, e.sender.id, e.sender)
      : Promise.resolve());
  handle(IPC.webDebugDrawerToggle, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webDebugDrawerToggle)) service.debugDrawerToggle(a.sessionId);
  });
  handle(IPC.webRecordReview, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webRecordReview)) service.recordReviewOpen(a.sessionId);
  });
  handle(IPC.webDebugClear, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webDebugClear)) service.debugClear(a.sessionId);
  });
  handle(IPC.webFindInPage, (e, a: { sessionId: string; text: string; findNext?: boolean }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webFindInPage)) service.findInPage(a.sessionId, a.text, a.findNext === true);
  });
  handle(IPC.webStopFind, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webStopFind)) service.stopFind(a.sessionId);
  });
  handle(IPC.webErrorReportSend, (e, a: { sessionId: string }) => {
    if (requireHost(auth(), e.sender, a?.sessionId, IPC.webErrorReportSend)) service.errorReportSend(a.sessionId);
  });
  handle(IPC.webLocalStorage, (e, a: { sessionId: string }) =>
    requireHost(auth(), e.sender, a?.sessionId, IPC.webLocalStorage)
      ? service.localStorageEntries(a.sessionId)
      : Promise.resolve(null));
  // 密码管理器（V2）。capture/fill 是 web view preload 专用通道：校验上报方 frame
  // 的 origin 与声明一致——防页面脚本伪造他站捕获、或套取他站凭据（fill 回传明文）。
  ipcMain.on(IPC.webPasswordCapture, (e, a: WebPasswordCapture) => {
    try {
      assertHarnessIpcAllowed(IPC.webPasswordCapture, [a]);
    } catch {
      return;
    }
    if (!a || frameOriginOf(e) !== a.origin) return;
    const sid = service.sessionIdForWebContents(e.sender);
    if (!sid) return;
    service.passwords.capture(a, sid);
  });
  handle(IPC.webPasswordFill, (e, a: { origin: string }) => {
    if (!a || frameOriginOf(e) !== a.origin) return null;
    return service.passwords.fill(a.origin);
  });
  // 设置页管理与确认框答复（校验发送方归属；渲染层只见 origin/username，不见密码）。
  handle(IPC.webPasswordSaveAnswer, (e, a: { requestId: string; decision: WebPasswordSaveDecision }): WebPasswordSaveResult => {
    const sid = service.passwords.pendingSessionId(a?.requestId);
    if (!assertPasswordAnswerSender(auth(), e.sender, sid, IPC.webPasswordSaveAnswer)) {
      return { ok: false, error: 'unauthorized' };
    }
    return service.passwords.answer(a.requestId, a.decision);
  });
  // 网页权限自绘确认框答复（allow/deny=仅本次；always-*=记忆 本对话×权限类型，openExternal 为 本对话×协议）。
  handle(IPC.webPermissionAnswer, (e, a: { requestId: string; decision: WebPermissionDecision }) => {
    const sid = service.permissionPendingSessionId(a?.requestId);
    if (!assertPermissionAnswerSender(auth(), e.sender, sid, IPC.webPermissionAnswer)) return;
    service.answerPermission(a.requestId, a.decision);
  });
  handle(IPC.webPasswordList, (e) =>
    assertMainWindow(auth(), e.sender, IPC.webPasswordList) ? service.passwords.snapshot() : emptyPwSnap());
  handle(IPC.webPasswordDelete, (e, a: { id: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webPasswordDelete) ? service.passwords.remove(a.id) : emptyPwSnap());
  handle(IPC.webPasswordClear, (e) =>
    assertMainWindow(auth(), e.sender, IPC.webPasswordClear) ? service.passwords.clearAll() : emptyPwSnap());
  handle(IPC.webPasswordBlacklistRemove, (e, a: { origin: string }) =>
    assertMainWindow(auth(), e.sender, IPC.webPasswordBlacklistRemove)
      ? service.passwords.blacklistRemove(a.origin)
      : emptyPwSnap());
}

/** IPC 上报方 frame 的 origin（capture/fill 防伪造用；解析失败 = ''，匹配不上任何 http origin）。 */
function frameOriginOf(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): string {
  try {
    return new URL(e.senderFrame?.url ?? '').origin;
  } catch {
    return '';
  }
}
