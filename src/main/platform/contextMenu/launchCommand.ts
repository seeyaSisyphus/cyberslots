/**
 * contextMenu/launchCommand.ts —— 右键菜单条目的「启动命令」构造。
 *
 * 职责单一：把「当前程序在哪、要不要加参数」变成一条**可写进文件管理器配置**的命令。
 * 命令形态由平台决定（Windows 直接写 exe；Linux 要处理 AppImage 的临时挂载点与
 * `--no-sandbox`），但这段构造逻辑与「写哪个文件」完全解耦 —— 各后端只消费结果。
 *
 * Linux 的坑（与 `linuxAutostart.ts` 同源，2026-10-11 实测）：
 *  - AppImage 运行时 `process.execPath` 指向 `/tmp/.mount_XXXXXX/cyberslots`（每次运行
 *    都变的 FUSE 挂载点），写进右键菜单等于指向一个随时消失的路径 → 必须优先取
 *    `$APPIMAGE`（AppImage 运行时会注入，指向外层 .AppImage 本体）；
 *  - AppImage 必须带 `--no-sandbox`：FUSE 挂载里的 chrome-sandbox 不可能 setuid，
 *    Ubuntu 24.04 起又默认限制非特权 user namespace；
 *  - 拿不到 `$APPIMAGE` 却落在一次性挂载点时**放弃**（宁可不支持，也不写坏条目）；
 *  - 路径含 `%` 时放弃：Desktop Entry 规范里 `%` 是字段码，字面路径在加载期与启动期
 *    的展开语义不一致，实测两种写法都会指向错程序（细节见 linuxAutostart.ts）。
 */

import type { LaunchTarget } from '../linuxAutostart';
import { resolveLaunchTarget } from '../linuxAutostart';

/** 命令里用的引号风格：xdg 的 Exec 行与 shell 命令行由消费端各自决定。 */
export interface LaunchCommand {
  /** 可执行文件路径（未加引号，供展示与对账）。 */
  execPath: string;
  /** 附加参数（AppImage 为 `--no-sandbox`）。 */
  args: string[];
  /** 目标形态，仅用于日志与用例判别。 */
  kind: 'appimage' | 'binary';
}

/** 桌面环境标识与运行环境依赖（注入后本模块可在假 home 下完整单测）。 */
export interface LaunchPlanEnv {
  /** `process.platform`。 */
  platform: string;
  /** AppImage 运行时注入的外层文件路径（`process.env.APPIMAGE`）。 */
  appImage: string | undefined;
  /** `process.execPath`。 */
  execPath: string;
  /** `app.getAppPath()`（开发模式下定位 resources 图标）。 */
  appPath: string;
  /** 是否为打包产物（`app.isPackaged`）。 */
  isPackaged: boolean;
}

/**
 * 解析右键菜单条目的启动命令。
 *
 * Windows：打包版直接执行 exe；开发版补上 app 路径（`electron <appPath> <dir>`）。
 * Linux：复用自启动模块的 AppImage 解析（同一份坑位只解一次），失败返回 null。
 *
 * 菜单文本里的 `%1` / `%V` / `%f` 等占位符由**调用方**按目标文件管理器追加
 * （Thunar 用 `%f`、KDE 用 `%f`、Windows 用 `%1`/`%V`），本函数只产出「程序 + 固有参数」。
 */
export function resolveLaunchCommand(env: LaunchPlanEnv): LaunchCommand | null {
  if (env.platform === 'linux') {
    const target: LaunchTarget | null = resolveLaunchTarget(
      { APPIMAGE: env.appImage },
      env.execPath,
    );
    if (!target) return null;
    return { execPath: target.execPath, args: [...target.args], kind: target.kind };
  }
  if (env.platform === 'win32' || env.platform === 'darwin') {
    return {
      execPath: env.execPath,
      args: env.isPackaged ? [] : [env.appPath],
      kind: 'binary',
    };
  }
  return null;
}
