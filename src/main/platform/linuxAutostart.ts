/**
 * linuxAutostart.ts —— Linux 桌面端开机自启（XDG Autostart 规范）。
 *
 * 为什么不用 Electron 的 `app.setLoginItemSettings`：该 API 官方只支持 macOS / Windows，
 * Linux 上是 no-op（`getLoginItemSettings().openAtLogin` 恒 false），所以自启只能自己
 * 按 XDG Desktop Entry 规范往 `$XDG_CONFIG_HOME/autostart/`（缺省 `~/.config/autostart/`）
 * 写条目 —— 这正是 GNOME / KDE / XFCE 的「启动应用程序」面板读写的同一份文件，
 * 用户在系统侧看到的开关与设置页开关因此是同一个真源。
 *
 * 三个必须守住的坑（均在本机 AppImage 产物上核对过）：
 *  1. **执行路径必须取 `process.env.APPIMAGE`**：AppImage 运行时把 `process.execPath`
 *     指向 `/tmp/.mount_XXXXXX/cyberslots`（每次运行都变的 FUSE 挂载点），写进自启动
 *     等于下次登录指向一个不存在的路径。拿不到 APPIMAGE 又落在一次性挂载点时必须
 *     **放弃写入**（宁可不支持，也不写坏条目）。
 *  2. **AppImage 必须带 `--no-sandbox`**：FUSE 挂载里的 chrome-sandbox 不可能 setuid，
 *     Ubuntu 24.04 起又默认限制非特权 user namespace —— 登录时静默启动失败是最难排查
 *     的形态。electron-builder 生成的 `cyberslots.desktop` 也是
 *     `Exec=AppRun --no-sandbox %U`，这里与之对齐；非 AppImage（解包/安装版）不加，
 *     避免无谓降权。
 *  3. **AppImage 文件名带版本号**：`CyberSlots-0.1.0-linux-x86_64.AppImage` 升级后文件名
 *     就变了，旧条目会指向不存在的文件，所以启动期必须**幂等自愈** Exec（见
 *     `healLinuxAutostart`），且绝不复活用户已在系统侧停用的条目。
 *
 * 第四个坑在 `Exec` 的转义上，也是唯一「照规范字面写反而不可用」的地方：GLib 的 GKeyFile
 * 先做字符串层反转义（`\$`、`` \` ``、`\"` 在这里是硬错误），`g_shell_parse_argv` 才做 Exec
 * 层反转义 —— 因此必须**两层叠加**转义，细节与实测证据见 `escapeExecArg`。
 *
 * 停用语义：**直接删文件**。GNOME 用 `X-GNOME-Autostart-enabled=false`、KDE/XFCE 用
 * `Hidden=true` 表达停用，删掉对全部 DE 一致生效（对齐 Windows 侧「关就是关」）；
 * 读取状态时两种停用键都认，用户在系统面板里关掉的不会被我们悄悄改回开启。
 */

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { app } from 'electron';

import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';
// XDG 语法层（Exec 两层转义 / GKeyFile 反转义）的唯一真源：自启动条目与右键菜单
// 条目共用同一份实现，避免「两处各写一遍、改一处漏一处」的行为漂移。
import {
  buildGKeyFileExecLine,
  escapeGKeyFileExecArg,
  parseGKeyFileExecArgs,
} from './xdgDesktopEntry';

/** 品牌名：既是 desktop 文件的 `Name=`，也是文件名主体（对齐契约 166 的品牌值名纪律）。 */
export const AUTOSTART_ENTRY_NAME = 'CyberSlots';
/** `~/.config/autostart/` 下的文件名（同一 appId 只允许一份条目，便于幂等覆盖）。 */
export const AUTOSTART_FILE_NAME = 'cyberslots.desktop';

/** 自启动条目的启动目标：可执行路径 + 附加参数。 */
export interface LaunchTarget {
  /** 写入 `Exec=` 的可执行文件路径。 */
  execPath: string;
  /** 附加参数（AppImage 场景为 `--no-sandbox`）。 */
  args: string[];
  /** 目标形态，仅用于日志与用例判别。 */
  kind: 'appimage' | 'binary';
}

/**
 * 单个 Exec 参数写入文件时的**两层**转义（顺序不可颠倒）：
 *  ① Exec 层：按 Desktop Entry 规范加引号并转义引号内的 `"`、`` ` ``、`$`、`\`；
 *  ② GKeyFile 层：**每个反斜杠再翻倍** —— GLib 的 GKeyFile 先做一次字符串层反转义，之后才把
 *     值交给 `g_shell_parse_argv` 做 Exec 层反转义；且 `\$`、`` \` ``、`\"` 在 GKeyFile 里是
 *     **硬错误**（整条条目直接加载失败），只有 `\\` 是合法转义。
 *
 * 实测（2026-10-11，本机 GLib 2.x + `Gio.DesktopAppInfo.launch()` 真启动，逐字符对照 argv）：
 *  - 只做 ①（规范字面写法）：路径含 `"`/`$`/反引号时 gio **拒绝加载**
 *    （`Key file contains key "Exec" which has a value that cannot be interpreted`），
 *    含 `\` 时靠「双引号内 `\s` 不转义」侥幸通过 —— 即「按规范写」反而在真实 DE 上不可用；
 *  - ①+②：空格、单引号、双引号、`$`、反引号、反斜杠六类字符的 argv 逐字正确。
 *
 * `%` **一律不写**（含 `%` 的路径直接判为不支持，见 `resolveLaunchTarget`）：GLib 在加载期按
 * **字面路径**做存在性检查、在启动期才做字段码展开，于是两种写法都是坏的 —— 实测
 * （真实文件名为 `100%/CyberSlots.AppImage`）：写 `%%` → gio 拒绝加载（找不到字面
 * `100%%/…`）；写 raw `%` → 启动时 `%/C` 被当成字段码吃掉，实际去执行
 * `100CyberSlots.AppImage`（指向错程序，且登录时失败无人看见）。这类路径在 Linux 桌面端
 * 没有可表达形式，故宁可不写条目。
 */
export const escapeExecArg = escapeGKeyFileExecArg;

/** 拼 `Exec=` 行（程序 + 参数逐个转义后以空格连接）——共享语法层的别名。 */
export function buildExecLine(execPath: string, args: readonly string[] = []): string {
  return buildGKeyFileExecLine([execPath, ...args]);
}

/**
 * 解析自启动条目的启动目标。
 *
 * `APPIMAGE` 由 AppImage 运行时注入，指向**外层 .AppImage 文件本体**（稳定、可执行），
 * 是唯一正确的落盘路径；`process.execPath` 在 AppImage 下是临时挂载点，只能作为
 * 解包/安装版的兜底。落在 `.mount_*` 一次性挂载点却拿不到 APPIMAGE 时返回 null ——
 * 此时宁可不支持，也不能写出一条下次登录必然失败的条目。路径含 `%` 时同样放弃
 * （见 `escapeExecArg`：GLib 下 `%` 两种写法都会指向错程序或直接加载失败）。
 */
export function resolveLaunchTarget(
  env: Record<string, string | undefined>,
  execPath: string,
): LaunchTarget | null {
  const appImage = env.APPIMAGE?.trim();
  const path = appImage || execPath;
  if (!appImage && /[/\\]\.mount_[^/\\]+[/\\]/.test(execPath)) return null;
  if (path.includes('%')) return null;
  return appImage
    ? { execPath: appImage, args: ['--no-sandbox'], kind: 'appimage' }
    : { execPath, args: [], kind: 'binary' };
}

/** 生成自启动条目正文（`Exec` 已按规范转义；末尾保留换行便于人工编辑）。 */
export function buildAutostartEntry(target: LaunchTarget): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${AUTOSTART_ENTRY_NAME}`,
    `Exec=${buildExecLine(target.execPath, target.args)}`,
    'Terminal=false',
    'Icon=cyberslots',
    'Categories=Utility;',
    `StartupWMClass=${AUTOSTART_ENTRY_NAME}`,
    'StartupNotify=false',
    // GNOME 侧显式声明启用（GNOME 的「启动应用程序」用该键表达停用）；KDE/XFCE 认 Hidden。
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/**
 * 读取 `[Desktop Entry]` 组的键值（忽略注释与其它组）。
 *
 * 重复键**后见覆盖先见** —— 与 GLib `GKeyFile`（GNOME/XFCE 读同一份文件的实现）一致，
 * 这样「我们判它停用」与「DE 实际按停用执行」不会分叉；先见优先会在「用户在文件末尾
 * 追加 `Hidden=true`」这类手改场景下把已停用的条目判成启用，进而被自愈重新打开。
 */
function readDesktopEntryKeys(text: string): Map<string, string> {
  const keys = new Map<string, string>();
  let inGroup = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inGroup = line === '[Desktop Entry]';
      continue;
    }
    if (!inGroup) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    keys.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return keys;
}

/**
 * 条目是否处于启用态：`Hidden=true`（KDE/XFCE/GNOME 通用停用键）与
 * `X-GNOME-Autostart-enabled=false`（GNOME 停用键）任一命中即视为用户已停用。
 */
export function parseAutostartEnabled(text: string): boolean {
  const keys = readDesktopEntryKeys(text);
  if ((keys.get('Hidden') ?? '').toLowerCase() === 'true') return false;
  if ((keys.get('X-GNOME-Autostart-enabled') ?? '').toLowerCase() === 'false') return false;
  return true;
}

/**
 * 反解 `Exec=` 的参数列表 —— 与 `escapeExecArg` 严格互逆，顺序也相反：
 *  ① GKeyFile 字符串层：`\\` → `\`（GLib 先做这一层，且只认 `\\` 这一种反斜杠转义）；
 *  ② Exec 层：按 `g_shell_parse_argv` 的语义分词 —— 双引号内只有 `"`、`` ` ``、`$`、`\`
 *     前的反斜杠是转义（其余字符前的反斜杠是字面量），引号外任意字符前的反斜杠都转义。
 * 仅用于「条目指向的路径是否已漂移」的对账，不追求字段码语义完整（字段码路径在
 * `resolveLaunchTarget` 已被判为不支持）。
 */
export function parseExecArgs(exec: string): string[] {
  return parseGKeyFileExecArgs(exec);
}

/** 条目里的启动目标是否与当前进程的运行路径/参数不一致（不一致即需要自愈重写）。 */
export function needsExecRefresh(text: string, target: LaunchTarget): boolean {
  const exec = readDesktopEntryKeys(text).get('Exec');
  if (!exec) return true;
  const args = parseExecArgs(exec);
  const want = [target.execPath, ...target.args];
  return args.length !== want.length || args.some((arg, i) => arg !== want[i]);
}

/** 自启动条目路径：`app.getPath('appData')` 在 Linux 上即 `$XDG_CONFIG_HOME` 或 `~/.config`。 */
export function linuxAutostartFilePath(): string {
  return join(app.getPath('appData'), 'autostart', AUTOSTART_FILE_NAME);
}

/** 读取条目文本；不存在/不可读返回 null（不可读按「未启用」处理，不抛给调用方）。 */
function readEntry(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 当前系统侧是否已启用本程序的开机自启（条目存在且未被停用）。 */
export function linuxAutostartEnabled(): boolean {
  const text = readEntry(linuxAutostartFilePath());
  return text === null ? false : parseAutostartEnabled(text);
}

/**
 * 开关开机自启：开启 = 原子写入条目（契约 298），关闭 = 删除条目。
 * 返回操作后的真实状态（写入失败时即为 false，调用方据此如实回显，不谎报为开）。
 */
export function setLinuxAutostartEnabled(enabled: boolean): boolean {
  const file = linuxAutostartFilePath();
  if (!enabled) {
    try {
      rmSync(file, { force: true });
      log.info('app.autostart', 'linux autostart disabled', { file });
    } catch (err) {
      log.warn('app.autostart', 'linux autostart disable failed', { file }, err);
    }
    return linuxAutostartEnabled();
  }
  const target = resolveLaunchTarget(process.env, process.execPath);
  if (!target) {
    log.warn('app.autostart', 'linux autostart skipped: ephemeral exec path', {
      execPath: process.execPath,
    });
    return linuxAutostartEnabled();
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomicSync(file, buildAutostartEntry(target));
    log.info('app.autostart', 'linux autostart enabled', {
      file,
      kind: target.kind,
      exec: target.execPath,
    });
  } catch (err) {
    log.error('app.autostart', 'linux autostart enable failed', { file }, err);
  }
  return linuxAutostartEnabled();
}

/**
 * 启动期幂等自愈（对齐 Windows 侧 `migrateLoginItem` 的定位）：
 * 条目存在且处于启用态、但 `Exec` 与当前运行路径/参数不一致时（AppImage 升级后文件名
 * 变化、用户把 AppImage 挪了目录）重写为新路径；条目不存在或已被用户停用则一概不触碰
 * （不创建、不复活）。返回是否真的重写过，便于用例判别幂等性。
 */
export function healLinuxAutostart(): boolean {
  if (!app.isPackaged) return false;
  const file = linuxAutostartFilePath();
  const text = readEntry(file);
  if (text === null) return false;
  if (!parseAutostartEnabled(text)) return false;
  const target = resolveLaunchTarget(process.env, process.execPath);
  if (!target || !needsExecRefresh(text, target)) return false;
  try {
    writeFileAtomicSync(file, buildAutostartEntry(target));
    log.info('app.autostart', 'linux autostart exec refreshed', {
      file,
      kind: target.kind,
      exec: target.execPath,
    });
    return true;
  } catch (err) {
    log.warn('app.autostart', 'linux autostart exec refresh failed', { file }, err);
    return false;
  }
}
