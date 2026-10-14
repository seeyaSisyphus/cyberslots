/**
 * contextMenu/backends/desktopAction.ts —— 通用「桌面动作（Desktop Action）」后端。
 *
 * 适用面最广的一档：把 `[Desktop Action …]` 段挂到应用自己的
 * `~/.local/share/applications/cyberslots.desktop` 上。GNOME Files（Nautilus）、
 * Budgie、Pantheon 等 GIO/GLib 系的文件管理器读这份文件，KDE/Pantheon 也兼容。
 *
 * 为什么不「整文件重写」（与 KDE/Nemo 后端的关键差异）：这个 `.desktop` 很可能同时是
 * **应用启动器条目**（用户从应用菜单启动 CyberSlots 就靠它）。整文件重写会覆盖用户或
 * 安装器写进去的 `Exec`（例如包装过 PATH 的 `env PATH=…`、或发行版安装器的路径）。
 * 因此这里只做**增量编辑**：
 *   · 已有文件 → 解析后只加/删我们的动作；`Actions=` 列表也按项增删，其余键原样保留；
 *   · 没有文件 → 创建一份最小可用的启动器条目（打包版才写，dev 不污染用户菜单）。
 * 摘除动作时若发现「这份文件只剩我们创建的东西」，连文件一起删掉，不留空壳。
 *
 * `Exec` 用 `$APPIMAGE` 变量展开：AppImage 升级后文件名从 `CyberSlots-0.1.0-…` 变成
 * `0.1.1-…`，写死绝对路径会指向不存在的文件，而 `$APPIMAGE` 由 AppImage 运行时注入、
 * 永远指向当前本体 —— 这是唯一不需要自愈重写的写法（自愈逻辑仍保留，兜底非 AppImage 形态）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log } from '../../../log/logger';
import { writeFileAtomicSync } from '../../../util/atomicFile';
import {
  escapeGKeyFileExecArg,
  escapeGKeyFileValue,
  getSectionValue,
  parseDesktopEntry,
  parseGKeyFileExecArgs,
  parseListValue as parseActionsList,
  removeSection,
  serializeDesktopEntry,
  setSectionValue,
  stableActionId,
  withAction,
  withoutAction,
} from '../../xdgDesktopEntry';
import { defaultContextMenuLabel } from '../core';
import type { ContextMenuBackend, ContextMenuBackendStatus, ContextMenuResult } from '../core';
import { iconValueFor, launchCommandFor, type ContextMenuEnv } from '../env';

const SCOPE = 'platform.contextMenu.desktopAction';

/** 桌面条目文件名（与 electron-builder-linux.yml 的 executableName 对齐）。 */
export const DESKTOP_FILE_NAME = 'cyberslots.desktop';
/** 动作 id 前缀（后缀由启动路径派生，保证 AppImage 换路径后 id 仍然稳定可复现）。 */
export const DESKTOP_ACTION_PREFIX = 'OpenWithCyberSlots';

/** 桌面条目路径（`$XDG_DATA_HOME/applications/...`，缺省 `~/.local/share`）。 */
export function desktopActionPath(env: ContextMenuEnv, dataHome?: string): string | null {
  const base = dataHome ?? (env.home ? join(env.home, '.local', 'share') : undefined);
  return base ? join(base, 'applications', DESKTOP_FILE_NAME) : null;
}

/**
 * 动作 id 的**稳定身份**：AppImage 场景必须用外层 `.AppImage` 路径，**绝不能**用
 * `process.execPath` —— 后者在 AppImage 下是 `/tmp/.mount_XXXXXX/cyberslots`，每次运行
 * 都不同，会让动作 id 每次启动都变，进而在 `.desktop` 里堆出一串孤儿动作段
 * （2026-10-11 本机 AppImage 实测踩到）。
 */
export function desktopActionIdentity(env: ContextMenuEnv): string {
  return env.appImage?.trim() || env.execPath;
}

/** 本后端的动作 id（由启动路径的稳定身份派生）。 */
export function desktopActionId(identity: string): string {
  return stableActionId(DESKTOP_ACTION_PREFIX, identity);
}

/** 动作段里 `Exec` 的取值：AppImage 走 `$APPIMAGE` 变量，否则写死绝对路径。 */
export function desktopActionExecValue(command: {
  execPath: string;
  args: readonly string[];
  appImage: string | undefined;
}): string {
  const program = command.appImage
    ? ['$APPIMAGE', ...command.args]
    : [command.execPath, ...command.args];
  return [...program, '%f'].map(escapeGKeyFileExecArg).join(' ');
}

/** 最小启动器条目（文件不存在时创建；只写跨桌面通用的键）。 */
function buildLauncherEntry(options: {
  menuText: string;
  exec: string;
  icon?: string;
  actionId: string;
}): string {
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${escapeGKeyFileValue('CyberSlots')}`,
    `Comment=${escapeGKeyFileValue(options.menuText)}`,
    `Exec=${options.exec}`,
    ...(options.icon ? [`Icon=${options.icon}`] : []),
    'Terminal=false',
    'Categories=Utility;',
    'StartupWMClass=CyberSlots',
    `Actions=${options.actionId};`,
    '',
    `[Desktop Action ${options.actionId}]`,
    `Name=${escapeGKeyFileValue(options.menuText)}`,
    `Exec=${options.exec}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * 摘除后是否只剩「**由我们创建**的骨架」——是则连文件一起删掉，不留空壳启动器。
 *
 * ⚠️ 这是本模块最危险的一处（2026-10-11 真机探针实测踩到）：判据不能只认「键都在白名单内」。
 * 用户/安装器写的启动器条目恰好也只用那些键（Type/Name/Comment/Exec/Icon/Terminal/
 * Categories/StartupWMClass），只按白名单判会**把用户的启动器整个删掉**（本机
 * `~/.local/share/applications/cyberslots.desktop` 被误删，是靠人工恢复的）。
 * 因此必须再叠两道**来源签名**判据，两者都成立才允许删：
 *   ① 启动命令与我们生成的那条逐字一致（`$APPIMAGE` 形或字面路径形，含 `--no-sandbox`），
 *      用户的 `Exec=env PATH=… AppImage --no-sandbox` 不可能逐字相同；
 *   ② `StartupWMClass=CyberSlots`（我们写死），缺失即视为用户的东西。
 */
function shouldDropCreatedFile(text: string, command: { execPath: string; args: readonly string[] }, appImage: string | undefined): boolean {
  const doc = parseDesktopEntry(text);
  const entry = doc.sections.get('Desktop Entry');
  if (!entry) return true;
  const keys = new Set(entry.map(([k]) => k));
  // 只认我们自己写的那几个键：多出任何键都说明是用户/安装器的东西，必须保留。
  const ours = new Set(['Type', 'Name', 'Comment', 'Exec', 'Icon', 'Terminal', 'Categories', 'StartupWMClass', 'Actions']);
  for (const key of keys) if (!ours.has(key)) return false;
  // ① 启动命令来源签名
  const exec = getSectionValue(doc, 'Desktop Entry', 'Exec');
  if (exec === undefined) return false;
  const args = parseGKeyFileExecArgs(exec);
  const expectedProgram = appImage ? ['$APPIMAGE', ...command.args] : [command.execPath, ...command.args];
  const matchesOurs =
    args.length === expectedProgram.length + 1 &&
    expectedProgram.every((arg, i) => args[i] === arg) &&
    args[args.length - 1] === '%f';
  if (!matchesOurs) return false;
  // ② 我们写死的品牌标识
  if (getSectionValue(doc, 'Desktop Entry', 'StartupWMClass') !== 'CyberSlots') return false;
  const actions = getSectionValue(doc, 'Desktop Entry', 'Actions');
  const actionSections = [...doc.sections.keys()].filter((s) => s.startsWith('Desktop Action '));
  return (actions === undefined || actions.trim() === '') && actionSections.length === 0;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function createDesktopActionBackend(env: ContextMenuEnv, dataHome?: string): ContextMenuBackend {
  // 这个后端的落点本身就是「打包版才有的启动器条目」，故 supported 含 isPackaged；
  // dev 下它不出现在候选里（`assembleContextMenuBackends` 之外的平台另有后端兜底）。
  const supported = (): boolean =>
    env.isLinux && env.isPackaged && (dataHome !== undefined || env.home !== undefined);
  return {
    id: 'linux-desktop-action',
    scope: SCOPE,
    supported,
    displayName: (lang) =>
      lang === 'en' ? 'File manager desktop action (GNOME Files)' : '文件管理器桌面动作（GNOME 文件）',

    async probeStatus(preferredEnabled): Promise<ContextMenuBackendStatus> {
      const command = launchCommandFor(env);
      const file = desktopActionPath(env, dataHome);
      if (!supported() || !command || !file) {
        return { supported: false, enabled: false, pathMismatch: false };
      }
      const actionId = desktopActionId(desktopActionIdentity(env));
      if (!existsSync(file)) return { supported: true, enabled: false, pathMismatch: false };
      const text = readText(file);
      if (text === null) {
        log.warn(SCOPE, 'desktop entry unreadable; state unknown', { file });
        return { supported: true, enabled: preferredEnabled, pathMismatch: false, queryFailed: true };
      }
      const doc = parseDesktopEntry(text);
      const exec = getSectionValue(doc, `Desktop Action ${actionId}`, 'Exec');
      if (exec === undefined) return { supported: true, enabled: false, pathMismatch: false };
      // 逐字比对生成值：`$APPIMAGE` 形与字面路径形都能覆盖，且顺手发现参数被改丢
      // （例如 `--no-sandbox` 丢失）——这比对 argv[0] 更严格，是自愈的唯一判据来源。
      const expected = desktopActionExecValue({
        execPath: command.execPath,
        args: command.args,
        appImage: env.appImage,
      });
      return {
        supported: true,
        enabled: true,
        pathMismatch: exec !== expected,
        registeredPath: exec,
      };
    },

    async enable(lang): Promise<ContextMenuResult> {
      if (!supported()) {
        return { success: false, error: 'Package-only: does not touch user desktop entries in dev' };
      }
      const command = launchCommandFor(env);
      const file = desktopActionPath(env, dataHome);
      if (!command) return { success: false, error: 'Cannot resolve launch path for context menu' };
      if (!file) return { success: false, error: 'HOME is not set' };
      const menuText = defaultContextMenuLabel(lang);
      const actionId = desktopActionId(desktopActionIdentity(env));
      const exec = desktopActionExecValue({
        execPath: command.execPath,
        args: command.args,
        appImage: env.appImage,
      });
      try {
        const existing = readText(file);
        const base = existing ?? buildLauncherEntry({ menuText, exec, icon: iconValueFor(env), actionId });
        const doc = parseDesktopEntry(base);
        if (!doc.sections.has('Desktop Entry')) doc.sections.set('Desktop Entry', []);
        // 先清掉历史动作段（AppImage 换路径会派生新 id，旧段必须摘掉，避免 Actions 列表长尾）。
        for (const name of [...doc.sections.keys()]) {
          if (name.startsWith(`Desktop Action ${DESKTOP_ACTION_PREFIX}-`)) removeSection(doc, name);
        }
        // 旧 id 可能还挂在 Actions 列表里（上面已删段），一并从列表摘掉。
        for (const id of parseActionsList(getSectionValue(doc, 'Desktop Entry', 'Actions'))) {
          if (id.startsWith(DESKTOP_ACTION_PREFIX) && id !== actionId) {
            withoutAction(doc, 'Desktop Entry', id);
          }
        }
        setSectionValue(doc, `Desktop Action ${actionId}`, 'Name', escapeGKeyFileValue(menuText));
        setSectionValue(doc, `Desktop Action ${actionId}`, 'Exec', exec);
        withAction(doc, 'Desktop Entry', actionId);
        const icon = iconValueFor(env);
        if (icon && getSectionValue(doc, `Desktop Action ${actionId}`, 'Icon') === undefined) {
          setSectionValue(doc, `Desktop Action ${actionId}`, 'Icon', escapeGKeyFileValue(icon));
        }
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomicSync(file, serializeDesktopEntry(doc));
        log.info(SCOPE, 'desktop action registered', { file, actionId, hadExisting: existing !== null });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to register desktop action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async disable(): Promise<ContextMenuResult> {
      const file = desktopActionPath(env, dataHome);
      if (!file) return { success: true };
      const existing = existsSync(file) ? readText(file) : null;
      if (existing === null) return { success: true };
      try {
        const doc = parseDesktopEntry(existing);
        for (const name of [...doc.sections.keys()]) {
          if (!name.startsWith('Desktop Action ')) continue;
          const id = name.slice('Desktop Action '.length);
          if (id.startsWith(DESKTOP_ACTION_PREFIX)) {
            removeSection(doc, name);
            withoutAction(doc, 'Desktop Entry', id);
          }
        }
        const next = serializeDesktopEntry(doc);
        const command = launchCommandFor(env);
        if (command && shouldDropCreatedFile(next, command, env.appImage)) {
          rmSync(file, { force: true });
          log.info(SCOPE, 'desktop entry removed (created by us, now empty)', { file });
        } else {
          writeFileAtomicSync(file, next);
          log.info(SCOPE, 'desktop action removed', { file });
        }
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to remove desktop action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
