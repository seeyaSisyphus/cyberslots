/**
 * contextMenu/backends/linux.ts —— Linux 后端的**注册入口**（组合根）。
 *
 * 门面（`contextMenu.ts`）只认识「后端注册表」这一个概念，Linux 这一整套文件管理器
 * 支持是**在这里组合出来并注册进去的**：新增一个桌面环境/文件管理器，只在本文件加
 * 一行 `registerContextMenuBackend(createXxxBackend(env))`，门面与内核零改动。
 *
 * 注册顺序即探测优先级（见 `pickContextMenuBackend`）：具体文件管理器优先，
 * 通用桌面动作兜底。
 */

import { currentContextMenuEnv, type ContextMenuEnv } from '../env';
import { registerContextMenuBackend } from '../core';
import { createThunarBackend } from './thunar';
import { createKdeBackend } from './kde';
import { createNemoBackend } from './nemo';
import { createDesktopActionBackend } from './desktopAction';

let registered = false;

/**
 * 注册全部 Linux 后端（幂等；可注入测试环境与 `$XDG_DATA_HOME`）。
 *
 * `dataHome` 缺省时后端各自回落到 `~/.local/share`，与 XDG 规范一致。
 */
export function registerLinuxContextMenuBackends(
  env: ContextMenuEnv = currentContextMenuEnv(),
  dataHome?: string,
): void {
  if (registered) return;
  registered = true;
  registerContextMenuBackend(createThunarBackend(env));
  registerContextMenuBackend(createKdeBackend(env, dataHome));
  registerContextMenuBackend(createNemoBackend(env, dataHome));
  registerContextMenuBackend(createDesktopActionBackend(env, dataHome));
}

/** 仅供测试：重置注册标记（避免用例之间的模块级单例串味）。 */
export function __resetLinuxBackendRegistration(): void {
  registered = false;
}
