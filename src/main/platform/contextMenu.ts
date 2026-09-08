/**
 * contextMenu.ts —— Windows 资源管理器「通过 CyberSlots 打开」右键菜单管理模块。
 *
 * 针对免安装绿色版/便携版与安装版统一管理：
 * - 注册至当前用户注册表分支（HKCU\Software\Classes），无需管理员 UAC 提权。
 * - 注册位置包括：
 *     1) 文件夹自身右键：Directory\shell\CyberSlots
 *     2) 文件夹背景空白处右键：Directory\Background\shell\CyberSlots
 *     3) 驱动器根目录右键：Drive\shell\CyberSlots
 * - 支持检测绿色版移动目录后的路径漂移（pathMismatch），并提供一键重新对齐更新。
 * - 非 win32 环境优雅降级（supported: false）。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';

import { log } from '../log/logger';
import type { ContextMenuStatus } from '../../shared/types';

const execFileAsync = promisify(execFile);

const SCOPE = 'platform.contextMenu';

/** 注册表项集合（统一生命周期维护）。 */
const REG_KEYS = [
  'HKCU\\Software\\Classes\\Directory\\shell\\CyberSlots',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell\\CyberSlots',
  'HKCU\\Software\\Classes\\Drive\\shell\\CyberSlots',
] as const;


/** 获取当前启动命令（区分打包版与开发版）。 */
function buildLaunchCommand(argToken: string): string {
  if (app?.isPackaged) {
    return `"${process.execPath}" ${argToken}`;
  }
  const appPath = app?.getAppPath ? app.getAppPath() : process.cwd();
  return `"${process.execPath}" "${appPath}" ${argToken}`;
}

/** 获取图标路径（直接使用当前 exe 内嵌图标或资源 ico）。 */
function resolveIconPath(): string {
  if (app?.isPackaged) {
    return `"${process.execPath}",0`;
  }
  const appPath = app?.getAppPath ? app.getAppPath() : process.cwd();
  const icoPath = join(appPath, 'resources', 'icon.ico');
  if (existsSync(icoPath)) {
    return `"${icoPath}"`;
  }
  return `"${process.execPath}",0`;
}

/** 执行 reg.exe 辅助函数。 */
async function runReg(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('reg.exe', args, { windowsHide: true, timeout: 10_000 });
}

/** 查询当前右键菜单注册状态。 */
export async function getContextMenuStatus(): Promise<ContextMenuStatus> {
  const supported = process.platform === 'win32';
  const appPath = app?.getAppPath ? app.getAppPath() : process.cwd();
  const currentPath = app?.isPackaged ? process.execPath : join(appPath, 'resources');
  if (!supported) {
    return {
      supported: false,
      enabled: false,
      pathMismatch: false,
      currentPath,
    };
  }

  try {
    // 查询主键 command
    const queryKey = `${REG_KEYS[0]}\\command`;
    const { stdout } = await runReg(['query', queryKey, '/ve']);
    // 匹配 stdout 中的默认值: REG_SZ    <command>
    const match = /REG_SZ\s+(.+)$/m.exec(stdout);
    if (!match || !match[1]) {
      return {
        supported: true,
        enabled: false,
        pathMismatch: false,
        currentPath,
      };
    }

    const registeredCommand = match[1].trim();
    const expectedCommand = buildLaunchCommand('"%1"');
    // 如果包含的 exe 路径与当前 process.execPath 不一致，则视为路径漂移
    const currentExeLower = process.execPath.toLowerCase();
    const isPathMatched = registeredCommand.toLowerCase().includes(currentExeLower);

    return {
      supported: true,
      enabled: true,
      pathMismatch: !isPathMatched,
      registeredPath: registeredCommand,
      currentPath,
    };
  } catch (err) {
    // reg.exe query 返回码 1 表示键不存在，属正常未启用状态
    return {
      supported: true,
      enabled: false,
      pathMismatch: false,
      currentPath,
    };
  }
}

/** 注册系统右键菜单（支持中英文文案）。 */
export async function enableContextMenu(label?: string): Promise<{ success: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return { success: false, error: 'Platform not supported' };
  }

  const menuText = label?.trim() || '通过 CyberSlots 打开';
  const iconPath = resolveIconPath();

  try {
    for (const baseKey of REG_KEYS) {
      const isBackground = baseKey.includes('Background');
      const argToken = isBackground ? '"%V"' : '"%1"';
      const command = buildLaunchCommand(argToken);

      // 1. 设置菜单显示文本 (Default)
      await runReg(['add', baseKey, '/ve', '/d', menuText, '/f']);
      // 2. 设置图标
      await runReg(['add', baseKey, '/v', 'Icon', '/d', iconPath, '/f']);
      // 3. 设置执行命令
      await runReg(['add', `${baseKey}\\command`, '/ve', '/d', command, '/f']);
    }

    log.info(SCOPE, 'context menu enabled successfully in HKCU', {
      menuText,
      execPath: process.execPath,
      isPackaged: app?.isPackaged ?? false,
    });
    return { success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(SCOPE, 'failed to enable context menu', { error: message }, err);
    return { success: false, error: message };
  }
}

/** 注销系统右键菜单。 */
export async function disableContextMenu(): Promise<{ success: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return { success: false, error: 'Platform not supported' };
  }

  try {
    for (const baseKey of REG_KEYS) {
      try {
        await runReg(['delete', baseKey, '/f']);
      } catch {
        // 键可能本就不存在，静默跳过
      }
    }

    log.info(SCOPE, 'context menu disabled successfully in HKCU', {});
    return { success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(SCOPE, 'failed to disable context menu', { error: message }, err);
    return { success: false, error: message };
  }
}
