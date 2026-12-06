/**
 * appMenu.ts —— 桌面端应用菜单模板与装配（macOS 原生菜单栏；Windows/Linux 维持无菜单栏）。
 *
 * macOS 关键设计：
 *  - 显式声明 Edit 菜单（Undo/Redo/Cut/Copy/Paste/SelectAll），否则 Cocoa 文本输入与
 *    webContents 中的 Cmd+C / Cmd+V / Cmd+A / Cmd+Z 会被原生菜单系统吞掉或失效；
 *  - 暴露 Preferences（Cmd+,）与 New Chat（Cmd+N），窗口关闭缩在 Dock 时也能通过菜单唤回；
 *  - DevTools 仅在 isDev === true 时放进 View 菜单，避免发布包暴露调试入口。
 */

import { Menu, type MenuItemConstructorOptions } from 'electron';
import { IPC } from '@shared/ipc';

interface SelectAllTarget {
  isDestroyed(): boolean;
  send(channel: string): void;
  selectAll(): void;
}

export function routeSelectAll(focused: SelectAllTarget | null | undefined, main: SelectAllTarget | undefined): void {
  if (!focused || focused.isDestroyed()) return;
  if (focused === main) focused.send(IPC.appSelectAll);
  else focused.selectAll();
}

export interface AppMenuOptions {
  platform: NodeJS.Platform;
  isDev: boolean;
  lang: string;
  onOpenSettings: () => void;
  onNewChat: () => void;
  onRestart: () => void;
  onSelectAll: () => void;
  onOpenLogs?: () => void;
  onOpenRepo?: () => void;
}

/** Build the Electron application menu template (`null` on non-darwin desktop platforms). */
export function buildAppMenuTemplate(options: AppMenuOptions): MenuItemConstructorOptions[] | null {
  if (options.platform !== 'darwin') return null;
  const en = options.lang === 'en';

  const viewSubmenu: MenuItemConstructorOptions[] = [
    ...(options.isDev
      ? ([
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
        ] satisfies MenuItemConstructorOptions[])
      : []),
    { role: 'togglefullscreen' },
  ];

  return [
    {
      label: 'CyberSlots',
      submenu: [
        { role: 'about', label: en ? 'About CyberSlots' : '关于 CyberSlots' },
        { type: 'separator' },
        {
          label: en ? 'Settings…' : '设置…',
          accelerator: 'CommandOrControl+,',
          click: () => options.onOpenSettings(),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: en ? 'Hide CyberSlots' : '隐藏 CyberSlots' },
        { role: 'hideOthers', label: en ? 'Hide Others' : '隐藏其他' },
        { role: 'unhide', label: en ? 'Show All' : '全部显示' },
        { type: 'separator' },
        {
          label: en ? 'Restart CyberSlots' : '重启 CyberSlots',
          click: () => options.onRestart(),
        },
        { role: 'quit', label: en ? 'Quit CyberSlots' : '退出 CyberSlots' },
      ],
    },
    {
      label: en ? 'File' : '文件',
      submenu: [
        {
          label: en ? 'New Session' : '新建会话',
          accelerator: 'CommandOrControl+N',
          click: () => options.onNewChat(),
        },
        { type: 'separator' },
        { role: 'close', label: en ? 'Close Window' : '关闭窗口' },
      ],
    },
    {
      label: en ? 'Edit' : '编辑',
      submenu: [
        { role: 'undo', label: en ? 'Undo' : '撤销' },
        { role: 'redo', label: en ? 'Redo' : '重做' },
        { type: 'separator' },
        { role: 'cut', label: en ? 'Cut' : '剪切' },
        { role: 'copy', label: en ? 'Copy' : '拷贝' },
        { role: 'paste', label: en ? 'Paste' : '粘贴' },
        { role: 'pasteAndMatchStyle', label: en ? 'Paste and Match Style' : '粘贴并匹配样式' },
        { role: 'delete', label: en ? 'Delete' : '删除' },
        {
          label: en ? 'Select All' : '全选',
          accelerator: 'CommandOrControl+A',
          click: () => options.onSelectAll(),
        },
      ],
    },
    {
      label: en ? 'View' : '显示',
      submenu: viewSubmenu,
    },
    {
      label: en ? 'Window' : '窗口',
      role: 'windowMenu',
      submenu: [
        { role: 'minimize', label: en ? 'Minimize' : '最小化' },
        { role: 'zoom', label: en ? 'Zoom' : '缩放' },
        { type: 'separator' },
        { role: 'front', label: en ? 'Bring All to Front' : '前置全部窗口' },
      ],
    },
    {
      label: en ? 'Help' : '帮助',
      role: 'help',
      submenu: [
        ...(options.onOpenLogs
          ? ([
              {
                label: en ? 'Open Logs Folder' : '打开日志目录',
                click: () => options.onOpenLogs?.(),
              },
            ] satisfies MenuItemConstructorOptions[])
          : []),
        ...(options.onOpenRepo
          ? ([
              {
                label: en ? 'CyberSlots on GitHub' : 'GitHub 仓库',
                click: () => options.onOpenRepo?.(),
              },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
  ];
}

/** Install the platform-appropriate application menu (`null` removes default menu on Win/Linux). */
export function installAppMenu(options: Omit<AppMenuOptions, 'platform'> & { platform?: NodeJS.Platform }): void {
  const platform = options.platform ?? process.platform;
  const template = buildAppMenuTemplate({ ...options, platform });
  if (!template) {
    Menu.setApplicationMenu(null);
    return;
  }
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
