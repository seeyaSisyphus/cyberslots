/**
 * autostart.ts —— 桌面开机自启的**跨平台门面**（IPC 与启动自愈的唯一入口）。
 *
 * 架构（与 `platform/contextMenu.ts` 同款，但不复制它的注册体系）：
 *   ┌────────────────────── 本文件（门面 + 生产装配） ──────────────────────┐
 *   │  ① 按 `process.platform` 选一个后端；② 未打包/未知平台 → supported:false；│
 *   │  ③ 把结果投影成 `LoginItemStatus`（IPC 形状与历史 `windowState` 完全一致）。│
 *   └───────────────┬──────────────────────┬──────────────────────┬────────┘
 *       autostart/backends.ts      autostart/linux.ts     autostart/darwin.ts
 *       （Windows 品牌登录项）     （XDG autostart）     （LaunchAgent plist）
 *
 * 历史：Windows 登录项（契约 166）、Linux XDG 分支（契约 392）与 Darwin 的
 * Electron `openAtLogin` 原先混在 `windowState.ts` 里；现已拆到后端，`windowState`
 * 只保留一行 re-export 维持旧导入路径。状态所有权唯一在本门面（契约 448）。
 */

import { app } from 'electron';

import { log } from '../log/logger';
import type { AutostartBackend, LoginItemStatus } from './autostart/core';
import { createAutostartFacade } from './autostart/core';
import {
  BRANDED_LOGIN_ITEM_NAME,
  LEGACY_LOGIN_ITEM_NAMES,
  createWindowsAutostartBackend,
  type LoginItemHost,
} from './autostart/backends';
import { createDarwinLaunchAgentBackend, type DarwinAutostartBackendPorts } from './autostart/darwin';
import { createLinuxAutostartBackend, type LinuxAutostartPorts } from './autostart/linux';
import {
  darwinAutostartEnabled,
  darwinAutostartState,
  hasDarwinAutostartPlist,
  healDarwinAutostart,
  setDarwinAutostartEnabled,
} from './darwinAutostart';
import { healLinuxAutostart, linuxAutostartEnabled, setLinuxAutostartEnabled } from './linuxAutostart';

export type { LoginItemStatus } from './autostart/core';

/** Electron `app` 的登录项适配层（只在 Windows 后端或 macOS 清旧登录项时触及）。 */
const loginItemHost: LoginItemHost = {
  isPackaged: () => app.isPackaged,
  getLoginItemSettings: () => app.getLoginItemSettings(),
  setLoginItemSettings: (options) => app.setLoginItemSettings(options),
};

/** Linux 端口接既有 XDG 真源（AppImage / --no-sandbox / 停用不复活全部原样）。 */
const linuxPorts: LinuxAutostartPorts = {
  isPackaged: () => app.isPackaged,
  readEnabled: linuxAutostartEnabled,
  setEnabled: setLinuxAutostartEnabled,
  heal: healLinuxAutostart,
};

/** macOS 端口接 LaunchAgent 真源；识别/迁移并清理旧版 SMAppService / Electron LoginItem。 */
const darwinPorts: DarwinAutostartBackendPorts = {
  isPackaged: () => app.isPackaged,
  readEnabled: () => darwinAutostartEnabled(),
  readState: () => darwinAutostartState(),
  hasPlist: () => hasDarwinAutostartPlist(),
  setEnabled: (enabled) => setDarwinAutostartEnabled(enabled),
  heal: () => {
    healDarwinAutostart();
  },
  readLegacyOpenAtLogin: () => {
    try {
      return loginItemHost.getLoginItemSettings().openAtLogin === true;
    } catch {
      return false;
    }
  },
  clearLegacyLoginItems: () => {
    try {
      app.setLoginItemSettings({ openAtLogin: false });
    } catch {
      // Ignore unnamed legacy login item cleanup errors.
    }
    for (const name of [BRANDED_LOGIN_ITEM_NAME, ...LEGACY_LOGIN_ITEM_NAMES]) {
      try {
        loginItemHost.setLoginItemSettings({ openAtLogin: false, name });
      } catch {
        // Ignore legacy login item cleanup errors when running without SMAppService entitlement.
      }
    }
  },
};

/** 生产装配：只认 win32 / linux / darwin；未知平台返回 null（门面回 supported:false）。 */
function backendForPlatform(platform: string): AutostartBackend | null {
  switch (platform) {
    case 'win32':
      return createWindowsAutostartBackend(loginItemHost);
    case 'linux':
      return createLinuxAutostartBackend(linuxPorts);
    case 'darwin':
      return createDarwinLaunchAgentBackend(darwinPorts);
    default:
      return null;
  }
}

const facade = createAutostartFacade(() => ({
  platform: process.platform,
  isPackaged: app.isPackaged,
  backend: backendForPlatform(process.platform),
  onHealError: (backendId, platform, err) => {
    log.warn('app.startup', 'autostart heal failed', { backend: backendId, platform }, err);
  },
}));

/** 查询开机自启状态（IPC `app:login-item-get`）。 */
export function loginItemStatus(): LoginItemStatus {
  return facade.loginItemStatus();
}

/** 开关开机自启（IPC `app:login-item-set` 与设置页 `openAtLogin` 副作用共用）。 */
export function setLoginItemEnabled(enabled: boolean): LoginItemStatus {
  return facade.setLoginItemEnabled(enabled);
}

/**
 * 启动期幂等自愈（`index.ts` 只调用这一个入口）：
 *  - Windows：AUMID 值名兜底 → 品牌值名迁移（已停用的不复活）；
 *  - Linux：AppImage 升级/挪目录后 Exec 漂移重写（条目不存/已停用不触碰）；
 *  - macOS：LaunchAgent `.app` 挪目录/升级后 ProgramArguments 漂移重写（已停用不复活）；
 *  - 未知平台 / 开发模式：无操作。
 */
export function healAutostart(): void {
  facade.healAutostart();
}

/**
 * 兼容旧入口（`windowState` 历史导出）：Windows 登录项迁移，语义等价于 Windows 后端的 heal。
 * 新代码一律用 `healAutostart()`；保留它只为一行 re-export 不断旧导入。
 *
 * @deprecated 新代码请用 `healAutostart()`（启动期唯一门面入口）。
 */
export function migrateLoginItem(): void {
  if (process.platform === 'win32') healAutostart();
}

/** 仅测试：按平台名解析生产装配的后端（构造过程不调用任何系统 API）。 */
export function __autostartBackendForTest(platform: string): AutostartBackend | null {
  return backendForPlatform(platform);
}
