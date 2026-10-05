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
 * - 查询三态区分「键不存在（reg 退出码 1）」与「查询失败（超时/被拦截，queryFailed）」，
 *   未知态回退用户偏好展示，不谎报为关。
 * - 启动自愈（ensureContextMenuRegistration）：偏好开启但键被清理误删/换机丢失/路径
 *   漂移时静默重注册。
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

/** reg 查询三态：found = 已注册并解析出命令；missing = 键/值不存在（确定未启用）；
 *  failed = 查询本身失败（超时被杀/被安全软件拦截/无法执行），状态未知。 */
type RegLookup = { state: 'found'; command: string } | { state: 'missing' } | { state: 'failed' };

/** 查询主键 command 的默认值。reg.exe 查不到键时以退出码 1 结束 —— 必须与超时被杀
 *  （killed / 其他退出码 / ENOENT）区分开：前者是确定的「未启用」，后者是未知态。 */
async function lookupRegisteredCommand(): Promise<RegLookup> {
  try {
    const { stdout } = await runReg(['query', `${REG_KEYS[0]}\\command`, '/ve']);
    // 匹配 stdout 中的默认值: REG_SZ    <command>
    const match = /REG_SZ\s+(.+)$/m.exec(stdout);
    return match?.[1] ? { state: 'found', command: match[1].trim() } : { state: 'missing' };
  } catch (err) {
    // execFile 失败时 error.code = 退出码（1 = 键不存在）；超时被杀时 killed=true、
    // code 为 null/SIGTERM；无法执行时 code 为 'ENOENT' 字符串 —— 后两者均属未知态。
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    return code === 1 ? { state: 'missing' } : { state: 'failed' };
  }
}

/** 查询当前右键菜单注册状态。preferredEnabled 仅在查询失败（状态未知）时作 enabled
 *  的回退展示值，并带 queryFailed 标记 —— 严禁把未知态谎报成「关」。 */
export async function getContextMenuStatus(preferredEnabled?: boolean): Promise<ContextMenuStatus> {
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

  let lookup = await lookupRegisteredCommand();
  // 查询失败重试一次吸收 reg.exe 瞬态卡顿；仍失败则如实报告未知态。
  if (lookup.state === 'failed') lookup = await lookupRegisteredCommand();
  if (lookup.state === 'failed') {
    log.warn(SCOPE, 'registry query failed; context menu state unknown', {});
    return {
      supported: true,
      enabled: preferredEnabled === true,
      pathMismatch: false,
      currentPath,
      queryFailed: true,
    };
  }
  if (lookup.state === 'missing') {
    return {
      supported: true,
      enabled: false,
      pathMismatch: false,
      currentPath,
    };
  }

  // 如果包含的 exe 路径与当前 process.execPath 不一致，则视为路径漂移
  const isPathMatched = lookup.command.toLowerCase().includes(process.execPath.toLowerCase());
  return {
    supported: true,
    enabled: true,
    pathMismatch: !isPathMatched,
    registeredPath: lookup.command,
    currentPath,
  };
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

/** 右键菜单显示文案（随应用语言，中英文）。 */
export function contextMenuLabel(lang: string): string {
  return lang === 'en' ? 'Open with CyberSlots' : '通过 CyberSlots 打开';
}

/**
 * 启动自愈：用户偏好开启，但注册表键被清理/安全软件误删或换机丢失（或路径漂移失配）
 * 时静默重注册对齐。查询失败（状态未知）不动注册表；dev（未打包）不写注册表防污染；
 * 任何失败只记日志，绝不阻塞启动。
 */
export async function ensureContextMenuRegistration(preferredEnabled: boolean, lang: string): Promise<void> {
  if (process.platform !== 'win32' || !app?.isPackaged || !preferredEnabled) return;
  try {
    const status = await getContextMenuStatus(true);
    if (status.queryFailed || (status.enabled && !status.pathMismatch)) return;
    const res = await enableContextMenu(contextMenuLabel(lang));
    if (res.success) {
      log.info(SCOPE, 'context menu self-healed on startup', {
        wasEnabled: status.enabled,
        pathMismatch: status.pathMismatch,
      });
    } else {
      log.warn(SCOPE, 'context menu self-heal failed', { error: res.error });
    }
  } catch (err) {
    log.error(SCOPE, 'context menu self-heal crashed', undefined, err);
  }
}
