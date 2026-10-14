/**
 * contextMenu/backends/nemo.ts —— Cinnamon / Nemo「动作（Action）」后端。
 *
 * Nemo 的用户级动作真源是 `~/.local/share/nemo/actions/*.nemo_action`
 * （Linux Mint / Cinnamon 默认文件管理器；Nemo 也常被装在其它桌面上）。
 *
 * 与 KDE 后端同构：**一个动作一个文件、文件归我们独占**，因此整文件重写即可，
 * 注销 = 删除文件。格式是 Nemo 私有的 INI 方言（非 Desktop Entry）：
 *  - `Selection=Any`（不限制选中项类型）；
 *  - `Extensions=dir;`（后缀过滤；Nemo 用 `dir` 表示目录，实测可用）；
 *  - `Exec` 与 `%F` **分行**：Nemo 把续行内容当作参数列表追加（贴在同一行会连成一串）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log } from '../../../log/logger';
import { writeFileAtomicSync } from '../../../util/atomicFile';
import { parseShellArgs } from '../../xdgDesktopEntry';
import { defaultContextMenuLabel, devUserConfigWriteAllowed } from '../core';
import type { ContextMenuBackend, ContextMenuBackendStatus, ContextMenuResult } from '../core';
import { launchCommandAligned, launchCommandFor, type ContextMenuEnv } from '../env';

const SCOPE = 'platform.contextMenu.nemo';

/** 动作文件名（我们独占）。 */
export const NEMO_ACTION_FILE = 'cyberslots-open-with.nemo_action';
/** 注释标记（Nemo 的 INI 方言接受 `#` 注释；仅用于人工辨识，不参与解析）。 */
export const NEMO_MARKER = '# cyberslots:open-with';

/** 动作文件路径（`$XDG_DATA_HOME/nemo/actions/...`，缺省 `~/.local/share`）。 */
export function nemoActionPath(env: ContextMenuEnv, dataHome?: string): string | null {
  const base = dataHome ?? (env.home ? join(env.home, '.local', 'share') : undefined);
  return base ? join(base, 'nemo', 'actions', NEMO_ACTION_FILE) : null;
}

/** 生成 .nemo_action 正文（Exec 与 `%F` 分行，见文件头注释）。 */
export function buildNemoAction(options: {
  menuText: string;
  execPath: string;
  args: readonly string[];
  icon?: string;
}): string {
  const lines = [
    '[Nemo Action]',
    `Name=${options.menuText}`,
    'Comment=Open folder as a CyberSlots workspace',
    'Selection=Any',
    'Extensions=dir;',
    `Exec=${[options.execPath, ...options.args].map(shellQuote).join(' ')}`,
    '%F',
    'Terminal=false',
    'Conditions=exists',
    ...(options.icon ? [`Icon-Name=${options.icon}`] : []),
    NEMO_MARKER,
    '',
  ];
  return lines.join('\n');
}

function shellQuote(arg: string): string {
  if (!/[\s"'\\$`*?[\]{}()<>|&;#~!]/.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** 解析 Nemo 动作文本里的 `Exec=` 参数（含其后的独立 `%F` 续行）。 */
export function parseNemoExecArgs(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const args: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.startsWith('Exec=')) {
      args.push(...parseShellArgs(line.slice('Exec='.length).trim()));
      // Exec 之后的续行（如单独的 `%F`）也是参数，直到下一个 `key=` 或段头为止。
      for (let j = i + 1; j < lines.length; j++) {
        const cont = lines[j]!.trim();
        if (!cont || cont.startsWith('#') || cont.startsWith('[') || /^[A-Za-z-]+\s*=/.test(cont)) break;
        args.push(...parseShellArgs(cont));
      }
      break;
    }
  }
  return args;
}

export function createNemoBackend(env: ContextMenuEnv, dataHome?: string): ContextMenuBackend {
  /** 该平台/环境有落点。 */
  const supported = (): boolean => env.isLinux && (dataHome !== undefined || env.home !== undefined);
  /** 有落点且允许写用户配置（dev 不写，对齐 Windows「开发模式不污染注册表」）。 */
  const writable = (): boolean => supported() && (env.isPackaged || devUserConfigWriteAllowed());
  return {
    id: 'linux-nemo',
    scope: SCOPE,
    supported,
    displayName: (lang) => (lang === 'en' ? 'Nemo actions (Cinnamon)' : 'Nemo 动作（Cinnamon）'),

    async probeStatus(preferredEnabled): Promise<ContextMenuBackendStatus> {
      const command = launchCommandFor(env);
      const file = nemoActionPath(env, dataHome);
      if (!supported() || !command || !file) {
        return { supported: false, enabled: false, pathMismatch: false };
      }
      if (!writable()) {
        return { supported: true, enabled: false, pathMismatch: false, readOnly: true };
      }
      if (!existsSync(file)) return { supported: true, enabled: false, pathMismatch: false };
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        log.warn(SCOPE, 'nemo action unreadable; state unknown', { file });
        return { supported: true, enabled: preferredEnabled, pathMismatch: false, queryFailed: true };
      }
      const args = parseNemoExecArgs(text);
      if (args.length === 0) return { supported: true, enabled: false, pathMismatch: false };
      return {
        supported: true,
        enabled: true,
        pathMismatch: !launchCommandAligned(command, args, '%F'),
        registeredPath: args.join(' '),
      };
    },

    async enable(lang): Promise<ContextMenuResult> {
      const command = launchCommandFor(env);
      const file = nemoActionPath(env, dataHome);
      if (!writable() || !command) {
        return { success: false, error: 'Cannot resolve launch path for context menu' };
      }
      if (!file) return { success: false, error: 'HOME is not set' };
      const menuText = defaultContextMenuLabel(lang);
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomicSync(
          file,
          buildNemoAction({ menuText, execPath: command.execPath, args: command.args }),
        );
        log.info(SCOPE, 'nemo action registered', { file });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to register nemo action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async disable(): Promise<ContextMenuResult> {
      const file = nemoActionPath(env, dataHome);
      if (!file) return { success: true };
      try {
        rmSync(file, { force: true });
        log.info(SCOPE, 'nemo action removed', { file });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to remove nemo action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
