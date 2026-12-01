/**
 * autostart/backends.ts —— Windows / macOS 登录项后端（Electron login item API）。
 *
 * 只通过 `LoginItemHost` 接收晚绑定依赖（契约 448）：本文件不 import electron，
 * 因此 Windows 品牌值名读取、AUMID 值名兜底迁移与「已停用不复活」都能用假 host 测，
 * 不会碰真实注册表。
 *
 * Windows 行为逐字承接 `windowState` 的历史实现（契约 166）：
 *  - Electron 的 `openAtLogin` 只认 AUMID 命名那个注册表值，改用品牌值名后恒为
 *    false，故启用状态统一从 `launchItems` 按值名判定；
 *  - 写入显式带 `name: 'CyberSlots'`，任务管理器「启动」页不暴露内部 bundle ID；
 *  - 启动期幂等迁移 AUMID 值名，继承既有启停状态（已禁用的不复活）。
 *
 * macOS 兼容薄适配器 `createDarwinAutostartBackend`（仅用于旧版 Electron `openAtLogin` 语义单测；
 * 生产装配见 `autostart.ts` 中的 `createDarwinLaunchAgentBackend` + LaunchAgent）。
 */

import { log } from '../../log/logger';
import type { AutostartBackend } from './core';

/** 品牌值名：任务管理器「启动」页显示的名字（契约 166）。 */
export const BRANDED_LOGIN_ITEM_NAME = 'CyberSlots';
/** AUMID 值名兜底清理：当前版本只用品牌值名写登录项；系统里若仍有 AUMID 项（旧安装/外部工具），迁移时清掉，避免开机双重启动。 */
export const LEGACY_LOGIN_ITEM_NAMES: readonly string[] = ['com.cyberslots.desktop'];

/** 后端需要的登录项快照（只取本文件用到的字段，避免绑死 Electron 类型）。 */
export interface LoginItemSettingsSnapshot {
  openAtLogin?: boolean;
  launchItems?: ReadonlyArray<{ name: string; enabled?: boolean }>;
}

/** 晚绑定 host：由装配层用 Electron `app` 实现。 */
export interface LoginItemHost {
  isPackaged(): boolean;
  getLoginItemSettings(): LoginItemSettingsSnapshot;
  setLoginItemSettings(options: { openAtLogin: boolean; name: string }): void;
}

function launchItems(host: LoginItemHost): ReadonlyArray<{ name: string; enabled?: boolean }> {
  return host.getLoginItemSettings().launchItems ?? [];
}

/**
 * Windows 启用状态：品牌值名优先；没有品牌项时认 AUMID 项（兜底状态）。
 * `enabled !== false` 是 Electron `launchItems` 的约定（缺省字段视为启用）。
 */
function windowsLoginItemEnabled(host: LoginItemHost): boolean {
  const items = launchItems(host);
  const branded = items.find((item) => item.name === BRANDED_LOGIN_ITEM_NAME);
  if (branded) return branded.enabled !== false;
  return items.some(
    (item) => LEGACY_LOGIN_ITEM_NAMES.includes(item.name) && item.enabled !== false,
  );
}

/** 删除 AUMID 值名登录项（含其在 StartupApproved 下的启停记录）。 */
function clearLegacyLoginItems(host: LoginItemHost): void {
  for (const name of LEGACY_LOGIN_ITEM_NAMES) {
    host.setLoginItemSettings({ openAtLogin: false, name });
  }
}

/** Windows 登录项后端（品牌值名 + launchItems 对账 + 历史迁移）。 */
export function createWindowsAutostartBackend(host: LoginItemHost): AutostartBackend {
  return {
    id: 'windows-login-item',

    readEnabled: () => windowsLoginItemEnabled(host),

    setEnabled: (enabled) => {
      // 开发模式不写系统登录项：条目会指向 electron-vite/electron 本体。
      if (!host.isPackaged()) return;
      host.setLoginItemSettings({ openAtLogin: enabled, name: BRANDED_LOGIN_ITEM_NAME });
      // 清掉 AUMID 登录项：开启时杜绝登录双重启动，关闭时确保「关就是关」。
      clearLegacyLoginItems(host);
    },

    heal: () => {
      if (!host.isPackaged()) return;
      try {
        const items = launchItems(host);
        const legacy = items.filter((item) => LEGACY_LOGIN_ITEM_NAMES.includes(item.name));
        if (legacy.length === 0) return;
        const branded = items.some((item) => item.name === BRANDED_LOGIN_ITEM_NAME);
        const wasEnabled = !branded && legacy.some((item) => item.enabled !== false);
        clearLegacyLoginItems(host);
        if (wasEnabled) {
          host.setLoginItemSettings({ openAtLogin: true, name: BRANDED_LOGIN_ITEM_NAME });
        }
        log.info('app.startup', 'login item renamed to branded value name', { wasEnabled });
      } catch (err) {
        log.warn('app.startup', 'login item migration failed', undefined, err);
      }
    },
  };
}

/** macOS 登录项薄后端：沿用当前 Electron `openAtLogin` 行为，无迁移/自愈面。 */
export function createDarwinAutostartBackend(host: LoginItemHost): AutostartBackend {
  return {
    id: 'darwin-login-item',

    readEnabled: () => host.getLoginItemSettings().openAtLogin === true,

    setEnabled: (enabled) => {
      if (!host.isPackaged()) return;
      host.setLoginItemSettings({ openAtLogin: enabled, name: BRANDED_LOGIN_ITEM_NAME });
    },

    heal: () => {
      // 生产 macOS 自愈走 `autostart/darwin.ts`（LaunchAgent）；此兼容薄适配器保留只读接口供契约单测使用。
    },
  };
}
