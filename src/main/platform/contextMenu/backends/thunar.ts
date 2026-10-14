/**
 * contextMenu/backends/thunar.ts —— XFCE / Thunar「自定义动作」后端。
 *
 * Thunar 的自定义动作真源是 `~/.config/Thunar/uca.xml`（Thunar 4.18 实测），
 * 该文件**同时**是 GUI「配置自定义动作」面板读写的同一份文件 —— 用户在系统侧看到的
 * 与设置页开关操作的是同一条目，不存在两份真源（与 XDG autostart 的取舍一致）。
 *
 * 关键约定（错了就静默不出现/污染用户配置）：
 *  1. **只能插不能重写**：uca.xml 里可能已有用户手写的多条动作，本后端只做
 *     「按标记插入/摘除自己那一条」，其余字节原样保留；
 *  2. 标记用 XML 注释（合法且 Thunar 往返保存时保留），唯一的 `<unique-id>` 同时是
 *     标记与幂等键 —— 重复 enable 不产生第二条；
 *  3. `<directories/>` 让动作**只**在目录右键出现（Thunar 的语义：出现该元素即限定目录）；
 *  4. 命令占位符必须用 **`%F`**，**绝不能用 `%f`** —— 2026-10-12 本机真机实测
 *     （Thunar 4.18.8/Xubuntu，同一个文件夹上逐个占位符对照 argv）：
 *       `%f` → 展开成**空字符串**（命令变成 `cyberslots ""`，被 argv 目录解析正确忽略，
 *              表现就是「点了菜单没反应」，且**不报任何错** —— 最难排查的形态）；
 *       `%F` → 正确展开为选中目录的绝对路径；
 *       `%d` → 展开为**父目录**（同样错）；
 *     该约定与 Xfce 侧已知缺陷一致（`%f` 在目录选中场景不展开，见
 *     https://bugs.launchpad.net/ubuntu/+source/thunar/+bug/1761545 ）。`%F` 在「多选」
 *     时会给出多行参数；解析器取的是**末位**有效目录（2026-10-14 起统一为「取末位」，
 *     理由见 `externalFolderTarget.ts` 文件头）—— 即多选时打开最后选中的那个。
 *     **改回 `%f` 会让右键菜单静默失效**，`contextMenuLinux.test.ts` 有用例钉死。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log } from '../../../log/logger';
import { writeFileAtomicSync } from '../../../util/atomicFile';
import { parseShellArgs } from '../../xdgDesktopEntry';
import { defaultContextMenuLabel, devUserConfigWriteAllowed } from '../core';
import type {
  ContextMenuBackend,
  ContextMenuBackendStatus,
  ContextMenuResult,
} from '../core';
import { launchCommandAligned, launchCommandFor, type ContextMenuEnv } from '../env';

const SCOPE = 'platform.contextMenu.thunar';

/** 条目唯一 id：既是 Thunar 的幂等键，也是我们在文件里的定位锚点。 */
export const THUNAR_ACTION_ID = 'cyberslots-open-with-1';
/** 块标记（XML 注释；Thunar 往返保存保留注释）。 */
export const THUNAR_MARKER = 'cyberslots:open-with';

/** uca.xml 路径（`~/.config/Thunar/uca.xml`）。 */
export function thunarUcaPath(env: ContextMenuEnv): string | null {
  return env.home ? join(env.home, '.config', 'Thunar', 'uca.xml') : null;
}

/** XML 文本转义（`&` 必须最先换，否则会把后插入的实体二次转义）。 */
export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 单引号风格的命令行（`'` 用 `'\''` 收口，其余字符原样）。 */
function shellQuote(arg: string): string {
  if (!/[\s"'\\$`*?[\]{}()<>|&;#~!]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** 生成整条 `<action>` 块（含标记注释）。 */
export function buildThunarActionBlock(menuText: string, commandLine: string): string {
  return [
    `<!-- ${THUNAR_MARKER} -->`,
    '<action>',
    '\t<icon>CyberSlots</icon>',
    `\t<name>${escapeXmlText(menuText)}</name>`,
    '\t<submenu></submenu>',
    `\t<unique-id>${THUNAR_ACTION_ID}</unique-id>`,
    `\t<command>${escapeXmlText(commandLine)}</command>`,
    `\t<description>${escapeXmlText(menuText)}</description>`,
    '\t<range></range>',
    '\t<patterns>*</patterns>',
    '\t<startup-notify/>',
    '\t<directories/>',
    '</action>',
  ].join('\n');
}

/** 从 uca.xml 文本里摘出本后端那一块（不存在返回 null）。 */
function extractBlock(text: string): string | null {
  const start = text.indexOf(`<!-- ${THUNAR_MARKER} -->`);
  if (start < 0) return null;
  const end = text.indexOf('</action>', start);
  if (end < 0) return null;
  return text.slice(start, end + '</action>'.length);
}

/** 摘除本后端那一块（含前导换行，避免留下空行；找不到标记时返回原文本）。 */
function stripBlock(text: string): string {
  const start = text.indexOf(`<!-- ${THUNAR_MARKER} -->`);
  if (start < 0) return text;
  const end = text.indexOf('</action>', start);
  if (end < 0) return text;
  const after = end + '</action>'.length;
  const lineStart = text.lastIndexOf('\n', start);
  const from = lineStart >= 0 ? lineStart : start;
  return text.slice(0, from) + text.slice(after);
}

/** 解析块里的 `<command>` 文本（返回未反转义的原文）。 */
function extractCommand(block: string | null): string | undefined {
  if (!block) return undefined;
  const match = /<command>([\s\S]*?)<\/command>/.exec(block);
  const raw = match?.[1];
  if (raw === undefined) return undefined;
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/**
 * 摘除后是否只剩「由我们创建的骨架」——是则连文件一起删掉，不留空壳。
 *
 * 判据放宽到 `<100` 字节：Thunar 手写的最小动作条目本身就两百字节起（见 uca.xml
 * 示例），而我们的骨架（XML 声明 + 空 `<actions>`）只有几十字节。放宽是为了容忍
 * 用户手改缩进/换行，同时不可能误删含真实动作的文件。
 */
export function isThunarSkeleton(text: string): boolean {
  const meaningful = text
    .replace(/<\?xml[^>]*>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[\s\S]*?<actions>/g, '<actions>')
    .replace(/<\/actions>/g, '')
    .replace(/<\/?actions>/g, '')
    .trim();
  return meaningful.length === 0 && text.length < 100;
}

/** 读取 uca.xml（不存在/不可读返回 null）。 */
function readUca(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 命令里 argv[0] 与当前运行路径是否一致。 */
export function thunarCommandAligned(execLine: string | undefined, command: ReturnType<typeof launchCommandFor>): boolean {
  if (!command) return false;
  if (!execLine) return false;
  // 尾部 `%F` 参与对账：写成 `%f` 时命令结构一模一样，只比前两项会漏判（真机踩过）。
  return launchCommandAligned(command, parseShellArgs(execLine), '%F');
}

export function createThunarBackend(env: ContextMenuEnv): ContextMenuBackend {
  /** 该平台/环境有落点（状态可查、开关可显示）。 */
  const supported = (): boolean => env.isLinux && env.home !== undefined;
  /** 有落点且允许写用户配置（dev 不写，见 enable 注释）。 */
  const writable = (): boolean => supported() && (env.isPackaged || devUserConfigWriteAllowed());
  return {
    id: 'linux-thunar',
    scope: SCOPE,
    // supported() 必须在 probeStatus/enable 里也成立：门面之外（直接调用后端）时，
    // 少了这道闸就会出现「非 Linux 却报 supported:true」的谎报。
    supported,
    displayName: (lang) => (lang === 'en' ? 'Thunar (XFCE) custom actions' : 'Thunar（XFCE）自定义动作'),

    async probeStatus(preferredEnabled, _lang): Promise<ContextMenuBackendStatus> {
      const command = launchCommandFor(env);
      if (!supported() || !command) return { supported: false, enabled: false, pathMismatch: false };
      if (!writable()) {
        return { supported: true, enabled: false, pathMismatch: false, readOnly: true };
      }
      const file = thunarUcaPath(env)!;
      if (!existsSync(file)) {
        return { supported: true, enabled: false, pathMismatch: false };
      }
      const text = readUca(file);
      if (text === null) {
        // 文件在但读不出来（权限/被占用）：状态未知，回退偏好展示，严禁谎报为关。
        log.warn(SCOPE, 'uca.xml unreadable; state unknown', { file });
        return { supported: true, enabled: preferredEnabled, pathMismatch: false, queryFailed: true };
      }
      const block = extractBlock(text);
      if (block === null) return { supported: true, enabled: false, pathMismatch: false };
      const execLine = extractCommand(block);
      const mismatched = !thunarCommandAligned(execLine, command);
      return {
        supported: true,
        enabled: true,
        pathMismatch: mismatched,
        ...(execLine ? { registeredPath: execLine } : {}),
      };
    },

    async enable(lang): Promise<ContextMenuResult> {
      const command = launchCommandFor(env);
      if (!supported() || !command) {
        return { success: false, error: 'Cannot resolve launch path for context menu' };
      }
      const file = thunarUcaPath(env);
      if (!file) return { success: false, error: 'HOME is not set' };
      const menuText = defaultContextMenuLabel(lang);
      // `%F`（不是 `%f`）：见文件头约定 4 —— `%f` 在目录选中时不展开，静默失效。
      const commandLine = [command.execPath, ...command.args, '%F'].map(shellQuote).join(' ');
      const block = buildThunarActionBlock(menuText, commandLine);
      try {
        const existing = readUca(file);
        // 已有 uca.xml 必须保留用户手写动作：仅摘除自己那一块后原位插入。
        const base = existing === null ? '<?xml version="1.0" encoding="UTF-8"?>\n<actions>\n</actions>\n' : existing;
        const cleaned = stripBlock(base);
        const closeIdx = cleaned.lastIndexOf('</actions>');
        if (closeIdx < 0) {
          return { success: false, error: 'uca.xml is malformed: </actions> not found' };
        }
        const next = `${cleaned.slice(0, closeIdx)}${block}\n${cleaned.slice(closeIdx)}`;
        mkdirSync(dirname(file), { recursive: true });
        writeFileAtomicSync(file, next);
        log.info(SCOPE, 'thunar custom action registered', { file, hasExisting: existing !== null });
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to register thunar custom action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async disable(): Promise<ContextMenuResult> {
      const file = thunarUcaPath(env);
      if (!file) return { success: true };
      if (!existsSync(file)) return { success: true };
      try {
        const text = readUca(file);
        if (text === null) return { success: true };
        const next = stripBlock(text);
        if (next !== text) {
          if (isThunarSkeleton(next)) {
            // 文件是我们建的、摘完就空了：删掉而不是留一个空壳（对齐桌面动作后端的做法）。
            rmSync(file, { force: true });
            log.info(SCOPE, 'thunar uca.xml removed (created by us, now empty)', { file });
          } else {
            writeFileAtomicSync(file, next);
            log.info(SCOPE, 'thunar custom action removed', { file });
          }
        }
        return { success: true };
      } catch (err) {
        log.error(SCOPE, 'failed to remove thunar custom action', { file }, err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export { extractBlock, stripBlock, extractCommand };
