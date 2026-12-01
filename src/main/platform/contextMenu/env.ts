/**
 * contextMenu/env.ts —— Linux 右键菜单后端共用的**环境与启动命令解析**。
 *
 * 各后端（Thunar / KDE / Nemo / 桌面动作）在「写哪个文件、写什么语法」上完全不同，
 * 但有三件事完全一样：启动命令怎么算、注册物里的路径怎么对账、图标取哪。这三件事收到
 * 这里，后端文件因此只剩「自己的格式」这一份知识（高内聚）；而所有入口都接受注入的
 * `ContextMenuEnv`，单测可以在假 home 目录下完整跑，不需要真的改用户配置。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { app } from 'electron';

import { log } from '../../log/logger';
import { parseGKeyFileExecArgs } from '../xdgDesktopEntry';
import { resolveLaunchCommand, type LaunchCommand } from './launchCommand';

const SCOPE = 'platform.contextMenu';

/** 后端运行环境（注入以便测试）。 */
export interface ContextMenuEnv {
  /** 目标平台标记（省略时由 env.isLinux 推导或取 process.platform）。 */
  platform?: NodeJS.Platform;
  /** Linux 平台标记（非 Linux 时后端一律判不支持）。 */
  isLinux: boolean;
  /** 用户主目录（`$HOME`；拿不到则无法定位用户级配置目录）。 */
  home: string | undefined;
  /** `$XDG_CURRENT_DESKTOP`（选后端用）。 */
  desktopEnv: string | undefined;
  /** AppImage 外层文件路径。 */
  appImage: string | undefined;
  /** `process.execPath`。 */
  execPath: string;
  /** `app.getAppPath()`。 */
  appPath: string;
  /** 是否为打包产物。 */
  isPackaged: boolean;
}

/**
 * `app.getAppPath()` 的容错取值。
 *
 * 为什么需要容错：本模块在 `src/main/platform/*.test.ts` 里会被**真实的 facade** 间接拉起，
 * 而那些用例只 mock 了自己用到的那几个 electron 面（例如契约 301 的 `contextMenu.reg.test.ts`
 * 只给了 `isPackaged` / `getAppPath`，没给 `getPath`）。一旦这里直接调 `app.getPath(...)`，
 * 缺方法的 mock 会**在 Windows CI 上把整套契约 301 用例直接炸掉** —— 而它在 Linux 本地是
 * `describe.skipIf(platform !== 'win32')`，坏了也看不见（2026-10-12 自审时发现的风险点）。
 * 取值失败一律退回 `process.cwd()`：仅用于定位 resources/icon.png，退错不致命。
 */
function resolveAppPath(): string {
  try {
    return app?.getAppPath ? app.getAppPath() : process.cwd();
  } catch {
    return process.cwd();
  }
}

/** 当前进程的真实环境。 */
export function currentContextMenuEnv(env: NodeJS.ProcessEnv = process.env): ContextMenuEnv {
  const home = env.HOME?.trim();
  return {
    platform: process.platform,
    isLinux: process.platform === 'linux',
    home: home && home.length > 0 ? home : undefined,
    desktopEnv: env.XDG_CURRENT_DESKTOP,
    appImage: env.APPIMAGE,
    execPath: process.execPath,
    appPath: resolveAppPath(),
    isPackaged: app?.isPackaged === true,
  };
}

/** 统一入口：解析当前进程的启动命令（拿不到返回 null，调用方据此报「不支持」）。 */
export function launchCommandFor(env: ContextMenuEnv): LaunchCommand | null {
  return resolveLaunchCommand({
    platform: env.platform ?? (env.isLinux ? 'linux' : process.platform),
    appImage: env.appImage,
    execPath: env.execPath,
    appPath: env.appPath,
    isPackaged: env.isPackaged,
  });
}

/**
 * 注册物里的命令是否与当前运行路径一致（宽松判据：只看可执行路径）。
 *
 * 对账用「首个参数逐字相等」而不是命令字符串包含：AppImage 升级后文件名从
 * `CyberSlots-0.1.0-...` 变成 `0.1.1-...`，字符串包含会把失配漏判成一致。
 */
export function commandMatches(command: LaunchCommand, execLine: string | undefined): boolean {
  if (!execLine) return false;
  return parseGKeyFileExecArgs(execLine)[0] === command.execPath;
}

/**
 * 注册物里的可执行路径与固有参数是否**逐个对齐**（含顺序）。
 *
 * 比 `commandMatches` 严格：AppImage 升级后 `--no-sandbox` 被写丢、或参数顺序被改，
 * 同样算失配，自愈时一并纠正 —— 这类失配靠路径判据看不出来，却会让点击右键菜单
 * 时在 Ubuntu 24.04 上直接启动失败（最难排查的形态）。
 *
 * **必须连同尾部占位符一起比对**（`fieldCode`）：Thunar 后端写的是「程序 + 固有参数 +
 * `%F`」，而 `%F` 若被写成 `%f`，命令结构完全一样、可执行路径也一样，只比前两项会
 * 判成「已对齐」→ 老用户的坏条目**永远不自愈**，表现就是「菜单在、点了没反应」
 * （2026-10-12 真机实测：Thunar 4.18 在目录选中时 `%f` 展开为空串）。传 `null` 表示
 * 该后端的格式里没有尾部占位符（如 KDE/Nemo 的 `%f`/`%F` 在各自后端自行校验）。
 */
export function launchCommandAligned(
  command: LaunchCommand,
  args: readonly string[],
  fieldCode?: string | null,
): boolean {
  if (args.length < 1 + command.args.length) return false;
  if (args[0] !== command.execPath) return false;
  if (!command.args.every((arg, i) => args[i + 1] === arg)) return false;
  if (fieldCode === null) return true;
  // 尾部占位符：多出/缺失/写错都算失配（多选时 `%F` 会展开成多个参数，故按 argv 判据）。
  const tail = args.slice(1 + command.args.length);
  if (fieldCode === undefined) return tail.length === 0;
  return tail.length === 1 && tail[0] === fieldCode;
}

/** 桌面条目里的图标值：优先打包附带的 resources/icon.png，缺失则不给（用系统图标）。 */
export function iconValueFor(env: ContextMenuEnv): string | undefined {
  const icon = join(env.appPath, 'resources', 'icon.png');
  return existsSync(icon) ? icon : undefined;
}

/** 统一失败日志出口。 */
export function logBackendError(
  scope: string,
  msg: string,
  data?: Record<string, unknown>,
  err?: unknown,
): void {
  log.error(scope, msg, data, err);
}

export { SCOPE };
