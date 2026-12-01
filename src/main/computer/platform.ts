/**
 * computer use 平台能力单一真源（画面观测门禁 / 跨端能力投影 / 侧车预检共用）。
 *
 * 口径：win32 与 macOS（darwin）全量支持；linux 仅 X11 会话（Wayland 协议禁止全局键鼠注入与
 * 屏幕抓取，XDG Portal 链路未实现）；其余平台不支持。画面观测
 * （desktopCapturer 抓帧）与触控注入共用同一口径，不存在「可观测但不可
 * 注入」的平台组合。
 */

import { L } from '../i18n';

/** 会话判定所需的最小环境切片（缺省读本进程环境）。 */
export interface ComputerSessionEnv {
  XDG_SESSION_TYPE?: string;
  DISPLAY?: string;
}

export function isWaylandSession(env: ComputerSessionEnv): boolean {
  return (env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland';
}

export function hasX11Display(env: ComputerSessionEnv): boolean {
  return !!env.DISPLAY;
}

/** computer use 在当前平台/会话是否可用（缺省读本进程平台与环境）。 */
export function computerUseSessionSupported(
  env: ComputerSessionEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || platform === 'darwin') return true;
  if (platform === 'linux') return !isWaylandSession(env) && hasX11Display(env);
  return false;
}

/** 校验当前操作系统是否在 computer use 支持矩阵内（win32 / darwin / linux），不支持则抛本地化错误。 */
export function assertSupportedComputerPlatform(
  purpose: 'general' | 'sidecar' = 'general',
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32' || platform === 'linux' || platform === 'darwin') return;
  if (purpose === 'sidecar') {
    throw new Error(
      L(
        `computer use 目前支持 Windows、macOS 与 Linux（X11 会话），当前平台 ${platform} 不支持，无法启动桌面侧车。`,
        `computer use currently supports Windows, macOS, and Linux (X11 sessions); platform ${platform} is unsupported and cannot start the desktop sidecar.`,
      ),
    );
  }
  throw new Error(
    L(
      `computer use 目前支持 Windows、macOS 与 Linux（X11 会话），当前平台 ${platform} 不支持。`,
      `computer use currently supports Windows, macOS, and Linux (X11 sessions); platform ${platform} is unsupported.`,
    ),
  );
}
