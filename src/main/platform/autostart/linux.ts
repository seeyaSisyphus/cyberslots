/**
 * autostart/linux.ts —— Linux 开机自启后端（XDG Autostart）。
 *
 * 不重写任何 parser / 写盘逻辑：真实实现全部复用 `platform/linuxAutostart.ts`
 * （AppImage 取 `process.env.APPIMAGE`、`--no-sandbox`、两层 Exec 转义、停用=删文件、
 * 启动期 Exec 自愈，契约 392）。本文件只做两件事：
 *  - 把既有函数包成 `AutostartBackend`；
 *  - 守住「开发模式不写系统自启动」这一条（历史 `windowState` 的显式分支）。
 *
 * 通过 ports 注入，测试可用假实现覆盖，不需要碰用户真实 `~/.config/autostart`。
 */

import type { AutostartBackend } from './core';

/** 晚绑定端口（生产由 `autostart.ts` 接 `linuxAutostart` 真源）。 */
export interface LinuxAutostartPorts {
  isPackaged(): boolean;
  readEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  heal(): void;
}

/** Linux XDG Autostart 后端。 */
export function createLinuxAutostartBackend(ports: LinuxAutostartPorts): AutostartBackend {
  return {
    id: 'linux-xdg',

    readEnabled: () => ports.readEnabled(),

    setEnabled: (enabled) => {
      // 开发模式不写系统自启动：条目会指向 electron-vite/electron 本体而非产品可执行文件。
      if (!ports.isPackaged()) return;
      ports.setEnabled(enabled);
    },

    heal: () => {
      if (!ports.isPackaged()) return;
      ports.heal();
    },
  };
}
