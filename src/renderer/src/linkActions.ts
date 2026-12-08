/**
 * linkActions — 聊天正文 Markdown 链接与行内路径 chip 共用的打开动作入口。
 *
 * 三个修饰键语义（本地文件与网页统一分流，避免同一条路径在两条通道行为漂移）：
 * - 普通点击：本地文件 → 右侧文件预览；网页 → 按 browser.urlOpenPreference。
 * - Alt+点击：本地工作区文件 → 右侧内置浏览器；网页 → 内置浏览器。
 * - Ctrl/Meta+点击：显式系统默认浏览器目标 openIn('browser')，不再依赖 shell.openPath。
 * 所有失败都经 showToast 弹出轻量瞬态提示，严禁调用 announceSystem 写入会话历史落盘，也不再静默 return。
 *
 * 浏览器入口闸门（本地文件链接）：只有浏览器真能渲染成文档/资源的类型（网页 / SVG /
 * XML / PDF / 图片，见 @shared/localLinks）才保留上面两条浏览器语义 —— md / txt /
 * 代码 / json 在浏览器里只会显示原始文本，而预览面板本来就是渲染态，这类文件一律
 * 回落普通点击语义（预览面板 / 资源管理器定位）。PDF 不走内置浏览器（WebContentsView
 * 未启用 Chromium PDF 阅读器，导航过去只会触发下载），Alt 与 Ctrl 都交给系统浏览器。
 */
import {
  ABS_PATH_RE,
  fileUrlFromPath,
  isBrowserDocumentPath,
  isBuiltinBrowserDocumentPath,
  isEngineArtifactPath,
  isPathInsideAnyRoot,
  type LocalLinkTarget,
} from '@shared/localLinks';
import { sessionRootsOf } from '@shared/sessionRoots';
import { translate, type MsgKey, type TParams } from './i18n';
import { chooseAction } from './store/confirmStore';
import { showToast } from './store/toastStore';
import { resolveSessionFile, useChatStore, type SessionFileResolution } from './store/chatStore';
import { isSidechatRouteAlive, reportFileResolutionFailure } from './store/chatStoreHelpers';
import { isExpandLinkModifiers } from './shortcuts';

export { reportFileResolutionFailure };
export interface LinkModifiers {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
}

export interface ActivateLinkOptions {
  /** 当链接实际落到应用内视图（内置浏览器或工作区文件预览面板）时回调；外部打开 / 取消不触发。 */
  onInternalOpen?: (sessionId: string) => void;
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function report(_sessionId: string | undefined, key: MsgKey, params?: TParams): void {
  const text = translate(key, params);
  if (typeof console !== 'undefined') console.warn('[file-link]', text);
  // 瞬态 UI 交互反馈：通过全局轻量 Toast / Message 呈现，严禁写入会话历史消息流持久化落盘。
  showToast({ message: text, kind: 'warn' });
}
function openExternal(sessionId: string | undefined, target: string): void {
  const bridge = window.cyberslots;
  if (!bridge || typeof bridge.openIn !== 'function') {
    report(sessionId, 'fileLinkBrowserOpenFailed', { msg: 'IPC bridge unavailable' });
    return;
  }
  void bridge.openIn('browser', target).catch((err) => report(sessionId, 'fileLinkBrowserOpenFailed', { msg: errorDetail(err) }));
}
function openBuiltIn(
  sessionId: string,
  url: string,
  expand = false,
  onInternalOpen?: (sessionId: string) => void,
): void {
  onInternalOpen?.(sessionId);
  const store = useChatStore.getState();
  const ret = (expand ? store.webOpenInPanel(sessionId, url, true) : store.webOpenInPanel(sessionId, url)) as unknown;
  if (ret && typeof (ret as Promise<void>).then === 'function') {
    void (ret as Promise<void>).catch((err) => report(sessionId, 'fileLinkBuiltInBrowserFailed', { msg: errorDetail(err) }));
  }
}
export function activateWebLink(
  sessionId: string | undefined,
  href: string,
  mods: LinkModifiers,
  opts?: ActivateLinkOptions,
): void {
  const targetSessionId = sessionId ?? useChatStore.getState().activeSessionId ?? undefined;
  const openInternal = (): void => {
    if (targetSessionId) openBuiltIn(targetSessionId, href, false, opts?.onInternalOpen);
    else openExternal(targetSessionId, href);
  };
  if (isExpandLinkModifiers(mods)) {
    if (targetSessionId) openBuiltIn(targetSessionId, href, true, opts?.onInternalOpen);
    else openExternal(targetSessionId, href);
    return;
  }
  if (mods.altKey && !mods.ctrlKey && !mods.metaKey) {
    openInternal();
    return;
  }
  if (mods.ctrlKey || mods.metaKey) {
    openExternal(targetSessionId, href);
    return;
  }
  const pref = useChatStore.getState().settings?.browser.urlOpenPreference ?? 'ask';
  if (pref === 'external') {
    openExternal(targetSessionId, href);
    return;
  }
  if (pref === 'internal') {
    openInternal();
    return;
  }
  // 打开方式 = 「两条正当出路」而非确认/取消：用三态选择框（内置 / 系统 / 放弃），
  // 不再借 window.confirm 的布尔语义把系统浏览器伪装成「取消」。
  const startMeta = targetSessionId
    ? useChatStore.getState().sessions.find((m) => m.id === targetSessionId)
    : undefined;
  void chooseAction({
    title: translate('webLinkOpenAskTitle'),
    message: translate('webLinkOpenAskPrompt'),
    confirmLabel: translate('webSetUrlInternal'),
    secondaryLabel: translate('webSetUrlExternal'),
  }).then((choice) => {
    if (
      startMeta?.sidechat &&
      targetSessionId &&
      !isSidechatRouteAlive(useChatStore.getState().sessions, targetSessionId, startMeta.parentId)
    ) {
      return;
    }
    if (choice === 'confirm') openInternal();
    else if (choice === 'secondary') openExternal(targetSessionId, href);
  });
}
export async function requestFilePreviewWithFeedback(
  sessionId: string | undefined,
  rawPath: string,
  line?: number,
  onInternalOpen?: (sessionId: string) => void,
): Promise<SessionFileResolution> {
  const startMeta = sessionId ? useChatStore.getState().sessions.find((m) => m.id === sessionId) : undefined;
  const result = await useChatStore.getState().requestFilePreview(sessionId ?? '', rawPath, line);
  if (!result || typeof result !== 'object' || !('ok' in result)) {
    return { ok: false, reason: 'resolve-failed', sessionId, rawPath, detail: 'invalid result' };
  }
  if (!result.ok) {
    if (startMeta?.sidechat && sessionId && !isSidechatRouteAlive(useChatStore.getState().sessions, sessionId, startMeta.parentId)) {
      return result;
    }
    reportFileResolutionFailure(sessionId, result);
    return result;
  }
  const targetSessionId = sessionId ?? useChatStore.getState().activeSessionId ?? undefined;
  if (targetSessionId) onInternalOpen?.(targetSessionId);
  return result;
}
export function activateLocalFileLink(
  sessionId: string | undefined,
  input: LocalLinkTarget,
  mods: LinkModifiers,
  opts?: ActivateLinkOptions,
): void {
  const target = input;
  const targetSessionId = sessionId ?? useChatStore.getState().activeSessionId ?? undefined;
  const meta = targetSessionId ? useChatStore.getState().sessions.find((m) => m.id === targetSessionId) : undefined;
  // 多根工作区：绝对路径的界内判定必须按**根集合**，不能只看 active cwd
  // （否则点成员目录的绝对路径会误走 openExplorer 兜底）。
  const roots = meta && meta.chatMode === 'work' ? sessionRootsOf(meta) : [];
  const absolute = ABS_PATH_RE.test(target.path);
  const inside = absolute && (isPathInsideAnyRoot(target.path, roots) || isEngineArtifactPath(target.path));
  const openResolved = async (mode: 'internal' | 'external'): Promise<void> => {
    if (mode === 'external' && absolute && (roots.length === 0 || !inside)) {
      openExternal(targetSessionId, target.path);
      return;
    }
    if (!targetSessionId) {
      report(undefined, 'fileLinkNoSession');
      return;
    }
    if (roots.length === 0) {
      report(targetSessionId, 'fileLinkNotWorkMode');
      return;
    }
    if (absolute && !inside) {
      report(targetSessionId, 'fileLinkOutsideWorkspace', { path: target.path });
      return;
    }
    const result = await resolveSessionFile(targetSessionId, target.path);
    if (meta?.sidechat && !isSidechatRouteAlive(useChatStore.getState().sessions, targetSessionId, meta.parentId)) {
      return;
    }
    if (!result.ok) {
      reportFileResolutionFailure(targetSessionId, result);
      return;
    }
    // 后缀（`#fragment` / `?query`）原样接回 URL：`index.html#install` 打开后直接落到锚点。
    if (mode === 'internal') openBuiltIn(targetSessionId, fileUrlFromPath(result.path, target.suffix), false, opts?.onInternalOpen);
    else openExternal(targetSessionId, result.path);
  };
  // 浏览器入口闸门：只有浏览器能当文档渲染的类型才消耗修饰键，其余按普通点击分流。
  const altOnly = mods.altKey && !mods.ctrlKey && !mods.metaKey;
  const withCtrl = mods.ctrlKey || mods.metaKey;
  if (altOnly && isBuiltinBrowserDocumentPath(target.path)) {
    void openResolved('internal');
    return;
  }
  if ((altOnly || withCtrl) && isBrowserDocumentPath(target.path)) {
    // PDF 等「浏览器能渲染、内置 WebContentsView 不能」的类型：Alt 也走系统浏览器。
    void openResolved('external');
    return;
  }
  if (absolute && (roots.length === 0 || !inside)) {
    openExplorer(targetSessionId, target.path);
    return;
  }
  if (!targetSessionId) {
    report(undefined, 'fileLinkNoSession');
    return;
  }
  void requestFilePreviewWithFeedback(targetSessionId, target.path, target.line, opts?.onInternalOpen);
}





function openExplorer(sessionId: string | undefined, target: string): void {
  const bridge = window.cyberslots;
  if (!bridge || typeof bridge.openIn !== 'function') {
    report(sessionId, 'fileLinkExplorerFailed', { msg: 'IPC bridge unavailable' });
    return;
  }
  void bridge.openIn('explorer', target).catch((err) => report(sessionId, 'fileLinkExplorerFailed', { msg: errorDetail(err) }));
}
