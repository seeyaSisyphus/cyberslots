/**
 * dialogDir — 文件对话框「上次访问目录」记忆（Electron 43 行为回退适配）。
 *
 * 背景（Electron 43 破坏性变更「Dialog methods default to Downloads directory」）：
 *   43 起 `dialog.showOpenDialog / showSaveDialog` 在**未显式传 `defaultPath`** 时，
 *   Electron 会把初始目录强制设为用户的「下载」文件夹；同时**操作系统不再记住**
 *   用户上次浏览到的目录。官方给出的保留旧行为方式就是「自己记住上次目录，并在
 *   下次调用时作为 defaultPath 传回」。
 *
 * 本模块即该记忆的单点实现：
 *   - 进程内内存记忆（不落盘 —— 目录记忆是会话级便利，不是需要跨启动持久化的配置，
 *     避免污染 settings.json 与迁移面）；
 *   - 按「用途 key」分槽（打开文件 / 选目录 / 保存导出 …），互不串味：
 *     选过一次导出目录不该影响「选文件夹」的起点；
 *   - 只记目录、不记文件（defaultPath 传目录时 Electron 会把它当起始目录）。
 *
 * 用法：
 *   const opts = { ...withRememberedDir('open-dir'), properties: ['openDirectory'] };
 *   const res = await dialog.showOpenDialog(win, opts);
 *   rememberDirFrom('open-dir', res);   // 取消时不写，保留旧记忆
 */

/** 各用途槽位记住的上次目录。key 取语义名（见调用点注释），不是任意字符串。 */
const lastDirByKey = new Map<string, string>();

/** 记忆槽位名。集中声明，避免各调用点手写字符串漂移。 */
export const DialogDirKey = {
  /** 选文件夹（工作区根、技能安装目录等）。 */
  PickFolder: 'pick-folder',
  /** 导入账号文件（打开单个 JSON）。 */
  ImportAccountFile: 'import-account-file',
  /** 导出会话 Markdown。 */
  ExportSessionMarkdown: 'export-session-markdown',
  /** 导出会话日志包。 */
  ExportSessionLogs: 'export-session-logs',
  /** 导出局域网中继证书。 */
  ExportLanCert: 'export-lan-cert',
  /** 导出赛马战报（PNG / Markdown）。 */
  ExportBattleReport: 'export-battle-report',
} as const;

export type DialogDirKeyValue = (typeof DialogDirKey)[keyof typeof DialogDirKey];

/** 该槽位记住的目录（无则 undefined，交由调用方决定自己的兜底）。 */
export function rememberedDir(key: DialogDirKeyValue): string | undefined {
  return lastDirByKey.get(key);
}

/**
 * 生成带记忆目录的对话框选项。
 *
 * @param key      记忆槽位
 * @param fallback 无记忆时的 defaultPath（如 app.getPath('documents') + 文件名）。
 *                 传 undefined 表示「无记忆就让 Electron 用默认行为」。
 */
export function withRememberedDir<T extends { defaultPath?: string }>(
  key: DialogDirKeyValue,
  fallback?: string,
): T {
  const remembered = rememberedDir(key);
  const defaultPath = remembered ?? fallback;
  return (defaultPath === undefined ? {} : { defaultPath }) as T;
}

/**
 * 从对话框结果回写记忆。仅在选择成功（未取消且确有路径）时更新，
 * 取消保持旧记忆（与 Electron 43 之前 OS 的行为一致）。
 */
export function rememberDirFrom(
  key: DialogDirKeyValue,
  result: { canceled: boolean; filePaths?: string[]; filePath?: string },
): void {
  if (result.canceled) return;
  const picked = result.filePath ?? result.filePaths?.[0];
  if (!picked) return;
  const dir = dirnameOf(picked);
  if (dir) lastDirByKey.set(key, dir);
}

/**
 * 取路径的父目录。
 *   - 纯文件名（无分隔符）→ undefined（无从记忆，绝不把文件名当目录）；
 *   - Windows 盘根（`D:\folders`）→ `D:\`：必须保留尾分隔符，`D:` 是「当前盘当前
 *     目录」这一完全不同的语义，交给对话框会落到意料之外的位置；
 *   - POSIX 根（`/proj`）→ `/`。
 */
function dirnameOf(p: string): string | undefined {
  const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (idx < 0) return undefined;
  if (idx === 0) return p.slice(0, 1);
  if (idx === 2 && p[1] === ':') return p.slice(0, 3);
  return p.slice(0, idx);
}

/** 测试用：清空全部记忆。 */
export function resetDialogDirMemory(): void {
  lastDirByKey.clear();
}
