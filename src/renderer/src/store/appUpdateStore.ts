/**
 * appUpdateStore — 桌面端「应用自身新版本」状态切片。
 *
 * 主进程是唯一权威：首帧 `appUpdateGet` 拉全量，之后每次变更由 `onAppUpdateState`
 * 推送；动作型 IPC 的返回值与推送同源（幂等覆盖）。本切片只做「转发 + 详情弹窗开合」，
 * 不持有任何判据 —— 有没有新版、该不该弹卡、推荐哪个包全在 `@shared/appUpdate`。
 */

import { create } from 'zustand';

import type { AppUpdateState } from '@shared/appUpdate';
import type { CyberSlotsApi } from '@shared/ipc';
import { stripIpcError } from '@shared/ipcError';
import { translate } from '../i18n';
import { showToast } from './toastStore';

interface AppUpdateStore {
  state: AppUpdateState | null;
  /** 详情弹窗开合（公告卡 / 标题栏徽标 / 关于页共用同一入口）。 */
  dialogOpen: boolean;
  init(): Promise<void>;
  check(): Promise<void>;
  snooze(): Promise<void>;
  hideCard(): Promise<void>;
  skip(version: string | null): Promise<void>;
  setAutoCheck(enabled: boolean): Promise<void>;
  openDownload(url: string): Promise<void>;
  openRelease(): Promise<void>;
  openDialog(): void;
  closeDialog(): void;
}

let unsubscribe: (() => void) | undefined;
/** 初始化代次：并发 init 时只有最后一次拉取允许落状态，防止旧响应覆盖新推送。 */
let initSeq = 0;

function fail(err: unknown): void {
  showToast({ message: translate('appUpdateActionFailed', { error: stripIpcError(err) }), kind: 'error' });
}

/** 调一个返回新状态的动作并落到切片；失败只弹 Toast，不改状态（推送仍是权威）。 */
async function run(action: (api: CyberSlotsApi) => Promise<AppUpdateState>, apply: (s: AppUpdateState) => void): Promise<void> {
  const api = window.cyberslots;
  try {
    apply(await action(api));
  } catch (err) {
    fail(err);
  }
}

export const useAppUpdateStore = create<AppUpdateStore>((set) => ({
  state: null,
  dialogOpen: false,

  async init() {
    const api = window.cyberslots;
    if (typeof api?.appUpdateGet !== 'function' || typeof api.onAppUpdateState !== 'function') return;
    const seq = ++initSeq;
    unsubscribe?.();
    // 先订阅再拉取：拉取期间若已有推送，以推送为准（推送恒是更新的那份）。
    let pushed = false;
    unsubscribe = api.onAppUpdateState((state) => {
      pushed = true;
      set({ state });
    });
    try {
      const initial = await api.appUpdateGet();
      if (seq === initSeq && !pushed) set({ state: initial });
    } catch {
      /* 拉取失败保持 null：界面不显示任何入口，等下一次推送或手动检查 */
    }
  },

  check() {
    return run((api) => api.appUpdateCheck(), (state) => set({ state }));
  },

  snooze() {
    return run((api) => api.appUpdateSnooze(), (state) => set({ state }));
  },

  hideCard() {
    return run((api) => api.appUpdateHideCard(), (state) => set({ state }));
  },

  skip(version) {
    return run((api) => api.appUpdateSkip(version), (state) => set({ state }));
  },

  setAutoCheck(enabled) {
    return run((api) => api.appUpdateSetAutoCheck(enabled), (state) => set({ state }));
  },

  async openDownload(url) {
    try {
      const ok = await window.cyberslots.appUpdateOpenDownload(url);
      if (!ok) showToast({ message: translate('appUpdateOpenFailed'), kind: 'error' });
    } catch (err) {
      fail(err);
    }
  },

  async openRelease() {
    try {
      const ok = await window.cyberslots.appUpdateOpenRelease();
      if (!ok) showToast({ message: translate('appUpdateOpenFailed'), kind: 'error' });
    } catch (err) {
      fail(err);
    }
  },

  openDialog() {
    set({ dialogOpen: true });
  },

  closeDialog() {
    set({ dialogOpen: false });
  },
}));
