/**
 * fileWatcher — 「已打开文件被外部改盘」的目录级监视 + 去抖推送。
 *
 * 为什么必须有：FilePreview 的 git 行级标记（gutter）与文件级状态徽标由
 * `gitBaseContent` 在**打开文件那一刻**取一次，之后只有切文件才重取。后台
 * 引擎 / 终端 / 外部工具改了盘上的文件时，预览既不知道正文变了、也不知道
 * 「干净 → 已修改」的状态跃迁 —— gutter 于是长期是旧的，必须关掉文件重开
 * 才正确（用户实测复现）。
 *
 * 对齐 VS Code 的做法（`extensions/git/src/repository.ts` 的 repositoryWatcher
 * 与 `quickDiffModel.ts` 的 `ThrottledDelayer(200)`）：**目录级 watcher + 去抖 +
 * 事件推送**，全程事件驱动、绝不轮询。三个关键取舍：
 *
 *  1. **监视父目录而不是文件本身**：编辑器与工具普遍用「写临时文件 + rename
 *     覆盖」落盘，直 watch 文件在 rename 后句柄即失效（VS Code 同样是
 *     `createFileSystemWatcher(root, '**')` 这种目录级监视）。同目录下的多个
 *     被监视文件共享一个 FSWatcher，避免句柄爆炸。
 *  2. **按事件文件名定位，不靠 stat 预筛**：目录事件自带「是哪个文件动了」，
 *     命中被监视文件名即推。这里**刻意不做 `mtime+size` 预筛** —— Windows 的
 *     NTFS 时间戳粒度约 1ms，同毫秒内的等长改写（`abc` → `xyz`）指纹完全相同
 *     （本机实测：连写 6 次只有 2 个不同时间戳），预筛会**漏报真实改动**，而漏报
 *     正是本模块要修的那个 bug。宁可多推一次（渲染层重读是幂等的，代价一次本地
 *     读盘 + 一次 git 查询），绝不漏推。stat 指纹只留给拿不到文件名时的兜底。
 *  3. **尾沿去抖**：一次保存常连发多个事件（写 + rename + 属性变更），去抖到
 *     一个窗口只推一次，避免渲染层重复读盘 + 重复起 git 子进程。
 *
 * 订阅按 webContents 归属（同一路径多窗口共享一条监视），窗口销毁时整批摘除；
 * watcher 一律 `persistent: false`，不阻止进程退出。
 *
 * 日志边界：只记路径与计数，绝不记文件内容。
 */

import { statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { log } from '../log/logger';
import { pathKeyOf, pathNameKey } from '../util/pathFlavor';

const SCOPE = 'fs.watch';

/** 尾沿去抖窗口（ms）。一次保存常连发多个目录事件，合并成一拍再推；
 *  200ms 与 VS Code quick diff 的 `ThrottledDelayer(200)` 同量级。 */
export const WATCH_DEBOUNCE_MS = 200;

/** 单文件订阅状态。 */
interface FileEntry {
  /** 磁盘上的真实大小写路径（推给渲染层用）。 */
  path: string;
  /** 订阅该文件的 webContents id 集合。 */
  owners: Set<number>;
  /** 最近一次确认到的 `mtimeMs:size`；仅用于「平台不提供文件名」时的兜底判定，
   *  正常路径（事件带 filename）不参与决策 —— 见文件头第 2 条。 */
  fingerprint: string | null;
  /** 去抖定时器（null = 不在窗口内）。 */
  timer: ReturnType<typeof setTimeout> | null;
}

/** 单目录监视状态：一个 FSWatcher 服务该目录下所有被监视文件。 */
interface DirEntry {
  watcher: FSWatcher;
  /** `pathNameKey(file) → 文件订阅状态`（Windows 文件名不区分大小写，
   *  POSIX 保留大小写 —— 同目录下 `A.ts` 与 `a.ts` 是两个文件）。 */
  files: Map<string, FileEntry>;
}

/** `pathKeyOf(目录路径) → 目录监视状态`。 */
const dirs = new Map<string, DirEntry>();
/** webContents id → 其订阅的 `pathKeyOf(绝对路径)` 集合（集合差集即挂/摘）。
 *  键与 attach/detach、目录事件共用同一 identity 口径，不能只在 attach 归一。 */
const ownerIndex = new Map<number, Set<string>>();

/** 变更推送出口；由 initFileWatcher 注入（模块自身不依赖 electron，便于单测）。 */
let emitChange: (paths: string[]) => void = () => undefined;

/** 注入推送出口（主进程在 registerIpc 里接到 BrowserWindow 广播）。 */
export function initFileWatcher(sender: (paths: string[]) => void): void {
  emitChange = sender;
}

/** 目标文件的 `mtimeMs:size` 指纹；不存在/读不到一律 null。 */
function fingerprintOf(path: string): string | null {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}

/** 摘掉整个目录的监视（watcher 失效时调用；文件本身是否被删由渲染层的
 *  存在性探针判定，这里只负责不留下坏句柄）。 */
function dropDir(dirKey: string): void {
  const dir = dirs.get(dirKey);
  if (!dir) return;
  for (const file of dir.files.values()) {
    if (file.timer) clearTimeout(file.timer);
    // 目录没了不等于文件没了（可能只是权限/句柄问题），故保留 owner 记账，
    // 让下一次 setWatchedFiles 能重新挂上，而不是静默丢失订阅。
  }
  try {
    dir.watcher.close();
  } catch {
    /* 已失效 */
  }
  dirs.delete(dirKey);
}

function createWatcher(dirPath: string, dirKey: string): FSWatcher {
  const watcher = watch(dirPath, { persistent: false }, (_event, filename) => {
    onDirEvent(dirKey, filename ? String(filename) : null);
  });
  watcher.on('error', (err) => {
    log.warn(SCOPE, 'dir watcher failed, dropping dir', { dir: dirPath, err: String(err) });
    dropDir(dirKey);
  });
  return watcher;
}

/** 目录事件 → 目标文件去抖确认。
 *
 *  事件自带 filename 时**直接命中即推**，不做 stat 预筛（见文件头第 2 条：
 *  NTFS 的 1ms 时间戳粒度会让等长改写指纹相同，预筛会漏报真实改动）。
 *  只有平台不提供 filename 时才退化为「对该目录全部被监视文件逐一比指纹」。 */
function onDirEvent(dirKey: string, filename: string | null): void {
  const dir = dirs.get(dirKey);
  if (!dir) return;
  const named = filename ? dir.files.get(pathNameKey(filename)) : undefined;
  const targets = filename ? (named ? [named] : []) : [...dir.files.values()];
  for (const file of targets) {
    // 尾沿去抖：写入期间事件持续顺延，停笔后一拍统一确认。
    if (file.timer) clearTimeout(file.timer);
    const timer = setTimeout(() => {
      file.timer = null;
      confirmChange(dirKey, file, filename === null);
    }, WATCH_DEBOUNCE_MS);
    // 不阻止进程退出（Electron 主进程退出时不该被监视器拖住）。
    timer.unref?.();
    file.timer = timer;
  }
}

/** 推送前确认。
 *
 *  `byFingerprint` = 平台没给文件名（filename 为 null），只能靠指纹兜底：此时
 *  指纹相同就不推（否则目录里任何风吹草动都会误报成目标文件变更）。给了文件名
 *  的常规路径直接放行 —— 那一侧的正确性优先级是「绝不漏报」而非「绝不误报」。 */
function confirmChange(dirKey: string, file: FileEntry, byFingerprint: boolean): void {
  const dir = dirs.get(dirKey);
  // 去抖窗口内该文件可能已被摘除订阅（面板关闭/切文件）→ 不再推送。
  if (!dir || dir.files.get(pathNameKey(file.path)) !== file) return;
  const next = fingerprintOf(file.path);
  if (byFingerprint && next === file.fingerprint) return;
  file.fingerprint = next;
  log.debug(SCOPE, 'watched file changed', { path: file.path });
  emitChange([file.path]);
}

function attach(owner: number, abs: string): void {
  const dirPath = dirname(abs);
  const dirKey = pathKeyOf(dirPath);
  let dir = dirs.get(dirKey);
  if (!dir) {
    dir = { watcher: createWatcher(dirPath, dirKey), files: new Map() };
    dirs.set(dirKey, dir);
  }
  const name = pathNameKey(abs);
  let file = dir.files.get(name);
  if (!file) {
    file = {
      path: abs,
      owners: new Set(),
      // 同步建基线：异步建会让「挂上到基线就绪」之间的目录事件误判成变更。
      fingerprint: fingerprintOf(abs),
      timer: null,
    };
    dir.files.set(name, file);
    log.debug(SCOPE, 'watch file', { path: abs });
  }
  file.owners.add(owner);
}

function detach(owner: number, key: string): void {
  const dirKey = pathKeyOf(dirname(key));
  const dir = dirs.get(dirKey);
  const name = pathNameKey(key);
  const file = dir?.files.get(name);
  if (!dir || !file) return;
  file.owners.delete(owner);
  if (file.owners.size > 0) return; // 还有别的窗口在看
  if (file.timer) clearTimeout(file.timer);
  dir.files.delete(name);
  if (dir.files.size === 0) {
    try {
      dir.watcher.close();
    } catch {
      /* 已失效 */
    }
    dirs.delete(dirKey);
  }
  log.debug(SCOPE, 'unwatch file', { path: file.path });
}

/** 覆盖式声明某个窗口当前需要监视的文件集（传空数组 = 摘掉该窗口全部订阅）。 */
export function setWatchedFiles(owner: number, paths: string[]): void {
  const next = new Map<string, string>(); // pathKeyOf(绝对路径) → 原始大小写路径
  for (const raw of paths) {
    if (!raw) continue;
    const abs = resolve(raw);
    next.set(pathKeyOf(abs), abs);
  }
  const prev = ownerIndex.get(owner);
  if (prev) {
    for (const key of prev) if (!next.has(key)) detach(owner, key);
  }
  for (const [key, abs] of next) {
    if (!prev?.has(key)) attach(owner, abs);
  }
  if (next.size > 0) ownerIndex.set(owner, new Set(next.keys()));
  else ownerIndex.delete(owner);
}

/** 摘掉某个窗口的全部订阅（窗口销毁时调用）。 */
export function clearWatcher(owner: number): void {
  const keys = ownerIndex.get(owner);
  if (!keys) return;
  ownerIndex.delete(owner);
  for (const key of keys) detach(owner, key);
}

/** 全量释放（进程退出 / 单测收尾）。 */
export function disposeAll(): void {
  for (const dir of dirs.values()) {
    for (const file of dir.files.values()) if (file.timer) clearTimeout(file.timer);
    try {
      dir.watcher.close();
    } catch {
      /* 已失效 */
    }
  }
  dirs.clear();
  ownerIndex.clear();
}
