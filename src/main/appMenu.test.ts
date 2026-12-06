import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isReady: () => true },
  Menu: { buildFromTemplate: vi.fn((tpl) => tpl), setApplicationMenu: vi.fn() },
}));

import { installAppMenu, buildAppMenuTemplate, routeSelectAll } from './appMenu';
import { Menu } from 'electron';

describe('appMenu', () => {
  it('returns null on win32 and linux so frameless windows stay menu-free', () => {
    const handlers = { onOpenSettings: vi.fn(), onNewChat: vi.fn(), onRestart: vi.fn(), onSelectAll: vi.fn() };
    expect(buildAppMenuTemplate({ platform: 'win32', isDev: true, lang: 'en', ...handlers })).toBeNull();
    expect(buildAppMenuTemplate({ platform: 'linux', isDev: true, lang: 'zh', ...handlers })).toBeNull();
  });

  it('builds macOS menu with Edit clipboard roles, Cmd+, Settings, and DevTools only in dev', () => {
    const onOpenSettings = vi.fn();
    const onNewChat = vi.fn();
    const onRestart = vi.fn();
    const onSelectAll = vi.fn();
    const onOpenLogs = vi.fn();
    const onOpenRepo = vi.fn();

    const prod = buildAppMenuTemplate({
      platform: 'darwin',
      isDev: false,
      lang: 'en',
      onOpenSettings,
      onNewChat,
      onRestart,
      onSelectAll,
      onOpenLogs,
      onOpenRepo,
    })!;
    expect(prod.map((m) => m.label)).toEqual(['CyberSlots', 'File', 'Edit', 'View', 'Window', 'Help']);

    const appSubmenu = prod[0]!.submenu as Electron.MenuItemConstructorOptions[];
    const settingsItem = appSubmenu.find((i) => i.accelerator === 'CommandOrControl+,');
    expect(settingsItem?.label).toBe('Settings…');
    (settingsItem?.click as (() => void) | undefined)?.();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    const fileSubmenu = prod[1]!.submenu as Electron.MenuItemConstructorOptions[];
    const newSessionItem = fileSubmenu.find((i) => i.accelerator === 'CommandOrControl+N');
    (newSessionItem?.click as (() => void) | undefined)?.();
    expect(onNewChat).toHaveBeenCalledTimes(1);

    const editSubmenu = prod[2]!.submenu as Electron.MenuItemConstructorOptions[];
    expect(editSubmenu.map((i) => i.role).filter(Boolean)).toEqual([
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'pasteAndMatchStyle',
      'delete',
    ]);
    const selectAllItem = editSubmenu.find((i) => i.accelerator === 'CommandOrControl+A');
    (selectAllItem?.click as (() => void) | undefined)?.();
    expect(onSelectAll).toHaveBeenCalledTimes(1);

    const prodView = prod[3]!.submenu as Electron.MenuItemConstructorOptions[];
    expect(prodView.some((i) => i.role === 'toggleDevTools')).toBe(false);

    const dev = buildAppMenuTemplate({
      platform: 'darwin',
      isDev: true,
      lang: 'zh',
      onOpenSettings,
      onNewChat,
      onRestart,
      onSelectAll,
      onOpenLogs,
      onOpenRepo,
    })!;
    const devView = dev[3]!.submenu as Electron.MenuItemConstructorOptions[];
    expect(devView.some((i) => i.role === 'toggleDevTools')).toBe(true);
    expect(prod[4]).toMatchObject({ label: 'Window', role: 'windowMenu' });
    expect(prod[5]).toMatchObject({ label: 'Help', role: 'help' });
    const helpSubmenu = prod[5]!.submenu as Electron.MenuItemConstructorOptions[];
    expect(helpSubmenu.map((i) => i.label)).toEqual(['Open Logs Folder', 'CyberSlots on GitHub']);
    (helpSubmenu[0]?.click as (() => void) | undefined)?.();
    (helpSubmenu[1]?.click as (() => void) | undefined)?.();
    expect(onOpenLogs).toHaveBeenCalledTimes(1);
    expect(onOpenRepo).toHaveBeenCalledTimes(1);
    expect(dev[5]).toMatchObject({ label: '帮助', role: 'help' });
  });

  it('installAppMenu clears menu on win32 and builds/installs native menu on darwin', () => {
    const handlers = { onOpenSettings: vi.fn(), onNewChat: vi.fn(), onRestart: vi.fn(), onSelectAll: vi.fn() };
    const setMock = vi.mocked(Menu.setApplicationMenu);
    const buildMock = vi.mocked(Menu.buildFromTemplate);
    setMock.mockClear();
    buildMock.mockClear();

    installAppMenu({ platform: 'win32', isDev: false, lang: 'en', ...handlers });
    expect(buildMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(null);

    installAppMenu({ platform: 'darwin', isDev: false, lang: 'zh', ...handlers });
    expect(buildMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenCalledTimes(2);
    expect(setMock.mock.calls[1]![0]).not.toBeNull();
  });

  it('routeSelectAll 只对主窗走作用域事件，其他 WebContents 直接原生全选', () => {
    const main = { isDestroyed: () => false, send: vi.fn(), selectAll: vi.fn() };
    const embedded = { isDestroyed: () => false, send: vi.fn(), selectAll: vi.fn() };
    routeSelectAll(main, main);
    expect(main.send).toHaveBeenCalledWith('app:select-all');
    expect(main.selectAll).not.toHaveBeenCalled();
    routeSelectAll(embedded, main);
    expect(embedded.selectAll).toHaveBeenCalledTimes(1);
    expect(embedded.send).not.toHaveBeenCalled();
  });
});
