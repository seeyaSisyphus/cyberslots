/**
 * contextMenu/win32Exe.ts —— Windows 注册命令里的「启动目标 exe」解析（纯函数，可单测）。
 *
 * 为什么不能直接用 `process.execPath`：开发态 Electron 的 `execPath` 是
 * `…\node_modules\electron\dist\electron.exe`，注册它得到的命令形如
 *
 *     "…\electron.exe" "D:\demo\cyberslots" "%1"
 *
 * 这个 argv 里多出一个 appPath，会**连带**造成两个问题（2026-10-14 Windows 实测）：
 *   1. 目标目录解析要额外排除 appPath（见 `../externalFolderTarget.ts`）；
 *   2. 开发态进程往往拿不到单实例锁（锁在打包版手里），于是把 argv 广播给打包版首实例，
 *      两边对「哪个参数是 appPath」认知不同 → 打开错目录。
 * 注册指向**实际发布版**就没有这个多出来的参数：`"...\CyberSlots.exe" "%1"`。
 *
 * 但开发态下不能盲猜发布版路径：只有在「确实构建过」时才改注册目标，否则会把菜单指向
 * 一个不存在的 exe（比误配目录更难排查 —— 点了完全没反应）。故本模块只回答
 * 「候选发布版 exe 在哪、是否真的存在」，其余交给调用方。
 *
 * **路径数学刻意不用 `node:path`**：`path.dirname` / `path.join` 是**编译平台绑定**的
 * —— 在 Linux 上 `dirname('D:\\a\\b.exe')` 返回原串、`join('D:\\a', 'x')` 产出
 * `D:\\a/x`（2026-10-14 实测，单测当场抓到）。Windows 路径必须按「两种分隔符都认」
 * 自己拆分，才能在本机（Linux）把 Windows 语义测干净。
 */

import { existsSync, statSync } from 'node:fs';

/** 打包产物文件名（与 electron-builder.yml 的 productName 对齐）。 */
export const WIN32_RELEASE_EXE = 'CyberSlots.exe';

/**
 * 判定「这是一份**真的能跑**的产物」所必需的文件（相对产物根目录）。
 *
 * 为什么不只看 exe 是否存在：electron-builder 先 `emptyDir` 再 `copyDir`，两步之间被中断
 * （Ctrl-C / kill / 超时）会留下「exe 在、运行时缺一大半」的半成品 —— 双击能起、启动即报
 * `Failed to load resources.pak`。本仓已实测踩过一次（`scripts/dist.mjs` 的
 * `REQUIRED_RUNTIME_FILES` 就是为此而设），故这里复用同一份判据（含 `resources/app.asar`：
 * 没有它连应用代码都不在）。
 *
 * 若把注册表指向这种半成品，用户右键后**完全没反应**（比误配目录更难排查），
 * 所以宁可退回开发态命令。
 */
export const WIN32_RELEASE_REQUIRED_FILES: readonly string[] = [
  WIN32_RELEASE_EXE,
  'icudtl.dat',
  'resources.pak',
  'chrome_100_percent.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'resources/app.asar',
];

/** 取父目录（两种分隔符都认；无分隔符时返回空串）。 */
export function dirNameAny(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx < 0 ? '' : p.slice(0, idx);
}

/** 拼接路径（沿用基准路径里的分隔符；基准无分隔符时用 `\`，与 Windows 惯例一致）。 */
export function joinAny(base: string, ...parts: readonly string[]): string {
  const sep = base.includes('\\') || !base.includes('/') ? '\\' : '/';
  return parts.reduce((acc, part) => `${acc.replace(/[/\\]+$/, '')}${sep}${part}`, base);
}

/**
 * 候选发布版 exe 路径（按可能性排序，**不判断存在性**）：
 *   1. `<appPath>/dist/win-unpacked/CyberSlots.exe`（本仓开发态的 `pack:dir` 产物，主力形态）；
 *   2. `<appPath>/CyberSlots.exe`（有人把 exe 放在工程根）。
 *
 * 刻意**不**列 `<exe 所在目录>/CyberSlots.exe`：打包版走 `isPackaged` 短路（见
 * `resolveRegisteredExe`），开发态下该候选是 `…\node_modules\electron\dist\CyberSlots.exe`
 * —— 本仓任何流程都不会产出它，留着只会「有朝一日」抢在真正的 dist 产物之前（评审指出）。
 */
export function releaseExeCandidates(_execPath: string, appPath: string): string[] {
  return [
    joinAny(appPath, 'dist', 'win-unpacked', WIN32_RELEASE_EXE),
    joinAny(appPath, WIN32_RELEASE_EXE),
  ];
}

/** 产物是否完整（必需文件齐备）；默认实现走真实文件系统。 */
export function isCompleteRelease(outDir: string, exists: (path: string) => boolean = existsSync): boolean {
  return WIN32_RELEASE_REQUIRED_FILES.every((file) => {
    try {
      return exists(joinAny(outDir, file));
    } catch {
      return false;
    }
  });
}

/**
 * 解析应当写进注册表的启动 exe。
 *
 * - 打包版：就是自己（`process.execPath`）；
 * - 开发版：在候选里挑「**产物完整**且 exe 最新」的那份；一份都没有则返回 `undefined`
 *   （调用方退化为开发态命令并如实记日志）。
 *
 * 为什么取最新而不是第一个命中：开发机上可能同时留着几个月前的旧产物与新产物，
 * 取旧的那份会让右键长期启动一个**早于本次修复**的构建（现象看起来像本 bug 复发）。
 */
export function resolveRegisteredExe(input: {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  exists?: (path: string) => boolean;
  /** 注入的 mtime 探针（缺省用真实 `statSync`；读不到按 0 处理，不抛）。 */
  mtimeMs?: (path: string) => number;
}): string | undefined {
  if (input.isPackaged) return input.execPath;
  const exists = input.exists ?? existsSync;
  const mtimeMs =
    input.mtimeMs ??
    ((p: string): number => {
      try {
        return statSync(p).mtimeMs;
      } catch {
        return 0;
      }
    });

  let best: { exe: string; mtime: number } | undefined;
  for (const exe of releaseExeCandidates(input.execPath, input.appPath)) {
    let present = false;
    try {
      present = exists(exe);
    } catch {
      present = false;
    }
    if (!present) continue;
    // 完整产物校验：半成品（exe 在、运行时缺）一律不用 —— 指向它等于「点了没反应」。
    if (!isCompleteRelease(dirNameAny(exe), exists)) continue;
    const mtime = mtimeMs(exe);
    if (!best || mtime > best.mtime) best = { exe, mtime };
  }
  return best?.exe;
}

/**
 * 构造注册表 `command` 值。
 *
 * @param exePath  启动目标 exe（未加引号）。
 * @param argToken 字段码（`"%1"` / `"%V"`，已含引号）。
 * @param appPath  仅当启动目标**是开发态 Electron** 时需要补的 app 路径；发布版不补
 *                 （发布版 exe 自己知道应用在哪，多一个参数就是本轮故障的根源）。
 */
export function buildRegisteredCommand(
  exePath: string,
  argToken: string,
  appPath: string | undefined,
): string {
  return appPath ? `"${exePath}" "${appPath}" ${argToken}` : `"${exePath}" ${argToken}`;
}
