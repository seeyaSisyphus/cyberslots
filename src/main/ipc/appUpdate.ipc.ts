/**
 * 应用更新 IPC 域 —— Electron 侧接线（端口组装 + handler 注册 + 窗口聚焦事件）。
 *
 * 业务全在 `../app/appUpdate`（传输无关，D9 门禁）；这里只把 `electron.net.fetch`
 * （继承系统代理）/ `shell.openExternal` / `app.getVersion()` / userData 路径接上去，
 * 并把每次状态变更推给渲染层。自动检查的「主窗就绪」信号 = 渲染层首帧调用
 * `appUpdateGet`（见 `AppUpdateService.getState`），因此本文件不碰 `index.ts`。
 */

import { app, BrowserWindow, net, shell } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AppUpdateState } from '@shared/appUpdate';
import { parseLatestTagRedirect } from '@shared/appUpdate';
import { IPC } from '@shared/ipc';
import {
  APP_UPDATE_REQUEST_TIMEOUT_MS,
  APP_UPDATE_SCOPE,
  AppUpdateService,
  type AppUpdateFetch,
  type AppUpdateFetchResponse,
} from '../app/appUpdate';
import { log } from '../log/logger';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegistrar } from './types';

/** 从 package.json 的 `repository.url` 派生 `owner/name`（元数据单一真源，不硬编码仓库地址）。 */
function readRepo(): string {
  try {
    const raw = readFileSync(join(app.getAppPath(), 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { repository?: unknown };
    const url =
      typeof pkg.repository === 'string'
        ? pkg.repository
        : ((pkg.repository as { url?: unknown } | undefined)?.url ?? '');
    if (typeof url !== 'string') return '';
    const m = /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
    return m?.[1] ?? '';
  } catch (err) {
    log.warn(APP_UPDATE_SCOPE, 'read repository from package.json failed; update checks disabled', undefined, err);
    return '';
  }
}

/** 状态变更全量推送（未就绪窗口等其 init 时自行拉全量）。 */
function pushState(state: AppUpdateState): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isLoading()) continue;
    w.webContents.send(IPC.appUpdateState, state);
  }
}

/** `net` 在注册期不碰（单测的 electron 替身可以没有它），调用时才取。 */
const fetchPort: AppUpdateFetch = (url, init) =>
  net.fetch(url, init as Parameters<typeof net.fetch>[1]) as unknown as Promise<AppUpdateFetchResponse>;

interface NetRequestLike {
  on(
    event: 'redirect',
    listener: (statusCode: number, method: string, redirectUrl: string, responseHeaders: Record<string, string[]>) => void,
  ): this;
  on(event: 'response', listener: (response: unknown) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  abort(): void;
  followRedirect(): void;
  end(): void;
}

export type AppUpdateNetRequestFactory = (options: {
  method: 'HEAD';
  url: string;
  redirect: 'manual';
  cache: 'no-store';
}) => NetRequestLike;

/**
 * 用 `net.request` 的 `redirect` 事件取 `releases/latest` 的真实目标地址。
 * 刻意不读 `net.fetch` 的 `Response.url` —— Electron 官方声明该值不正确。
 * 找到 `/releases/tag/<tag>` 即中止请求；没有正式版（最终落 `/releases`）返回 null。
 */
export function resolveLatestTagWithNetRequest(
  repo: string,
  requestFactory: AppUpdateNetRequestFactory = (options) => net.request(options) as unknown as NetRequestLike,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: (value: never) => void, value: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      fn(value as never);
    };
    const succeed = (tag: string | null): void => finish(resolve, tag);
    const fail = (err: unknown): void => finish(reject, err);
    let request: NetRequestLike;
    try {
      request = requestFactory({
        method: 'HEAD',
        url: `https://github.com/${repo}/releases/latest`,
        redirect: 'manual',
        cache: 'no-store',
      });
    } catch (err) {
      fail(err);
      return;
    }
    timer = setTimeout(() => {
      fail(new Error('resolve latest release tag timed out'));
      request.abort();
    }, APP_UPDATE_REQUEST_TIMEOUT_MS);
    request.on('redirect', (_statusCode, _method, redirectUrl) => {
      const tag = parseLatestTagRedirect(redirectUrl);
      if (tag) {
        succeed(tag);
        request.abort();
        return;
      }
      // manual 模式必须同步 follow，否则请求会被取消；不是 tag 的跳转继续跟随。
      request.followRedirect();
    });
    request.on('response', () => {
      succeed(null);
      request.abort();
    });
    request.on('error', (err) => fail(err));
    // 被对端或本进程提前中止时可能只有 close，没有 response/error：立即收尾，
    // 不要等满 10 秒超时（成功路径已 settled，随后的 close 会被忽略）。
    request.on('close', () => fail(new Error('request closed before latest release tag resolved')));
    try {
      request.end();
    } catch (err) {
      fail(err);
    }
  });
}

export const registerAppUpdateIpc: IpcRegistrar = () => {
  let service: AppUpdateService;
  try {
    service = new AppUpdateService({
      repo: readRepo(),
      filePath: join(app.getPath('userData'), 'app-update.json'),
      currentVersion: () => app.getVersion(),
      host: () => ({
        platform: process.platform,
        arch: process.arch,
        // Apple Silicon 上跑 x64 包时为 true —— 资产归类据此改推 arm64。
        translated: app.runningUnderARM64Translation === true,
      }),
      canAutoCheck: () => app.isPackaged,
      fetch: fetchPort,
      resolveLatestTag: (repo) => resolveLatestTagWithNetRequest(repo),
      openExternal: (url) => shell.openExternal(url),
      onState: pushState,
      log: (level, msg, data, err) => {
        if (level === 'warn') log.warn(APP_UPDATE_SCOPE, msg, data, err);
        else log[level](APP_UPDATE_SCOPE, msg, data);
      },
    });
  } catch (err) {
    // 半注册不如不注册：更新检查是增强功能，绝不能把桌面启动链拖红。
    log.error(APP_UPDATE_SCOPE, 'app update service init failed; update checks disabled', undefined, err);
    return;
  }

  // 主窗 = 首帧拉取状态的渲染端；萌宠 / 通知弹窗等辅助窗口不参与聚焦补查。
  let primarySenderId: number | null = null;
  handle(IPC.appUpdateGet, (e) => {
    primarySenderId = e.sender.id;
    return service.getState();
  }, APP_UPDATE_SCOPE);
  handle(IPC.appUpdateCheck, () => service.check(true), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateSnooze, () => service.snooze(), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateHideCard, () => service.hideCard(), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateSkip, (_e, version: string | null) => service.skip(version), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateSetAutoCheck, (_e, enabled: boolean) => service.setAutoCheck(enabled), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateOpenDownload, (_e, url: string) => service.openDownload(url), APP_UPDATE_SCOPE);
  handle(IPC.appUpdateOpenRelease, () => service.openRelease(), APP_UPDATE_SCOPE);

  // 失焦 ≥30 分钟再回焦时补查一次（节流判据在 service 内）；只跟踪主窗。
  app.on('browser-window-focus', (_e, win) => {
    if (primarySenderId !== null && !win.isDestroyed() && win.webContents.id === primarySenderId) service.noteFocus();
  });
  app.on('browser-window-blur', (_e, win) => {
    if (primarySenderId !== null && !win.isDestroyed() && win.webContents.id === primarySenderId) service.noteBlur();
  });
  // before-quit 可能随后被 QuitConfirmation preventDefault 取消；只有 will-quit
  // 才代表退出确定发生，否则用户点「取消」后自动检查会永久停摆。
  app.on('will-quit', () => service.dispose());
};
