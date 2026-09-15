/**
 * linkActions — 聊天正文 Markdown 链接与行内路径 chip 共用的打开动作入口。
 *
 * 三个修饰键语义（本地文件与网页统一分流，避免同一条路径在两条通道行为漂移）：
 * - 普通点击：本地文件 → 右侧文件预览；网页 → 按 browser.urlOpenPreference。
 * - Alt+点击：本地工作区文件 → 右侧内置浏览器；网页 → 内置浏览器。
 * - Ctrl/Meta+点击：显式系统默认浏览器目标 openIn('browser')，不再依赖 shell.openPath。
 * 所有失败都经 announceSystem 回传一句话原因，不再静默 return。
 */
import { ABS_PATH_RE, fileUrlFromPath, isPathInside, type LocalLinkTarget } from '@shared/localLinks';
import { translate, type MsgKey, type TParams } from './i18n';
import { announceSystem, resolveSessionFile, useChatStore, type SessionFileResolution } from './store/chatStore';

export interface LinkModifiers {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function report(sessionId: string | undefined, key: MsgKey, params?: TParams): void {
  const text = translate(key, params);
  if (sessionId) {
    announceSystem(sessionId, text);
    return;
  }
  if (typeof console !== 'undefined') console.warn('[file-link]', text);
  if (typeof window !== 'undefined' && typeof window.alert === 'function') window.alert(text);
}
export function reportFileResolutionFailure(sessionId: string | undefined, result: SessionFileResolution): void {
  if (result.ok) return;
  if (result.reason === 'not-work') report(sessionId, 'fileLinkNotWorkMode');
  else if (result.reason === 'outside-workspace') report(sessionId, 'fileLinkOutsideWorkspace', { path: result.rawPath });
  else if (result.reason === 'not-found') report(sessionId, 'fileLinkNotFound', { path: result.rawPath });
  else if (result.reason === 'no-session') report(sessionId, 'fileLinkNoSession');
  else report(sessionId, 'fileLinkResolveFailed', { msg: result.detail ?? result.rawPath });
}
function openExternal(sessionId: string | undefined, target: string): void {
  const bridge = window.cyberslots;
  if (!bridge || typeof bridge.openIn !== 'function') {
    report(sessionId, 'fileLinkBrowserOpenFailed', { msg: 'IPC bridge unavailable' });
    return;
  }
  void bridge.openIn('browser', target).catch((err) => report(sessionId, 'fileLinkBrowserOpenFailed', { msg: errorDetail(err) }));
}
function openBuiltIn(sessionId: string, url: string, expand = false): void {
  const store = useChatStore.getState();
  const ret = (expand ? store.webOpenInPanel(sessionId, url, true) : store.webOpenInPanel(sessionId, url)) as unknown;
  if (ret && typeof (ret as Promise<void>).then === 'function') {
    void (ret as Promise<void>).catch((err) => report(sessionId, 'fileLinkBuiltInBrowserFailed', { msg: errorDetail(err) }));
  }
}
export function activateWebLink(sessionId: string | undefined, href: string, mods: LinkModifiers): void {
  const targetSessionId = sessionId ?? useChatStore.getState().activeSessionId ?? undefined;
  const openInternal = (): void => {
    if (targetSessionId) openBuiltIn(targetSessionId, href);
    else openExternal(targetSessionId, href);
  };
  if (mods.ctrlKey && mods.shiftKey && !mods.altKey && !mods.metaKey) {
    if (targetSessionId) openBuiltIn(targetSessionId, href, true);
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
  let useInternal = true;
  try {
    useInternal = typeof window.confirm === 'function' ? window.confirm(translate('webLinkOpenAskPrompt')) : true;
  } catch {
    useInternal = true;
  }
  if (useInternal) openInternal();
  else openExternal(targetSessionId, href);
}
export async function requestFilePreviewWithFeedback(sessionId: string | undefined, rawPath: string, line?: number): Promise<SessionFileResolution> {
  const result = await useChatStore.getState().requestFilePreview(sessionId ?? '', rawPath, line);
  if (!result || typeof result !== 'object' || !('ok' in result)) {
    return { ok: false, reason: 'resolve-failed', sessionId, rawPath, detail: 'invalid result' };
  }
  if (!result.ok) reportFileResolutionFailure(sessionId, result);
  return result;
}
export function activateLocalFileLink(sessionId: string | undefined, input: LocalLinkTarget, mods: LinkModifiers): void {
  const target = input;
  const targetSessionId = sessionId ?? useChatStore.getState().activeSessionId ?? undefined;
  const meta = targetSessionId ? useChatStore.getState().sessions.find((m) => m.id === targetSessionId) : undefined;
  const workCwd = meta && meta.chatMode === 'work' ? meta.cwd : null;
  const absolute = ABS_PATH_RE.test(target.path);
  const inside = workCwd ? isPathInside(target.path, workCwd) : false;
  const openResolved = async (mode: 'internal' | 'external'): Promise<void> => {
    if (mode === 'external' && absolute && (!workCwd || !inside)) {
      openExternal(targetSessionId, target.path);
      return;
    }
    if (!targetSessionId) {
      report(undefined, 'fileLinkNoSession');
      return;
    }
    if (!workCwd) {
      report(targetSessionId, 'fileLinkNotWorkMode');
      return;
    }
    if (absolute && !inside) {
      report(targetSessionId, 'fileLinkOutsideWorkspace', { path: target.path });
      return;
    }
    const result = await resolveSessionFile(targetSessionId, target.path);
    if (!result.ok) {
      reportFileResolutionFailure(targetSessionId, result);
      return;
    }
    if (mode === 'internal') openBuiltIn(targetSessionId, fileUrlFromPath(result.path));
    else openExternal(targetSessionId, result.path);
  };
  if (mods.altKey && !mods.ctrlKey && !mods.metaKey) {
    void openResolved('internal');
    return;
  }
  if (mods.ctrlKey || mods.metaKey) {
    void openResolved('external');
    return;
  }
  if (absolute && (!workCwd || !inside)) {
    openExplorer(targetSessionId, target.path);
    return;
  }
  if (!targetSessionId) {
    report(undefined, 'fileLinkNoSession');
    return;
  }
  void requestFilePreviewWithFeedback(targetSessionId, target.path, target.line);
}





function openExplorer(sessionId: string | undefined, target: string): void {
  const bridge = window.cyberslots;
  if (!bridge || typeof bridge.openIn !== 'function') {
    report(sessionId, 'fileLinkExplorerFailed', { msg: 'IPC bridge unavailable' });
    return;
  }
  void bridge.openIn('explorer', target).catch((err) => report(sessionId, 'fileLinkExplorerFailed', { msg: errorDetail(err) }));
}
