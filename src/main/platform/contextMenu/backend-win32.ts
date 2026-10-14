/**
 * contextMenu/backend-win32.ts —— Windows 资源管理器右键菜单后端（注册表）。
 *
 * 行为与历史实现（`platform/contextMenu.ts`，契约 301）逐字一致，只是换成了统一的
 * `ContextMenuBackend` 接口：
 *  - 注册到当前用户分支 `HKCU\Software\Classes`，无需管理员 UAC；
 *  - 三处注册：文件夹自身 / 文件夹背景空白处 / 驱动器根目录；
 *  - 查询三态分流：退出码 1 = 确定未注册（missing），进程被杀/超时 = 查询失败（failed，
 *    重试一次后向前端透出 queryFailed 未知态，严禁谎报为关）；
 *  - 非 win32 优雅降级（supported: false）。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { app } from 'electron';

import { log } from '../../log/logger';
import {
  defaultContextMenuLabel,
  type ContextMenuBackend,
  type ContextMenuBackendStatus,
  type ContextMenuResult,
} from './core';
import { buildRegisteredCommand, resolveRegisteredExe } from './win32Exe';

const execFileAsync = promisify(execFile);

const SCOPE = 'platform.contextMenu';

/** 注册表项集合（统一生命周期维护）。 */
const REG_KEYS = [
  'HKCU\\Software\\Classes\\Directory\\shell\\CyberSlots',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell\\CyberSlots',
  'HKCU\\Software\\Classes\\Drive\\shell\\CyberSlots',
] as const;

/** `app.getAppPath()` 的容错取值（测试替身可能没有该方法）。 */
function appPathSafe(): string {
  try {
    return app?.getAppPath ? app.getAppPath() : process.cwd();
  } catch {
    return process.cwd();
  }
}

/**
 * 本次注册**应当**指向的启动 exe。
 *
 * 打包版就是自己；开发版优先取已构建的发布版 `CyberSlots.exe`（见 `win32Exe.ts`：
 * 注册开发态 Electron 会在 argv 里多带一个 appPath，是本轮「右键打开错目录」的根源），
 * 只有确实构建过才改目标，否则退回开发态命令（宁可用带 appPath 的形态，也不把菜单
 * 指向不存在的 exe —— 那是「点了没反应」且更难排查）。
 */
/**
 * 文件夹自身 / 驱动器根目录键用的字段码。
 *
 * 写成**未加引号**的 token 值：对账走 `commandArgs`（双引号是分隔符，返回的是去引号后的
 * token），引号形态由 `buildRegisteredCommand` 一侧负责，避免两处各写一遍引号规则。
 */
const FIELD_CODE_ITEM = '%1';

/**
 * 本次应当写入的启动目标的**全部**片段（唯一真源：写入与漂移对账都从这里取）。
 *
 * `appPath` 显式单列，**绝不复用 `args[0]` 表达**：2026-10-14 评审抓到的 blocker 正是
 * 「打包版下 `args[0]` 是字段码 `%1`，却被当成 appPath 传给写入函数」→ 写出
 * `"CyberSlots.exe" "%1" "%1"` 这种畸形命令，而判据又永远判它漂移（设置页黄标永远消不掉、
 * 每次启动都重写 9 个注册表值）。语义分列后，「把字段码当 appPath」在写法上就不再自然。
 */
interface ExpectedCommand {
  /** 启动 exe。 */
  exePath: string;
  /** 需要补写的 appPath（仅「开发态且无发布版产物」时存在）。 */
  appPath?: string;
  /** 对账基准：查询主键（`Directory\shell\CyberSlots\command`）的**去引号 token** 参数表。 */
  args: string[];
  /** 是否为开发态兜底形态（仅用于日志）。 */
  needsAppPath: boolean;
}

function expectedCommand(): ExpectedCommand {
  const release = resolveRegisteredExe({
    isPackaged: app?.isPackaged === true,
    execPath: process.execPath,
    appPath: appPathSafe(),
  });
  const appPath = release === undefined ? appPathSafe() : undefined;
  return {
    exePath: release ?? process.execPath,
    appPath,
    // 判据以**查询用的主键**为基准，故字段码固定为未加引号的 `%1`（引号由写入侧负责；
    // 背景键的 `%V` 由同一个 argToken 写法统一覆盖，不进对账口径）。
    args: appPath === undefined ? [FIELD_CODE_ITEM] : [appPath, FIELD_CODE_ITEM],
    needsAppPath: appPath !== undefined,
  };
}

/**
 * 取「注册表 command 值里该写什么」的**纯函数**形态（exe + appPath + 字段码 → 命令字符串）。
 *
 * 单独抽出来是为了让「写入」与「对账」共用同一套拼接规则，并能在 Windows 语义下单测：
 * 评审 blocker 的根因就是写入侧拿错了 appPath，而没有任何用例检查「写出去的东西能否被
 * 自己的判据判为已对齐」（round-trip）。
 */
export function buildCommandFromExpected(expected: ExpectedCommand, argToken: string): string {
  return buildRegisteredCommand(expected.exePath, argToken, expected.appPath);
}

/**
 * 从注册表命令里取出启动 exe 路径（`commandArgs` 的首段；命令恒为 `"exe" args…`）。
 */
export function extractCommandExe(command: string): string | undefined {
  return commandArgs(command)[0];
}

/**
 * 从注册表命令里切出参数表：命令恒以 `"exe"`（含引号）开头 —— 这是**我们自己**写进去
 * 的格式（见 `win32Exe.buildRegisteredCommand`），不是通用命令行解析。
 *
 * 刻意不复用 `xdgDesktopEntry.parseShellArgs`：那是 POSIX shell 语义（单引号、反斜杠
 * 转义），用在 Windows 路径上会把 `D:\demo` 的反斜杠吃掉（`\d` 不是转义序列）→ 分词
 * 结果错位。本函数只认双引号边界与空白分隔，足够区分「打包版 `"exe" "%1"`」与
 * 「开发态 `"exe" "appPath" "%1"`」两种形态。
 */
function commandArgs(command: string): string[] {
  const args: string[] = [];
  let i = 0;
  const n = command.length;
  while (i < n) {
    while (i < n && /\s/.test(command[i]!)) i++;
    if (i >= n) break;
    let token = '';
    if (command[i] === '"') {
      i++;
      while (i < n && command[i] !== '"') token += command[i++]!;
      if (i < n) i++; // 跳过收尾引号
    } else {
      while (i < n && !/\s/.test(command[i]!)) token += command[i++]!;
    }
    args.push(token);
  }
  return args;
}

/**
 * 注册命令是否与「本次应当写入的命令」漂移（漂移判据本体，纯函数）。
 *
 * **必须连同固有参数一起比对**，不能只比 exe：本轮 Windows 故障的坏条目与正确命令的
 * 唯一差别就是多了一个 `"<appPath>"` 参数 ——
 *
 *     坏："…\electron.exe" "D:\demo\cyberslots" "%1"
 *     对："…\electron.exe" "%1"
 *
 * 只比 exe 会把这两条判成「已对齐」→ **自愈永远不纠正**（旧实现用的是「命令字符串是否
 * 包含 execPath」，同样漏掉参数，是同一种病的另一种写法）。
 *
 * @param platform 路径大小写口径（win32 不敏感；其余保留差异）。显式可注入，
 *                 故本判据在 Linux 开发机上也能验 Windows 语义。
 */
export function win32CommandDrifted(
  command: string,
  expected: { exePath: string; args: readonly string[] },
  platform: string = process.platform,
): boolean {
  const parts = commandArgs(command);
  const registered = parts[0];
  if (!registered) return true;
  const same = (a: string, b: string): boolean =>
    platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!same(registered, expected.exePath)) return true;
  const rest = parts.slice(1);
  if (rest.length !== expected.args.length) return true;
  return rest.some((arg, i) => !same(arg, expected.args[i]!));
}

/** 获取图标路径（直接使用当前 exe 内嵌图标或资源 ico）。 */
export function resolveIconPath(): string {
  if (app?.isPackaged) {
    return `"${process.execPath}",0`;
  }
  const appPath = appPathSafe();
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
export async function queryWin32ContextMenu(preferredEnabled: boolean): Promise<ContextMenuBackendStatus> {
  const expected = expectedCommand();
  const currentPath = expected.exePath;
  let lookup = await lookupRegisteredCommand();
  // 查询失败重试一次吸收 reg.exe 瞬态卡顿；仍失败则如实报告未知态。
  if (lookup.state === 'failed') lookup = await lookupRegisteredCommand();
  if (lookup.state === 'failed') {
    log.warn(SCOPE, 'registry query failed; context menu state unknown', {});
    return { supported: true, enabled: preferredEnabled, pathMismatch: false, queryFailed: true, currentPath };
  }
  if (lookup.state === 'missing') {
    return { supported: true, enabled: false, pathMismatch: false, currentPath };
  }

  // 注册命令里的启动 exe 与「本次应当注册的目标」不一致 → 路径漂移（便携版换了目录、
  // 开发态从「无发布版产物」变成「有发布版产物」、或反过来）。判据本体见
  // `win32CommandDrifted`（纯函数，含「为什么不能做字符串包含」的说明）。
  const drifted = win32CommandDrifted(lookup.command, expected);
  if (drifted) {
    // 记下「注册的是什么 / 期望的是什么」：本轮故障（注册成开发态命令行、多带一个
    // appPath）与「开发态在有/无 dist/win-unpacked 之间反复」都靠这一行定位。
    log.info(SCOPE, 'context menu target drift detected', {
      registeredCommand: lookup.command,
      expectedExe: expected.exePath,
      expectedArgs: expected.args,
      expectedNeedsAppPath: expected.needsAppPath,
    });
  }
  return {
    supported: true,
    enabled: true,
    pathMismatch: drifted,
    registeredPath: lookup.command,
    currentPath,
  };
}

/** 注册系统右键菜单（支持中英文文案）。 */
export async function enableWin32ContextMenu(label: string): Promise<ContextMenuResult> {
  const menuText = label.trim() || defaultContextMenuLabel('zh');
  const iconPath = resolveIconPath();
  const target = expectedCommand();
  if (target.needsAppPath) {
    // 开发态且没有已构建的发布版：只能退回 `electron.exe "<appPath>" "%1"`。
    // 这条命令的 argv 里会多一个 appPath（目标目录解析必须排除它，见 externalFolderTarget），
    // 属于「能用但形态不理想」—— 打包一次即可自动切到发布版。
    log.warn(SCOPE, 'context menu registered against dev electron (no packaged build found)', {
      execPath: process.execPath,
      appPath: target.appPath,
    });
  }

  try {
    for (const baseKey of REG_KEYS) {
      const isBackground = baseKey.includes('Background');
      const argToken = isBackground ? '"%V"' : '"%1"';
      // 三个键位共用**同一次**快照：中途 dist 产物出现/消失也不会写出两份不一致的命令。
      // 注意 appPath 走显式的 target.appPath —— 传 target.args[0] 会在打包版下把字段码
      // 当 appPath 写出去（评审 blocker：`"exe" "%1" "%1"`）。
      const command = buildCommandFromExpected(target, argToken);

      // 1. 设置菜单显示文本 (Default)
      await runReg(['add', baseKey, '/ve', '/d', menuText, '/f']);
      // 2. 设置图标
      await runReg(['add', baseKey, '/v', 'Icon', '/d', iconPath, '/f']);
      // 3. 设置执行命令
      await runReg(['add', `${baseKey}\\command`, '/ve', '/d', command, '/f']);
    }

    log.info(SCOPE, 'context menu enabled successfully in HKCU', {
      menuText,
      execPath: target.exePath,
      processExecPath: process.execPath,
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
export async function disableWin32ContextMenu(): Promise<ContextMenuResult> {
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

/** Windows 后端（驱动）。 */
export function createWin32Backend(): ContextMenuBackend {
  return {
    id: 'win32-registry',
    scope: SCOPE,
    supported: () => process.platform === 'win32',
    displayName: (lang) => (lang === 'en' ? 'Windows Explorer' : 'Windows 资源管理器'),
    probeStatus: (preferredEnabled) => queryWin32ContextMenu(preferredEnabled),
    enable: (lang) => enableWin32ContextMenu(defaultContextMenuLabel(lang)),
    disable: () => disableWin32ContextMenu(),
  };
}

/** 注册表三处键位（测试与排查用的只读视图）。 */
export const WIN32_REG_KEYS = REG_KEYS;
