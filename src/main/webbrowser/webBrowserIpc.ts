/**
 * 内置浏览器 IPC 通道注册（从 WebBrowserService 拆出，契约：主进程 IPC 薄入口）。
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc';
import type { ResolvedMode } from '../../shared/types';
import type {
  WebBrowserSettings, WebChromeImportRequest, WebDownloadCmd, WebPasswordCapture,
  WebPasswordSaveDecision, WebPermissionDecision, WebRecaptureRequest, WebSessionInfo,
  WebViewportPreset,
} from '../../shared/webBrowser';
import { handleIpc as handle } from '../util/ipcHandle';
import type { WebBrowserService } from './WebBrowserService';

/** IPC 注册（main/ipc.ts 在 registerIpc 内调用；cwdOf 来自 SessionManager）。 */
export function registerWebBrowserIpc(service: WebBrowserService, cwdOf: (id: string) => string): void {
  handle(IPC.webOpen, (_e, a: { sessionId: string; url?: string }) =>
    service.open(a.sessionId, a.url ?? '', cwdOf(a.sessionId) ?? ''));
  handle(IPC.webClose, (_e, a: { sessionId: string }) => service.close(a.sessionId));
  // 地址栏手动输入：组尚未建立时需要 root（工作区归属/分区），与 webOpen 同源。
  handle(IPC.webNavigate, (_e, a: { sessionId: string; url: string }) =>
    service.navigate(a.sessionId, a.url, cwdOf(a.sessionId) ?? ''));
  handle(IPC.webTabNew, (_e, a: { sessionId: string; url?: string }) => service.tabNew(a.sessionId, a.url));
  handle(IPC.webTabClose, (_e, a: { sessionId: string; tabId: string }) => service.tabClose(a.sessionId, a.tabId));
  handle(IPC.webTabActivate, (_e, a: { sessionId: string; tabId: string }) => service.activateTab(a.sessionId, a.tabId));
  handle(IPC.webTabFreeze, (_e, a: { sessionId: string; tabId: string; frozen: boolean }) =>
    service.setTabFrozen(a.sessionId, a.tabId, a.frozen === true));
  handle(IPC.webGoBack, (_e, a: { sessionId: string }) => service.goBack(a.sessionId));
  handle(IPC.webGoForward, (_e, a: { sessionId: string }) => service.goForward(a.sessionId));
  handle(IPC.webReload, (_e, a: { sessionId: string; hard?: boolean }) => service.reload(a.sessionId, a.hard === true));
  handle(IPC.webSetBounds, (_e, a: { sessionId: string; rect: Electron.Rectangle | null }) => {
    if (a.rect) service.touch(a.sessionId);
    service.setBounds(a.sessionId, a.rect);
  });
  handle(IPC.webGetState, (_e, a: { sessionId: string }) => service.getState(a.sessionId));
  handle(IPC.webSetViewport, (_e, a: { sessionId: string; preset: WebViewportPreset }) =>
    service.setViewport(a.sessionId, a.preset));
  handle(IPC.webOpenDevtools, (_e, a: { sessionId: string }) => service.toggleDevtools(a.sessionId));
  handle(IPC.webSetDevtoolsMode, (_e, a: { sessionId: string; mode: WebBrowserSettings['devtoolsMode'] }) => service.setDevtoolsMode(a.sessionId, a.mode));
  handle(IPC.webDevtoolsModeMenu, (_e, a: { sessionId: string }) => service.devtoolsModeMenu(a.sessionId));
  handle(IPC.webAnnotate, (_e, a: { sessionId: string; active: boolean }) =>
    service.annotate(a.sessionId, a.active));
  handle(IPC.webAnnotationsSnapshot, (_e, a: { sessionId: string }) =>
    service.annotationsSnapshot(a.sessionId));
  handle(IPC.webAnnotationUpdate, (_e, a: { sessionId: string; annotationId: string; instruction: string }) =>
    service.annotationUpdate(a.sessionId, a.annotationId, a.instruction));
  handle(IPC.webAnnotationRemove, (_e, a: { sessionId: string; annotationId: string }) =>
    service.annotationRemove(a.sessionId, a.annotationId));
  handle(IPC.webAnnotationClear, (_e, a: { sessionId: string; ids?: string[] }) =>
    service.annotationClear(a.sessionId, a.ids));
  handle(IPC.webAnnotateListToggle, (_e, a: { sessionId: string }) =>
    service.annotateListToggle(a.sessionId));
  handle(IPC.webRecord, (_e, a: { sessionId: string; active: boolean; pause?: boolean }) =>
    service.setRecord(a.sessionId, a.active, a.pause));
  handle(IPC.webRecordSnapshot, (_e, a: { sessionId: string }) => service.recordSnapshot(a.sessionId));
  handle(IPC.webRecordClear, (_e, a: { sessionId: string; keepCrops?: boolean }) =>
    service.recordClear(a.sessionId, a.keepCrops === true));
  handle(IPC.webRecordRemoveStep, (_e, a: { sessionId: string; stepId: string }) =>
    service.recordRemoveStep(a.sessionId, a.stepId));
  handle(IPC.webRecordMoveStep, (_e, a: { sessionId: string; stepId: string; delta: number }) =>
    service.recordMoveStep(a.sessionId, a.stepId, a.delta));
  handle(IPC.webRecordAttach, (_e, a: { sessionId: string; stepIds: string[]; includeNetwork?: boolean }) =>
    service.recordAttach(a.sessionId, a.stepIds, a.includeNetwork === true));
  handle(IPC.webAnnotateProbe, (_e, a: { sessionId: string; selector: string; framePath?: string[]; shadowPath?: string[] }) =>
    service.annotateProbe(a.sessionId, a.selector, a.framePath, a.shadowPath));
  handle(IPC.webRecapture, (_e, a: WebRecaptureRequest) => service.recapture(a.sessionId, a));
  handle(IPC.webErrorReport, (_e, a: { sessionId: string }) => service.errorReport(a.sessionId));
  handle(IPC.webPopToggle, (_e, a: { sessionId: string; title?: string }) => service.popToggle(a.sessionId, a.title));
  handle(IPC.webPopupPin, (_e, a: { sessionId: string }) => service.popupPin(a.sessionId));
  handle(IPC.webPopupFocus, (_e, a: { sessionId: string }) => service.popupFocus(a.sessionId));
  handle(IPC.webFocusSession, (_e, a: { sessionId: string }) => service.focusSession(a.sessionId));
  handle(IPC.webTrustCert, (_e, a: { sessionId: string }) => service.trustCert(a.sessionId));
  handle(IPC.webClearData, (_e, a: { sessionId: string; keepCookies: boolean }) =>
    service.clearData(a.sessionId, a.keepCookies, cwdOf(a.sessionId) ?? ''));
  handle(IPC.webClearAllData, (_e, a: { roots: string[]; sessionIds: string[]; keepCookies: boolean }) =>
    service.clearAllData(a.roots ?? [], a.sessionIds ?? [], a.keepCookies === true));
  handle(IPC.webSyncSessions, (_e, a: { sessions: WebSessionInfo[] }) => service.syncSessions(a.sessions));
  handle(IPC.webUrlSeen, (_e, a: { root: string; url: string; sessionId?: string }) => service.noteUrl(a.root, a.url, a.sessionId));
  handle(IPC.webUrlPool, (_e, a: { root: string }) => service.urlPool(a.root));
  handle(IPC.webUrlRemove, (_e, a: { root: string; url: string }) => service.urlRemove(a.root, a.url));
  handle(IPC.webUrlProbe, (_e, a: { url: string }) => service.urlProbe(a.url));
  // Chrome 数据导入（历史 → 地址栏建议；书签 → 内置浏览器书签条）
  handle(IPC.webChromeProfiles, () => service.chromeProfiles());
  handle(IPC.webChromeImport, (_e, a: WebChromeImportRequest) => service.importChrome(a));
  handle(IPC.webChromeHistory, () => service.chromeHistory());
  handle(IPC.webChromeHistoryRemove, (_e, a: { url: string }) => service.chromeHistoryRemove(a.url));
  handle(IPC.webBookmarkList, () => service.bookmarks());
  handle(IPC.webBookmarkAdd, (_e, a: { url: string; title: string }) => service.bookmarkAdd(a.url, a.title));
  handle(IPC.webBookmarkRemove, (_e, a: { id: string }) => service.bookmarkRemove(a.id));
  // 下载（落盘路径不出主进程：open/reveal 由主进程按 id 查表执行）
  handle(IPC.webDownloadSnapshot, (_e, a: { sessionId: string }) => service.downloadSnapshot(a.sessionId));
  handle(IPC.webDownloadCmd, (_e, a: { sessionId: string; id: string; cmd: WebDownloadCmd }) =>
    service.downloadCmd(a.sessionId, a.id, a.cmd));
  handle(IPC.webDownloadClear, (_e, a: { sessionId: string }) => service.downloadClear(a.sessionId));
  handle(IPC.webDownloadMarkRead, (_e, a: { sessionId: string }) => service.downloadMarkRead(a.sessionId));
  handle(IPC.webDownloadDrawerToggle, (_e, a: { sessionId: string }) => service.downloadDrawerToggle(a.sessionId));
  handle(IPC.webDownloadOpenFolder, () => service.downloadOpenFolder());
  // 主题同步：弹出窗原生 titleBarOverlay + popup chrome 页 data-theme 一起跟随。
  handle(IPC.webThemeSync, (_e, a: { mode: ResolvedMode }) => service.syncTheme(a.mode));
  handle(IPC.webDebugSnapshot, (_e, a: { sessionId: string }) => service.debugSnapshot(a.sessionId));
  handle(IPC.webDebugWatch, (_e, a: { sessionId: string; on: boolean; preserve?: boolean }) => service.debugWatch(a.sessionId, a.on, a.preserve));
  handle(IPC.webDebugDrawerToggle, (_e, a: { sessionId: string }) => service.debugDrawerToggle(a.sessionId));
  handle(IPC.webRecordReview, (_e, a: { sessionId: string }) => service.recordReviewOpen(a.sessionId));
  handle(IPC.webDebugClear, (_e, a: { sessionId: string }) => service.debugClear(a.sessionId));
  handle(IPC.webFindInPage, (_e, a: { sessionId: string; text: string; findNext?: boolean }) => service.findInPage(a.sessionId, a.text, a.findNext === true));
  handle(IPC.webStopFind, (_e, a: { sessionId: string }) => service.stopFind(a.sessionId));
  handle(IPC.webErrorReportSend, (_e, a: { sessionId: string }) => service.errorReportSend(a.sessionId));
  handle(IPC.webLocalStorage, (_e, a: { sessionId: string }) => service.localStorageEntries(a.sessionId));
  handle(IPC.webDomPick, (_e, a: { sessionId: string }) => service.domPick(a.sessionId));
  // 密码管理器（V2）。capture/fill 是 web view preload 专用通道：校验上报方 frame
  // 的 origin 与声明一致——防页面脚本伪造他站捕获、或套取他站凭据（fill 回传明文）。
  ipcMain.on(IPC.webPasswordCapture, (e, a: WebPasswordCapture) => {
    if (!a || frameOriginOf(e) !== a.origin) return;
    service.passwords.capture(a);
  });
  handle(IPC.webPasswordFill, (e, a: { origin: string }) => {
    if (!a || frameOriginOf(e) !== a.origin) return null;
    return service.passwords.fill(a.origin);
  });
  // 设置页管理与确认框答复（主窗渲染层；渲染层只见 origin/username，不见密码）。
  handle(IPC.webPasswordSaveAnswer, (_e, a: { requestId: string; decision: WebPasswordSaveDecision }) =>
    service.passwords.answer(a.requestId, a.decision));
  // 网页权限自绘确认框答复（allow/deny=仅本次；always-*=记忆 本对话×权限类型，openExternal 为 本对话×协议）。
  handle(IPC.webPermissionAnswer, (_e, a: { requestId: string; decision: WebPermissionDecision }) =>
    service.answerPermission(a.requestId, a.decision));
  handle(IPC.webPasswordList, () => service.passwords.snapshot());
  handle(IPC.webPasswordDelete, (_e, a: { id: string }) => service.passwords.remove(a.id));
  handle(IPC.webPasswordClear, () => service.passwords.clearAll());
  handle(IPC.webPasswordBlacklistRemove, (_e, a: { origin: string }) =>
    service.passwords.blacklistRemove(a.origin));
}

/** IPC 上报方 frame 的 origin（capture/fill 防伪造用；解析失败 = ''，匹配不上任何 http origin）。 */
function frameOriginOf(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): string {
  try {
    return new URL(e.senderFrame?.url ?? '').origin;
  } catch {
    return '';
  }
}
