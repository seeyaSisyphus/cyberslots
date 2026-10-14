/**
 * contextMenu/backends/kde.ts —— KDE / Dolphin「服务菜单（Service Menu）」后端。
 *
 * Dolphin 的用户级服务菜单真源是 `~/.local/share/kio/servicemenus/*.desktop`
 * （KDE Plasma 5/6 通用；`X-KDE-ServiceTypes=KonqPopupMenu/Plugin` 是 KDE 私有扩展键，
 * 规范键 `ServiceTypes` 同时写上，两者取并集更稳）。
 *
 * 与 Thunar 后端的取舍差异：**服务菜单是我们独占的文件**（一条动作一个文件，KDE 官方
 * 推荐做法），所以这里可以直接整文件重写，不需要像 uca.xml 那样做「按标记插拔」——
 * 用户手写的内容在别的文件里，不会互相踩。注销 = 删除本文件。
 *
 * 三个踩过坑的细节：
 *  1. `ServiceTypes=inode/directory;` 让动作**只在目录**上出现（KDE 按 MIME 过滤）；
 *  2. 菜单文本是类 HTML 富文本：`&` 必须写成 `&&`、`<` 写成 `<<`，否则 `&` 会被当
 *     助记符前缀吃掉半个文字；
 *  3. `Exec` 用 `%f`（单个选中项路径）而不是 `%F`：本程序一次只接受一个工作目录。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log } from '../../../log/logger';
import { writeFileAtomicSync } from '../../../util/atomicFile';
import {
  buildGKeyFileExecLine,
  getSectionValue,
  parseDesktopEntry,
  parseGKeyFileExecArgs,
} from '../../xdgDesktopEntry';
import { defaultContextMenuLabel, devUserConfigWriteAllowed } from '../core';
import type { ContextMenuBackend, ContextMenuBackendStatus, ContextMenuResult } from '../core';
import {
  iconValueFor,
  launchCommandAligned,
  launchCommandFor,
  type ContextMenuEnv,
} from '../env';

const SCOPE = 'platform.contextMenu.kde';

/** 服务菜单文件名（我们独占，固定名即可；一个动作一个文件）。 */
export const KDE_SERVICEMENU_FILE = 'cyberslots-open-with.desktop';

/** 服务菜单动作 id（`Actions=` 与 `[Desktop Action …]` 必须一致）。 */
export const KDE_ACTION_ID = 'openWithCyberSlots';

/** KDE 服务菜单路径（`$XDG_DATA_HOME/kio/servicemenus/...`，缺省 `~/.local/share`）。 */
export function kdeServicemenuPath(env: ContextMenuEnv, dataHome?: string): string | null {
  const base = dataHome ?? (env.home ? join(env.home, '.local', 'share') : undefined);
  return base ? join(base, 'kio', 'servicemenus', KDE_SERVICEMENU_FILE) : null;
}

/** KDE 菜单文本的富文本转义（`&` → `&&`、`<` → `<<`）。 */
export function escapeKdeMenuText(text: string): string {
  return text.replace(/&/g, '&&').replace(/</g, '<<');
}

/** 生成服务菜单 .desktop 正文。 */
export function buildKdeServicemenu(options: {
  menuText: string;
  commandLine: string;
  icon?: string;
}): string {
  const lines = [
    '[Desktop Entry]',
    'Type=Service',
    'MimeType=inode/directory;',
    'ServiceTypes=inode/directory;',
    'X-KDE-ServiceTypes=KonqPopupMenu/Plugin',
    `Actions=${KDE_ACTION_ID};`,
    `X-KDE-Submenu=${escapeKdeMenuText(options.menuText)}`,
    'X-KDE-Priority=TopLevel',
    '',
    `[Desktop Action ${KDE_ACTION_ID}]`,
    `Name=${options.menuText}`,
    `Exec=${options.commandLine}`,
    ...(options.icon ? [`Icon=${options.icon}`] : []),
    '',
  ];
  return lines.join('\n');
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function createKdeBackend(env: ContextMenuEnv, dataHome?: string): ContextMenuBackend {
  /** 该平台/环境有落点。 */
  const supported = (): boolean => env.isLinux && (dataHome !== undefined || env.home !== undefined);
  /** 有落点且允许写用户配置（dev 不写，对齐 Windows「开发模式不污染注册表」）。 */
  const writable = (): boolean => supported() && (env.isPackaged || devUserConfigWriteAllowed());
  return {
    id: 'linux-kde',
    scope: SCOPE,
    supported,
    displayName: (lang) =>
      lang === 'en' ? 'Dolphin service menu (KDE)' : 'Dolphin 服务菜单（KDE）',

    async probeStatus(preferredEnabled): Promise<ContextMenuBackendStatus> {
      const command = launchCommandFor(env);
      const file = kdeServicemenuPath(env, dataHome);
      if (!supported() || !command || !file) {
        return { supported: false, enabled: false, pathMismatch: false };
      }
      if (!writable()) {
        return { supported: true, enabled: false, pathMismatch: false, readOnly: true };
      }
      if (!existsSync(file)) return { supported: true, enabled: false, pathMismatch: false };
      const text = readText(file);
      if (text === null) {
        log.warn(SCOPE, 'servicemenu unreadable; state unknown', { file });
        return { supported: true, enabled: preferredEnabled, pathMismatch: false, queryFailed: true };
      }
      const exec = getSectionValue(
        parseDesktopEntry(text),
        `Desktop Action ${KDE_ACTION_ID}`,
        'Exec',
      );
      if (exec === undefined) return { supported: true, enabled: false, pathMismatch: false };
      return {
        supported: true,
        enabled: true,
        // KDE 的 `%f` 是本格式的规范占位符（与 Thunar 的 `%f` 缺陷无关），一并纳入对账。
        pathMismatch: !launchCommandAligned(command, parseGKeyFileExecArgs(exec), '%f'),
        registeredPath: exec,
      };
    },

    async enable(lang): Promise<ContextMenuResult> {
      const command = launchCommandFor(env);
      const file = kdeServicemenuPath(env, dataHome);
      if (!writable() || !command) {
        return { success: false, error: 'Cannot resolve launch path for context menu' };
      }
      if (!file) return { success: false, error: 'HOME is not set' };
      const menuText = defaultContextMenuLabel(lang);
      const commandLine = buildGKeyFileExecLine([command.execPath, ...command.args, '%f']);
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomicSync(file, buildKdeServicemenu({ menuText, commandLine, icon: iconValueFor(env) }));
        log.info(SCOPE, 'dolphin service menu registered', { file });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to register dolphin service menu', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async disable(): Promise<ContextMenuResult> {
      const file = kdeServicemenuPath(env, dataHome);
      if (!file) return { success: true };
      try {
        // 本文件是独占的（一条动作一个文件），删除即注销。
        rmSync(file, { force: true });
        log.info(SCOPE, 'dolphin service menu removed', { file });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to remove dolphin service menu', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
