/**
 * Filesystem service — powers the workspace panel (tree, preview, edit)
 * and external openers. All write paths are boundary-checked to the
 * session root; reads are capped to keep the UI responsive.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep, extname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { app, BrowserWindow, dialog, shell } from 'electron';

import type { FileContent, FsCreateKind, FsNode, FsSearchFileHits, FsSearchHit, FsSearchRequest, FsSearchResult, GitBaseContent, OpenerAvailability, OpenerId, OpenTarget } from '@shared/ipc';
import type { FsGuardRule, SessionMeta } from '@shared/types';
import { BoundedLruCache } from '@shared/boundedCache';
import { extractEngineArtifactRoot, isBrowserDocumentPath } from '@shared/localLinks';
import { rootAffinityOf, sessionRootsOf } from '@shared/sessionRoots';
import { L } from '../i18n';
import { log } from '../log/logger';
import { parsePorcelainV1Z } from '../util/gitPathspec';
import { isPathWithin } from '../util/pathFlavor';
import { assertFsEditAllowed, realpathResolved } from './guard';

const execFileAsync = promisify(execFile);
/**
 * 预览读盘上限（内存 + 渲染成本的统一闸门）：
 *  - ≤ 2MB：整篇读 —— 截断会让 HTML/Markdown 只渲染出半截内容；
 *  - > 2MB：只回前 2MB 并置 truncated=true（UI 展示提示条）；
 * 2MB 与 HTML 预览管线硬上限（HTML_PREVIEW_LIMITS.maxBytes）同量级，
 * 保证整篇读进来的文档一定能进沙箱渲染。
 */
const PREVIEW_FULL_CAP = 2 * 1024 * 1024; // 2 MB
const IGNORED = new Set(['.git', 'node_modules', '.DS_Store', '.hg', '.svn']);

/** 粘贴附件目录的数量上限 —— codex localImage 按路径引用、resume/compact
 *  时会重读文件，不能按龄期乱删；只保留最新 N 个（防无限膨胀），
 *  超出才从最旧开始清。500 × 典型截图 ≈ 百 MB 级，上限可控。 */
const PASTED_KEEP_MAX = 500;

/** 机会式清扫：只在写入新附件时顺带修剪（best-effort，失败不影响保存）。 */
function sweepPastedDir(dir: string): void {
  try {
    const entries = readdirSync(dir)
      .map((name) => {
        try {
          return { name, mtime: statSync(join(dir, name)).mtimeMs };
        } catch {
          return { name, mtime: 0 };
        }
      })
      .sort((a, b) => a.mtime - b.mtime);
    const excess = entries.length - PASTED_KEEP_MAX;
    for (let i = 0; i < excess; i++) {
      try {
        unlinkSync(join(dir, entries[i]!.name));
      } catch {
        /* 单文件删除失败跳过 */
      }
    }
  } catch {
    /* 目录不可读 = 不清 */
  }
}

/** 把剪贴板/拖拽的二进制（如粘贴的图片）写入一个临时文件，返回绝对
 *  路径（作为附件传给引擎）。落在 userData/pasted 下，数量封顶清扫。 */
export function saveTempAttachment(bytes: Uint8Array, ext: string): string {
  const dir = join(app.getPath('userData'), 'pasted');
  mkdirSync(dir, { recursive: true });
  const safeExt = /^[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : 'png';
  const file = join(dir, `${randomUUID()}.${safeExt}`);
  writeFileSync(file, bytes);
  sweepPastedDir(dir);
  return file;
}

/** 路径是否目录 — 拖放到输入框时区分文件夹/文件引用（不存在视为文件）。 */
export async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory()).catch(() => false);
}

/** List one directory level, dirs first then files, alpha-sorted. */
export async function listTree(root: string, sub = ''): Promise<FsNode[]> {
  const dir = sub ? resolve(root, sub) : resolve(root);
  assertInside(root, dir);
  const entries = await readdir(dir, { withFileTypes: true });
  const nodes: FsNode[] = [];
  for (const e of entries) {
    if (IGNORED.has(e.name)) continue;
    nodes.push({ name: e.name, path: join(dir, e.name), dir: e.isDirectory() });
  }
  nodes.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return nodes;
}

/** 模糊遍历的最大深度（与原实现一致，防病态目录树把点击拖死）。 */
const FILE_WALK_MAX_DEPTH = 10;
/** 同名兜底只需知道「是否唯一」；收集到 2 个即可判定歧义。 */
const SAME_NAME_AMBIGUITY_LIMIT = 2;

/** 一次工作区文件解析的命中结果（root 供 fs.tree 等需要归属根的调用方使用）。 */
export interface WorkspaceFileHit {
  /** 命中的工作区根；绝对路径直通时为空串。 */
  root: string;
  path: string;
  kind: 'absolute' | 'direct' | 'suffix' | 'name';
}

/** 去掉开头的 `./` / `/` / `\`，统一分隔符并小写 —— 与原模糊匹配口径一致。 */
function normalizeWorkspaceWant(rawPath: string): string {
  return rawPath.replace(/^[.\\/]+/, '').replace(/[\\/]+/g, '/').toLowerCase();
}

/** 单根遍历：带目录的引用走后缀档（有路径亲和）；裸文件名只走同名档，
 *  同名最多收集两个，供上层判「是否唯一」——裸文件名不能因为「任意子目录里的
 *  同名文件都满足后缀」而抢跑，否则又会回到遍历序猜文件。 */
async function walkWorkspaceRoot(
  rootAbs: string,
  want: string,
  base: string,
): Promise<{ suffix: string | null; names: string[] }> {
  const suffixEligible = want.includes('/');
  let suffix: string | null = null;
  const names: string[] = [];
  const ambiguous = (): boolean => !suffixEligible && names.length >= SAME_NAME_AMBIGUITY_LIMIT;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (suffix || ambiguous() || depth > FILE_WALK_MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限/符号链接坏链 — 跳过该子树
    }
    for (const e of entries) {
      if (suffix || ambiguous()) return;
      if (IGNORED.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      const rel = relative(rootAbs, full).replace(/[\\/]+/g, '/').toLowerCase();
      if (suffixEligible && (rel === want || rel.endsWith(`/${want}`))) {
        suffix = full;
        return;
      }
      if (names.length < SAME_NAME_AMBIGUITY_LIMIT && e.name.toLowerCase() === base) names.push(full);
    }
  };
  await walk(rootAbs, 0);
  return { suffix, names };
}

/**
 * AI 正文提及的路径 → 会话工作区真实文件（跨全部工作区根）。
 *
 * 解析优先级（与手机端 fs.resolve 共用本函数，契约 362）：
 *   ① 相对路径按各根直拼（根序 = 会话 slot 顺序；真实精确路径优先）；
 *   ② 工作区相对写法 `<根基名>/<rel>`：只在同名根内解析（根名重复时不猜）；
 *   ③ 全树模糊：路径后缀匹配优先；同名档只在**全部根合计唯一**时放行，
 *      多处同名返回 null（宁可报找不到，也不把用户导向语义无关的同名文件）。
 * 绝对路径只认「存在」，不做模糊（指向工作区外的由调用方另行处理）。
 */
export async function resolveWorkspaceFileInRoots(
  roots: readonly string[],
  rawPath: string,
): Promise<WorkspaceFileHit | null> {
  const raw = rawPath.trim();
  if (!raw || raw.includes('\0')) return null;
  const isFile = async (p: string): Promise<boolean> => stat(p).then((s) => s.isFile()).catch(() => false);
  if (isAbsolute(raw)) {
    // 绝对路径必须先归一化 `..` 再判存在：返回原始串会把 `root\..\secret`
    // 这类越界目标伪装成根内路径，让调用方的词法边界检查失效。
    const target = resolve(raw);
    return (await isFile(target)) ? { root: '', path: target, kind: 'absolute' } : null;
  }

  const rootList = [...new Set(roots.map((root) => resolve(root)))];
  const want = normalizeWorkspaceWant(raw);
  const base = want.split('/').pop()!;

  // ① 直拼优先：真实存在的精确相对路径（例如 active 根内的 `service/config.json`）
  //    必须先于根基名亲和命中，否则根内真有同名子目录时会被另一个同名根截胡。
  for (let i = 0; i < rootList.length; i++) {
    const direct = resolve(rootList[i]!, raw);
    if (await isFile(direct)) return { root: rootList[i]!, path: direct, kind: 'direct' };
  }

  // ② 根基名亲和：AI 用 `app-api/config/x.json` 指代非 active 根时，
  //    只在 `app-api` 这个根内找。根名重复（两个同名目录）时不做亲和，
  //    落到下面的通用解析，避免按根序猜。
  const affinity = rootAffinityOf(rootList, raw);
  if (affinity) {
    const { root, rel } = affinity;
    const direct = resolve(root, rel);
    if (await isFile(direct)) return { root, path: direct, kind: 'direct' };
    const relWant = normalizeWorkspaceWant(rel);
    const relBase = relWant.split('/').pop()!;
    const found = await walkWorkspaceRoot(root, relWant, relBase);
    if (found.suffix) return { root, path: found.suffix, kind: 'suffix' };
    if (found.names.length === 1) return { root, path: found.names[0]!, kind: 'name' };
    // 既然引用明确点名了根，就不该再落到别的根做模糊/同名兜底。
    return null;
  }

  // ③ 全树模糊：后缀档优先；同名档只在全部根合计唯一时放行。
  const nameHits: WorkspaceFileHit[] = [];
  for (let i = 0; i < rootList.length; i++) {
    const found = await walkWorkspaceRoot(rootList[i]!, want, base);
    if (found.suffix) return { root: rootList[i]!, path: found.suffix, kind: 'suffix' };
    for (const p of found.names) {
      if (nameHits.length < SAME_NAME_AMBIGUITY_LIMIT) nameHits.push({ root: rootList[i]!, path: p, kind: 'name' });
    }
    // 裸文件名没有后缀档可再命中；已收集到两个同名即可判定歧义，无需继续扫其余根。
    if (!want.includes('/') && nameHits.length >= SAME_NAME_AMBIGUITY_LIMIT) return null;
  }
  return nameHits.length === 1 ? nameHits[0]! : null;
}

/** 单根版本（保留既有调用面）：等价于只传一个根的 `resolveWorkspaceFileInRoots`。 */
export async function resolveWorkspaceFile(root: string, rawPath: string): Promise<string | null> {
  const hit = await resolveWorkspaceFileInRoots([root], rawPath);
  return hit?.path ?? null;
}

/** 桌面 fs:resolve 的会话级入口：按会话全部工作区根解析 + 边界闸口。
 *  独立成函数是为了让「只认 cwd」的回归能被单测直接打红（而不是藏在
 *  registerIpc 的闭包里无人覆盖）。 */
export async function resolveSessionWorkspaceFile(
  meta: Pick<SessionMeta, 'cwd' | 'workspaceRoots' | 'chatMode'>,
  rawPath: string,
): Promise<string | null> {
  if (meta.chatMode !== 'work') return null;
  const roots = sessionRootsOf(meta);
  if (roots.length === 0) return null;
  const raw = rawPath.trim();
  // 绝对路径先归一化 `..` 再判界：`root\..\secret` 的词法前缀看起来仍在根内。
  const target = isAbsolute(raw) ? resolve(raw) : raw;
  if (isAbsolute(raw) && !roots.some((root) => isPathWithin(target, root))) {
    const artifactRoot = extractEngineArtifactRoot(raw);
    if (!artifactRoot) return null;
    const resolvedArtifactRoot = resolve(artifactRoot);
    if (!isPathWithin(target, resolvedArtifactRoot)) return null;
    try {
      assertInside(resolvedArtifactRoot, target);
      const st = await stat(target);
      return st.isFile() ? target : null;
    } catch {
      return null;
    }
  }
  const hit = await resolveWorkspaceFileInRoots(roots, target);
  // 纵深防御：相对直拼可能带 `..` 逃逸，命中结果必须仍落在会话根集合内。
  if (!hit || !roots.some((root) => isPathWithin(hit.path, root))) return null;
  return hit.path;
}

/** 工作区文本搜索的封顶参数：扫描深度 / 时限 / 二进制嗅探窗口 / 命中行截窗。 */
const SEARCH_MAX_DEPTH = 12;
const SEARCH_DEADLINE_MS = 10_000;
export const SEARCH_SNIFF_BYTES = 8 * 1024;
const SEARCH_HIT_TEXT_CAP = 400;
/** 文件处理并发度（VSCode/ripgrep 并行 walker 思想）：Node 的 fs IO 走
 *  libuv 线程池，有界并发即可吃满磁盘；目录遍历与文件池两段并行。 */
const SEARCH_CONCURRENCY = 12;
/** 明确的二进制扩展名（静态查表）：读盘前先跳过，再兜底 null 字节嗅探。 */
export const SEARCH_BINARY_EXT: Record<string, true> = {
  '.png': true, '.jpg': true, '.jpeg': true, '.gif': true, '.webp': true, '.ico': true,
  '.bmp': true, '.avif': true, '.zip': true, '.gz': true, '.rar': true, '.7z': true,
  '.exe': true, '.dll': true, '.so': true, '.dylib': true, '.bin': true, '.woff': true,
  '.woff2': true, '.ttf': true, '.otf': true, '.eot': true, '.mp3': true, '.mp4': true,
  '.webm': true, '.mov': true, '.pdf': true, '.jar': true, '.class': true, '.wasm': true,
  '.pyc': true, '.o': true, '.a': true, '.lib': true, '.db': true, '.sqlite': true, '.asar': true,
};

/** 超长命中行截窗：保住首命中前一点上下文，前后 … 表示截断。 */
function clampHitText(line: string, idx: number): string {
  if (line.length <= SEARCH_HIT_TEXT_CAP) return line;
  const start = Math.max(0, idx - 80);
  return `${start > 0 ? '…' : ''}${line.slice(start, start + SEARCH_HIT_TEXT_CAP)}…`;
}

/** 工作区文本搜索（按并行与预筛思想）：并发扫描 root
 *  （并发目录遍历 + 有界并发文件池 + 文本级预筛 —— 整文本先一次 indexOf/test，
 *  命中才做行分割，无命中文件完全跳过逐行分配），跳过语义与旧版一致：IGNORED
 *  目录 / symlink-junction / 二进制 / 超大文件；文件数、每文件命中数与扫描时限
 *  封顶，达任一上限置 truncated 供渲染层提示截断。新调用会取消上一次未完成的
 *  扫描（last-wins，同 VSCode search 的 cancellation 语义）。 */
let searchEpoch = 0;
export async function searchWorkspaceText(root: string, req: FsSearchRequest = { query: '' }): Promise<FsSearchResult> {
  if (!req.query) return { files: [], hitCount: 0, truncated: false, scanned: 0 };
  // 正则恒无 g 标志：String.search 可重复调用、不吃 lastIndex。
  // 先编译校验（非法正则抛错不应取消在途的旧搜索，故在递增 epoch 之前）。
  const re = req.regex ? new RegExp(req.query, req.caseSensitive ? '' : 'i') : null;
  const needleLower = re || req.caseSensitive ? null : req.query.toLowerCase();
  // 锚点正则（^/$）的行级与整文本级语义在多行结构上分叉：行级 ^ = 行首、
  // 整文本 ^ = 串首；CRLF 下行级 $ 匹配 \r 剥除后的行尾而整文本 $ 在 \n 前。
  // 此类正则预筛会漏检 —— 保守跳过预筛、直接全行扫描（仅损失性能不失正确）。
  const anchoredRegex = re ? /[$^]/.test(re.source) : false;
  const findIn = (line: string): number => {
    if (re) return line.search(re);
    if (req.caseSensitive) return line.indexOf(req.query);
    return line.toLowerCase().indexOf(needleLower!);
  };
  const epoch = ++searchEpoch;

  const maxFiles = req.maxFiles ?? 50;
  const maxHitsPerFile = req.maxHitsPerFile ?? 20;
  const maxFileSize = req.maxFileSize ?? 1024 * 1024;
  const deadline = Date.now() + SEARCH_DEADLINE_MS;
  const rootAbs = resolve(root);
  const files: FsSearchFileHits[] = [];
  let hitCount = 0;
  let scanned = 0;
  let truncated = false;
  // 收敛标志：任一封顶 / 超时 / 被更新搜索取代后置位，walk 与 worker 据此早退。
  let done = false;

  const outOfTime = (): boolean => {
    if (Date.now() > deadline) {
      truncated = true;
      done = true;
      return true;
    }
    return false;
  };
  const superseded = (): boolean => {
    if (epoch !== searchEpoch) {
      done = true;
      return true;
    }
    return false;
  };

  /** 单文件：尺寸闸门 → 读盘 → 二进制嗅探 → 文本级预筛 → 行级定位（仅预筛命中后）。 */
  const scanFile = async (full: string): Promise<void> => {
    if (done) return;
    if (files.length >= maxFiles) {
      truncated = true;
      done = true;
      return;
    }
    if (outOfTime() || superseded()) return;
    let size: number;
    try {
      size = (await stat(full)).size;
    } catch {
      return;
    }
    if (size > maxFileSize) return;
    let buf: Buffer;
    try {
      buf = await readFile(full);
    } catch {
      return;
    }
    scanned++;
    // null 字节嗅探：文本文件几乎不会在前 8KB 出现 \0。
    if (buf.subarray(0, SEARCH_SNIFF_BYTES).includes(0)) return;
    // buffer 级预筛（rg literal fast-path 同思想）：整文本一次 indexOf/test，
    // 大多数文件无命中，直接跳过行分割与逐行 toLowerCase（旧版的主要开销）。
    // 行级可命中 ⟹ 文本级必命中（匹配对子串封闭；锚点正则除外，上方已跳过）。
    const text = buf.toString('utf8');
    const miss = re
      ? !anchoredRegex && !re.test(text)
      : req.caseSensitive
        ? !text.includes(req.query)
        : !text.toLowerCase().includes(needleLower!);
    if (miss) return;
    const lines = text.split('\n');
    const hits: FsSearchHit[] = [];
    let fileTruncated = false;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!.replace(/\r$/, '');
      const idx = findIn(raw);
      if (idx < 0) continue;
      if (hits.length >= maxHitsPerFile) {
        fileTruncated = true;
        break;
      }
      hits.push({ line: i + 1, text: clampHitText(raw, idx) });
    }
    if (hits.length <= 0) return;
    if (files.length >= maxFiles) {
      truncated = true;
      done = true;
      return;
    }
    files.push({
      path: full,
      relPath: relative(rootAbs, full).replace(/[\\/]+/g, '/'),
      hits,
      ...(fileTruncated ? { truncated: true } : {}),
    });
    hitCount += hits.length;
  };

  // 文件队列 + 空闲唤醒 worker 池：walk 一边列举一边入队，固定数量 worker 并行
  // 消费，列举与读盘两阶段自然交叠。单线程 JS + 同步入队/notify 无丢失唤醒：
  // worker 睡前必已 shift 失败，其后的每个 push 都配套 notify。
  const queue: string[] = [];
  const idle: Array<() => void> = [];
  let closed = false;
  // 单唤醒：每 push 一项只叫醒一个 idle worker，惊群会让未抢到者白跑一轮
  // 入睡/唤醒微任务；push N 项调 N 次，自然唤醒足量 worker。
  const notify = (): void => {
    idle.shift()?.();
  };
  // 收尾需全员退出，单独全量唤醒。
  const notifyAll = (): void => {
    while (idle.length > 0) idle.shift()!();
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const full = queue.shift();
      if (full === undefined) {
        if (closed) return;
        await new Promise<void>((r) => idle.push(r));
        continue;
      }
      await scanFile(full);
    }
  };
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < SEARCH_CONCURRENCY; i++) {
    const w = worker();
    // 提前挂接 rejection，防 walk 进行期间 worker reject 走 unhandled 告警；
    // Promise.all(workers) 用原始 promise，异常照常上抛（与旧版传播语义一致）。
    w.catch(() => undefined);
    workers.push(w);
  }

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (done || depth > SEARCH_MAX_DEPTH) return;
    if (files.length >= maxFiles) {
      truncated = true;
      done = true;
      return;
    }
    if (outOfTime() || superseded()) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限/坏链 — 跳过该子树（同 resolveWorkspaceFile）
    }
    const subdirs: string[] = [];
    for (const e of entries) {
      if (IGNORED.has(e.name)) continue;
      // symlink/junction 一律不穿透：防环、防扫出工作区外。
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        subdirs.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (SEARCH_BINARY_EXT[extname(e.name).toLowerCase()]) continue;
      queue.push(full);
      notify();
    }
    await Promise.all(subdirs.map((d) => walk(d, depth + 1)));
  };
  try {
    await walk(rootAbs, 0);
  } finally {
    closed = true;
    notifyAll();
    await Promise.all(workers);
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, hitCount, truncated, scanned };
}

export async function readFilePreview(path: string, full = false): Promise<FileContent> {
  const info = await stat(path);
  const ext = extname(path).slice(1).toLowerCase();
  // full = true：编辑器进入编辑态时读全量（截断草稿保存会半个文件覆盖整个文件），
  // 不受预览上限约束。
  if (full) return { path, text: await readFile(path, 'utf8'), truncated: false, ext };
  if (info.size <= PREVIEW_FULL_CAP) {
    return { path, text: await readFile(path, 'utf8'), truncated: false, ext };
  }
  const buf = Buffer.alloc(PREVIEW_FULL_CAP);
  const { open } = await import('node:fs/promises');
  const fh = await open(path, 'r');
  try {
    await fh.read(buf, 0, PREVIEW_FULL_CAP, 0);
  } finally {
    await fh.close();
  }
  // 截断点可能劈开多字节字符：末尾的替换字符会让字节数反而超上限（HTML 预览管线
  // 按字节卡 2MB），按字符边界裁掉它。
  const text = buf.toString('utf8').replace(/\uFFFD$/, '');
  return { path, text, truncated: true, ext };
}

export async function writeFileChecked(path: string, text: string, root: string, guardRules: FsGuardRule[] = []): Promise<void> {
  assertInside(root, resolve(path));
  if (guardRules.length) {
    // 判前先 realpath（不存在则祖先拼回），防 symlink 绕过敏感目录表。
    const realTarget = realpathResolved(path);
    try {
      assertFsEditAllowed(guardRules, realTarget);
    } catch (err) {
      // 只记路径与命中规则（错误消息内）— 文件内容绝不入日志。
      log.warn('fs', 'write blocked by fsGuard rule', { path: realTarget });
      throw err;
    }
  }
  await writeFile(path, text, 'utf8');
  invalidateGitStatusCache(root);
}

/** Create a new file or folder inside `parentDir` (FileTree 的内联新建行，
 *  VS Code Explorer 同款语义)。文件以独占方式创建（已存在则报错，不覆盖）；
 *  文件夹要求父目录已存在，不做递归创建（防止一次输入悄悄建出多层目录）。
 *  Returns the new absolute path. Boundary-checked to root. */
export async function createEntry(
  root: string,
  parentDir: string,
  name: string,
  kind: FsCreateKind,
  guardRules: FsGuardRule[] = [],
): Promise<string> {
  const resolvedParent = resolve(parentDir);
  assertInside(root, resolvedParent);
  const parentInfo = await stat(resolvedParent).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  });
  if (!parentInfo?.isDirectory()) {
    throw new Error(L('目标不是目录', 'Target is not a directory'));
  }

  const safeName = name.trim();
  if (safeName.includes('/') || safeName.includes('\\') || safeName === '.' || safeName === '..' || !safeName) {
    throw new Error(L('无效的文件名', 'Invalid file name'));
  }

  const target = join(resolvedParent, safeName);
  assertInside(root, target);
  if (guardRules.length) {
    // 判前先 realpath（不存在则祖先拼回），与 writeFileChecked 同口径防 symlink 绕过。
    const realTarget = realpathResolved(target);
    try {
      assertFsEditAllowed(guardRules, realTarget);
    } catch (err) {
      log.warn('fs', 'create blocked by fsGuard rule', { path: realTarget });
      throw err;
    }
  }

  try {
    if (kind === 'folder') {
      await mkdir(target);
    } else {
      await writeFile(target, '', { encoding: 'utf8', flag: 'wx' });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(L(`目标已存在：${safeName}`, `Target already exists: ${safeName}`));
    }
    throw err;
  }
  log.info('fs', 'created', { path: target, kind });
  invalidateGitStatusCache(root);
  return target;
}

/** Porcelain git status keyed by absolute path → short code (M/A/D/U/R…)。
 *  `??`（未跟踪）归一化为 U —— 对用户即「新增文件」，跟 VS Code 徽标一致，
 *  避免树里出现语义不明的 `?`。
 *  —— 用 `-uall`：默认 `normal` 会把整棵 untracked 子目录折叠成一条 `?? dir/`
 *  路径，丢掉了 dir 下面的文件。树的前缀汇总依赖「叶子级路径」才能把祖先
 *  目录（如 src/sentry-upload/）点亮、再让子文件挂上 U 徽标，IDE 体验的「不
 *  展开也能看到目录下还有未跟踪文件」就是靠这个；仓库 root 一次性扫，由
 *  .gitignore 把 build/node_modules 之类大目录挡掉，不必担心性能。 */
/** git status 超时上限（防高 I/O 压力或损坏仓库下无限 hanging）。 */
const GIT_STATUS_TIMEOUT_MS = 15_000;
/** git status 短 TTL 缓存：吸收切 Tab、多根重入、窗口焦点连发导致的重复全树扫描。 */
const GIT_STATUS_CACHE_TTL_MS = 2_500;
/** 嵌套仓库并发扫描上限，避免 16 个子仓同时起 32 个 git 进程打爆 I/O。 */
const NESTED_REPO_CONCURRENCY = 4;

const GIT_STATUS_CACHE_MAX_ENTRIES = 64;
const GIT_STATUS_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const gitStatusCache = new BoundedLruCache<string, { at: number; data: GitStatusWithIgnored }>({
  maxEntries: GIT_STATUS_CACHE_MAX_ENTRIES,
  maxBytes: GIT_STATUS_CACHE_MAX_BYTES,
  sizeOf: (key, entry) =>
    key.length * 2 +
    (Object.keys(entry.data.status).length + entry.data.ignored.length) * 128 +
    64,
});
interface GitStatusInFlightEntry {
  promise: Promise<GitStatusWithIgnored>;
  stale: boolean;
}
const gitStatusInFlight = new Map<string, GitStatusInFlightEntry>();

function gitStatusCacheKey(root: string): string {
  const normalized = resolve(root);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 写操作后主动失效对应工作区根的 git status 短缓存与在途旧请求（不传 root 则清空全表）。 */
export function invalidateGitStatusCache(root?: string): void {
  if (!root) {
    gitStatusCache.clear();
    for (const entry of gitStatusInFlight.values()) entry.stale = true;
    gitStatusInFlight.clear();
    return;
  }
  const key = gitStatusCacheKey(root);
  gitStatusCache.delete(key);
  const cur = gitStatusInFlight.get(key);
  if (cur) {
    cur.stale = true;
    gitStatusInFlight.delete(key);
  }
}

/** 仅测试：重置 git status 短缓存与在途单飞表。 */
export function resetGitStatusCacheForTest(): void {
  gitStatusCache.clear();
  for (const entry of gitStatusInFlight.values()) entry.stale = true;
  gitStatusInFlight.clear();
}

export async function gitStatus(root: string): Promise<Record<string, string>> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-z', '-uall', '--no-renames'], {
      cwd: root,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: GIT_STATUS_TIMEOUT_MS,
    });
    return parsePorcelainStatus(root, stdout);
  } catch {
    return {}; // not a git repo / git missing / timeout — silent
  }
}

/** git status 每根结果（状态码 map + 被忽略路径集合）。 */
export interface GitStatusWithIgnored {
  status: Record<string, string>;
  ignored: string[];
}

/** 嵌套仓库发现的有界参数：深度 3 层（root 直接子目录 = 第 1 层）、仓库数
 *  封顶 16。只列目录项、跳过 IGNORED 大目录，扫描代价有界。 */
const NESTED_REPO_MAX_DEPTH = 3;
const NESTED_REPO_MAX_COUNT = 16;

/** 在 root 下做有界 DFS 找嵌套 git 仓库（`.git` 目录，或 worktree/submodule
 *  的 `.git` 指针文件），返回仓库目录绝对路径。root 自身是仓库不算嵌套（主
 *  status 已覆盖），但仍继续向其内部找嵌套；发现的仓库不再向其内部深入
 *  （它自己的 status 覆盖整棵子树；再深一层的 submodule 不展开，保持有界）。
 *  导出给 WorktreeService 做隔离检出前的嵌套仓库提示。 */
export async function findNestedRepos(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 目录不可读 — 跳过
    }
    // `.git` 目录（常规仓库）或文件（worktree/submodule 指针）都算仓库标记；
    // root 自身是仓库不算嵌套（主 status 覆盖），继续向下找嵌套。
    if (dir !== root && entries.some((e) => e.name === '.git')) {
      out.push(dir);
      return; // 嵌套仓库：收编并止步，不向仓库内部深入
    }
    if (depth >= NESTED_REPO_MAX_DEPTH) return;
    for (const e of entries) {
      if (out.length >= NESTED_REPO_MAX_COUNT) return;
      if (!e.isDirectory() || IGNORED.has(e.name)) continue;
      await walk(join(dir, e.name), depth + 1);
    }
  };
  await walk(root, 0);
  return out;
}

/** 单仓库版 status + ignored：并行跑两条 porcelain（减半串行等待），不做嵌套发现。 */
async function gitStatusInRepo(root: string): Promise<GitStatusWithIgnored> {
  const [status, ignored] = await Promise.all([
    gitStatus(root),
    execFileAsync('git', ['status', '--porcelain', '-z', '--ignored=matching', '--no-renames'], {
      cwd: root,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: GIT_STATUS_TIMEOUT_MS,
    })
      .then(({ stdout }) => parsePorcelainIgnored(root, stdout))
      .catch(() => [] as string[]),
  ]);
  return { status, ignored };
}

async function runGitStatusWithIgnoredUncached(root: string): Promise<GitStatusWithIgnored> {
  const [self, nested] = await Promise.all([gitStatusInRepo(root), findNestedRepos(root)]);
  if (nested.length === 0) return self;
  const status = { ...self.status };
  const ignored = [...self.ignored];
  for (const repoDir of nested) delete status[repoDir];
  const subs: GitStatusWithIgnored[] = new Array(nested.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(NESTED_REPO_CONCURRENCY, nested.length) }, async () => {
    while (cursor < nested.length) {
      const idx = cursor++;
      subs[idx] = await gitStatusInRepo(nested[idx]!);
    }
  });
  await Promise.all(workers);
  for (const r of subs) {
    Object.assign(status, r.status);
    ignored.push(...r.ignored);
  }
  return { status, ignored };
}

/** git status + 被忽略清单（含每 root 单飞 + 短 TTL 缓存 + 代次防写后/fresh 乱序回写 + 15s 超时 + 嵌套仓并发封顶）。 */
export async function gitStatusWithIgnored(root: string, opts?: { fresh?: boolean }): Promise<GitStatusWithIgnored> {
  const key = gitStatusCacheKey(root);
  if (!opts?.fresh) {
    const cached = gitStatusCache.get(key);
    if (cached && Date.now() - cached.at < GIT_STATUS_CACHE_TTL_MS) {
      return cached.data;
    }
    const inflight = gitStatusInFlight.get(key);
    if (inflight && !inflight.stale) return inflight.promise;
  } else {
    const prev = gitStatusInFlight.get(key);
    if (prev) prev.stale = true;
  }
  const entry: GitStatusInFlightEntry = {
    stale: false,
    promise: Promise.resolve({ status: {}, ignored: [] }),
  };
  entry.promise = runGitStatusWithIgnoredUncached(root)
    .then((data) => {
      if (!entry.stale && gitStatusInFlight.get(key) === entry) {
        gitStatusCache.set(key, { at: Date.now(), data });
      }
      return data;
    })
    .finally(() => {
      if (gitStatusInFlight.get(key) === entry) gitStatusInFlight.delete(key);
    });
  gitStatusInFlight.set(key, entry);
  return entry.promise;
}

/** Porcelain `-z` 字节流（状态部分）→ { 绝对路径: 单字母码 }。复用 parsePorcelainV1Z
 *  保留原始路径空白并安全消费 R/C 双段记录；非 git 仓库 / git 缺失由调用方 catch。 */
function parsePorcelainStatus(root: string, stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rec of parsePorcelainV1Z(stdout)) {
    const code = rec.xy.trim();
    if (!code) continue;
    const short = code[0] === ' ' ? code[1]! : code[0]!;
    out[resolve(root, rec.path)] = short === '?' ? 'U' : short;
  }
  return out;
}

/** Porcelain `-z` 字节流 → `!!` 条目的绝对路径列表（其余状态条目丢弃）。 */
function parsePorcelainIgnored(root: string, stdout: string): string[] {
  const out: string[] = [];
  for (const rec of parsePorcelainV1Z(stdout)) {
    if (rec.xy !== '!!') continue;
    out.push(resolve(root, rec.path));
  }
  return out;
}

/** 单文件 git 基准：HEAD 版本内容 + 文件级变更状态，供编辑器逐行标记。
 *  非 git 仓库 / HEAD 无该文件（新增、未跟踪）/ 二进制 → base 为 null，
 *  渲染端按「相对 HEAD 全新增」或「无标记」处理；失败一律静默降级。 */
export async function gitBaseContent(root: string, path: string): Promise<GitBaseContent> {
  try {
    // 从文件所在目录向上发现仓库，而不是 -C root：root 无 git、子目录是
    // 嵌套仓库时文件级基准照样能解析（root 是仓库时二者结果相同）。
    const repo = await execFileAsync('git', ['-C', dirname(resolve(path)), 'rev-parse', '--show-toplevel'], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const repoRoot = repo.stdout.trim();
    if (!repoRoot) return { base: null, status: '' };
    const rel = relative(repoRoot, resolve(path)).split('\\').join('/');
    let status = '';
    try {
      const st = await execFileAsync('git', ['-C', repoRoot, 'status', '--porcelain', '--', rel], {
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const line = st.stdout.split('\n')[0] ?? '';
      const code = line.slice(0, 2).trim();
      status = code ? (code[0] === ' ' ? code[1]! : code[0]!) : '';
      if (status === '?') status = 'U';
    } catch {
      /* 单文件状态查询失败 — 保持无状态 */
    }
    let base: string | null = null;
    try {
      const show = await execFileAsync('git', ['-C', repoRoot, 'show', `HEAD:${rel}`], {
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
      // 二进制内容含 NUL，逐行 diff 无意义 → 视为无基准。
      if (!show.stdout.includes('\0')) base = show.stdout;
    } catch {
      /* HEAD 无此文件 = 新增/未跟踪 */
    }
    return { base, status };
  } catch {
    // git 缺失 / 非仓库 — 静默降级为无标记
    return { base: null, status: '' };
  }
}

/** Open a path in an external tool. Falls back to OS default where possible. */
export async function openIn(target: OpenTarget, path: string): Promise<void> {
  switch (target) {
    case 'explorer': {
      // 目录直接打开其内容（workspace/project 菜单的“在文件管理器中打开”）；
      // 文件则在父目录中定位选中。
      const isDir = await stat(path).then((s) => s.isDirectory()).catch(() => false);
      if (isDir) await shell.openPath(path);
      else shell.showItemInFolder(path);
      return;
    }
    case 'vscode':
    case 'cursor':
    case 'antigravity':
      await openEditor(target, path);
      return;
    case 'wt': {
      const dir = await asDirectory(path);
      if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', ['-a', 'Terminal', dir]);
        return;
      }
      // Windows Terminal：-d 要求目录（文件预览传的是文件，先转父目录）；
      // 且必须先探测——spawnDetached 带 shell:true，命令缺失不会抛错
      // （cmd 静默退出），不能靠 try/catch 兑底；缺失退回经典 PowerShell。
      if (await hasCommand('wt')) await spawnDetached(['wt', '-d', `"${dir}"`]);
      else await spawnDetached(['start', 'powershell', '-NoExit'], dir);
      return;
    }
    case 'gitbash': {
      // Git Bash：用绝对路径 + shell:false 启动——含空格的安装路径（
      // C:\Program Files\Git）经 cmd 会被拆成 "C:\Program"，历史上
      // “点了没反应”就是这个坑；--cd 定位到目标目录（文件则取父目录，
      // spawn 的 cwd 为文件路径会 ENOENT 静默失败）。
      const dir = await asDirectory(path);
      for (const exe of gitBashCandidates()) {
        if (await launchExe(exe, [`--cd=${dir}`], dir)) return;
      }
      await reportMissing('gitbash');
      return;
    }
    case 'browser': {
      const raw = path.trim();
      const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(raw);
      const isScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) && !isWindowsDrive;
      if (!isScheme && !existsSync(resolve(raw))) {
        throw new Error(L(`文件不存在，无法在浏览器中打开：${raw}`, `File does not exist: ${raw}`));
      }
      const isFileUrl = isScheme && /^file:/i.test(raw);
      // 中央兜底闸：本地文件只放行浏览器能渲染的类型（渲染层 linkActions 已有同一道
      // 闸，这里防的是「新增调用点 / 内部复用 / devtools」绕过渲染层的情形）。
      // 判定真源 @shared/localLinks：md / txt / 代码 / json 在浏览器里只会显示原始
      // 文本，pdf / 图片 / 网页 / SVG / XML 才放行。
      if ((!isScheme || isFileUrl) && !isBrowserDocumentPath(raw)) {
        throw new Error(
          L(`该文件类型不支持在浏览器中打开：${raw}`, `Unsupported file type for browser: ${raw}`),
        );
      }
      const target = isScheme ? raw : pathToFileURL(resolve(raw)).href;
      try {
        await shell.openExternal(target);
      } catch {
        throw new Error(L(`无法调用系统默认浏览器打开：${path}`, `Could not open in default browser: ${path}`));
      }
      return;
    }
    default:
      await shell.openPath(path);
  }
}

// ------------------------------------------------------------------ helpers

/** 终端类 opener 只接受目录：文件预览传的是文件路径，取父目录
 *  （spawn 的 cwd / wt -d / git-bash --cd 收到文件路径都会静默失败）。 */
async function asDirectory(path: string): Promise<string> {
  const isDir = await stat(path).then((s) => s.isDirectory()).catch(() => false);
  return isDir ? path : dirname(path);
}

/** 将拖入的外部文件/文件夹拷贝到工作区根目录（文件树拖放导入）。
 *  目标与源同路径则跳过（避免拷贝自身）；逐个尽力，单个失败不阻断其余。
 *  @returns 成功导入的个数。 */
export async function importPaths(root: string, srcPaths: string[]): Promise<number> {
  const rootAbs = resolve(root);
  let ok = 0;
  for (const src of srcPaths) {
    try {
      const srcAbs = resolve(src);
      const dest = join(rootAbs, basename(srcAbs));
      if (resolve(dest) === srcAbs) continue; // 源已在目录里，无需拷贝
      await cp(srcAbs, dest, { recursive: true, force: true, errorOnExist: false });
      ok++;
    } catch (err) {
      log.error('fs', 'import failed', { src }, err);
    }
  }
  if (ok > 0) invalidateGitStatusCache(root);
  return ok;
}

async function spawnDetached(argv: string[], cwd?: string): Promise<void> {
  const [cmd, ...args] = argv;
  const { spawn } = await import('node:child_process');
  const child = spawn(cmd!, args, { cwd, detached: true, stdio: 'ignore', shell: true, windowsHide: false });
  child.unref();
}

/** 命令是否在 PATH 上（where/which）— shell:true 的 spawn 对缺失命令不报错，只能事前探。 */
async function hasCommand(cmd: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [cmd], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// -------- external openers（编辑器 / Git Bash 的健壮解析与启动）--------

/** 各 opener 的展示名（缺失提示用）。 */
const OPENER_NAMES: Partial<Record<OpenTarget, string>> = {
  vscode: 'VS Code',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  gitbash: 'Git Bash',
};

/** Windows 上各编辑器可执行文件的常见安装路径（首个存在者即用）。
 *  注意 Antigravity 安装目录名为 "Antigravity IDE"（带空格）。 */
function editorCandidates(target: OpenTarget): string[] {
  if (process.platform === 'darwin') {
    const appNames =
      target === 'vscode'
        ? ['Visual Studio Code.app', 'Visual Studio Code - Insiders.app']
        : target === 'cursor'
          ? ['Cursor.app']
          : target === 'antigravity'
            ? ['Antigravity.app', 'Antigravity IDE.app']
            : [];
    const bases = ['/Applications', join(homedir(), 'Applications')];
    const out: string[] = [];
    for (const base of bases) {
      for (const appName of appNames) {
        out.push(join(base, appName));
      }
    }
    return out;
  }
  if (process.platform !== 'win32') return [];
  const { LOCALAPPDATA: LA, PROGRAMFILES: PF } = process.env;
  const PF86 = process.env['PROGRAMFILES(X86)'];
  const j = (base: string | undefined, ...rest: string[]): string => (base ? join(base, ...rest) : '');
  const list =
    target === 'vscode'
      ? [j(LA, 'Programs', 'Microsoft VS Code', 'Code.exe'), j(PF, 'Microsoft VS Code', 'Code.exe'), j(PF86, 'Microsoft VS Code', 'Code.exe')]
      : target === 'cursor'
        ? [j(LA, 'Programs', 'cursor', 'Cursor.exe'), j(LA, 'Programs', 'Cursor', 'Cursor.exe')]
        : target === 'antigravity'
          ? [
              j(LA, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
              j(LA, 'Programs', 'Antigravity', 'Antigravity.exe'),
              j(PF, 'Antigravity IDE', 'Antigravity IDE.exe'),
            ]
          : [];
  return list.filter(Boolean);
}

/** PATH 上可尝试的命令名（绝对路径找不到时的跨平台/自定义安装兑底）。 */
const EDITOR_PATH_CMDS: Partial<Record<OpenTarget, string[]>> = {
  vscode: ['code'],
  cursor: ['cursor'],
  antigravity: ['antigravity', 'antigravity-ide'],
};

/** Git Bash 常见安装路径。 */
function gitBashCandidates(): string[] {
  const { PROGRAMFILES: PF, LOCALAPPDATA: LA } = process.env;
  const PF86 = process.env['PROGRAMFILES(X86)'];
  return [PF && join(PF, 'Git', 'git-bash.exe'), PF86 && join(PF86, 'Git', 'git-bash.exe'), LA && join(LA, 'Programs', 'Git', 'git-bash.exe')].filter(
    (p): p is string => Boolean(p),
  );
}

/** 用绝对路径启动 GUI 程序（shell:false — args 走数组，含空格路径不被 cmd 拆断）。 */
async function launchExe(exe: string, args: string[], cwd?: string): Promise<boolean> {
  if (!existsSync(exe)) return false;
  const { spawn } = await import('node:child_process');
  if (process.platform === 'darwin' && exe.endsWith('.app')) {
    spawn('/usr/bin/open', ['-a', exe, ...args], { cwd, detached: true, stdio: 'ignore' }).unref();
    return true;
  }
  spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false }).unref();
  return true;
}

/** 用 PATH 上的命令启动（Windows .cmd 需 shell:true；POSIX 直接 argv 启动免 shell 注入）。 */
async function launchOnPath(cmd: string, path: string): Promise<boolean> {
  if (!(await hasCommand(cmd))) return false;
  if (process.platform !== 'win32') {
    const { spawn } = await import('node:child_process');
    spawn(cmd, [path], { detached: true, stdio: 'ignore', shell: false }).unref();
    return true;
  }
  await spawnDetached([cmd, `"${path}"`]);
  return true;
}

/** 打开编辑器：优先绝对路径（最稳），回退 PATH 命令；都没有则提示缺失。 */
async function openEditor(target: OpenTarget, path: string): Promise<void> {
  for (const exe of editorCandidates(target)) {
    if (await launchExe(exe, [path])) return;
  }
  for (const cmd of EDITOR_PATH_CMDS[target] ?? []) {
    if (await launchOnPath(cmd, path)) return;
  }
  await reportMissing(target);
}

/** 未检测到目标程序时弹原生提示（避免历史上“点了没反应”的静默失败）。 */
async function reportMissing(target: OpenTarget): Promise<void> {
  const name = OPENER_NAMES[target] ?? target;
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const opts = {
    type: 'warning' as const,
    message: L(`未检测到 ${name}`, `${name} not detected`),
    detail: L(`没有找到 ${name} 的可执行文件，请确认已安装后重试。`, `Could not find an executable for ${name}. Make sure it is installed, then retry.`),
    buttons: [L('知道了', 'OK')],
  };
  if (win) await dialog.showMessageBox(win, opts);
  else await dialog.showMessageBox(opts);
}

/** 单个 opener 是否本机可用：任一绝对路径候选存在，或任一 PATH 命令存在。
 *  与 openIn 实际启动用的同一份 candidates——“检测说有 = 打开一定能开”。 */
async function isOpenerAvailable(id: OpenerId): Promise<boolean> {
  const exePaths = id === 'gitbash' ? gitBashCandidates() : editorCandidates(id);
  if (exePaths.some((p) => existsSync(p))) return true;
  const cmds = id === 'gitbash' ? [] : EDITOR_PATH_CMDS[id] ?? [];
  for (const cmd of cmds) {
    if (await hasCommand(cmd)) return true;
  }
  return false;
}

/** 探测全部「外部打开」目标的本机可用性（进程级缓存，force 重探）。
 *  启动后由渲染层拉一次；菜单据此隐藏未安装项（而非点了才弹缺失提示）。 */
let openerCache: OpenerAvailability | undefined;
export async function detectOpeners(force = false): Promise<OpenerAvailability> {
  if (openerCache && !force) return openerCache;
  const ids: OpenerId[] = ['vscode', 'cursor', 'antigravity', 'gitbash'];
  const results = await Promise.all(ids.map((id) => isOpenerAvailable(id)));
  openerCache = Object.fromEntries(ids.map((id, i) => [id, results[i]!])) as OpenerAvailability;
  return openerCache;
}

/** Throw if `target` escapes `root` (path-traversal / symlink guard)。
 *  root 与 target 均先 realpath（不存在的走最近已存在祖先拼回）再比较，
 *  防 symlink 逃逸；抛错语义与消息保持不变。 */
export function assertInside(root: string, target: string): void {
  const rel = relative(realpathResolved(root), realpathResolved(target));
  if (rel === '') return;
  if (rel.startsWith('..') || (rel.includes('..' + sep))) {
    throw new Error(L(`路径越界，拒绝访问工作区之外：${target}`, `Path escapes the workspace, access denied: ${target}`));
  }
}

/** Rename (or move) a file/directory. newName is the new basename only.
 *  Returns the new absolute path. Boundary-checked to root. */
export async function renameEntry(root: string, oldPath: string, newName: string): Promise<string> {
  const resolvedOld = resolve(oldPath);
  assertInside(root, resolvedOld);
  // newName must be a plain filename — no path separators
  if (newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') {
    throw new Error(L('无效的文件名', 'Invalid file name'));
  }
  const newPath = join(dirname(resolvedOld), newName);
  assertInside(root, newPath);
  // Check target doesn't already exist
  try {
    await stat(newPath);
    throw new Error(L(`目标已存在：${newName}`, `Target already exists: ${newName}`));
  } catch (e: unknown) {
    if (e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  try {
    await rename(resolvedOld, newPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const name = basename(resolvedOld);
    if (code === 'EBUSY') {
      throw new Error(L(`重命名失败，文件正被其他程序占用：${name}`, `Failed to rename, file is locked by another program: ${name}`));
    }
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(L(`重命名失败，没有权限或文件受保护：${name}`, `Failed to rename, permission denied or file is protected: ${name}`));
    }
    throw err;
  }
  log.info('fs', 'renamed', { from: resolvedOld, to: newPath });
  invalidateGitStatusCache(root);
  return newPath;
}

/** True when `path` exists; ENOENT is treated as false, other stat errors propagate.
 *  渲染层「已打开文件是否还在磁盘上」的探针走此函数（fs:exists）：**只认 ENOENT 为
 *  「确定不存在」**，权限/网络盘瞬断等其它错误照常抛出 —— 调用方据此区分
 *  「真被删了」与「暂时读不到」，后者不得据此关闭预览（VS Code 同款二次确认语义）。 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Resolve a target path inside destDir, keeping the source basename.
 *  Throws a localized error when the target already exists. */
async function targetPathFor(root: string, source: string, destDir: string): Promise<{ resolvedSource: string; resolvedDest: string; target: string }> {
  const resolvedSource = resolve(source);
  assertInside(root, resolvedSource);
  const resolvedDest = resolve(destDir);
  assertInside(root, resolvedDest);
  const destInfo = await stat(resolvedDest).catch(() => null);
  if (!destInfo?.isDirectory()) {
    throw new Error(L('目标不是目录', 'Target is not a directory'));
  }
  const target = join(resolvedDest, basename(resolvedSource));
  if (await pathExists(target)) {
    throw new Error(L(`目标已存在：${basename(target)}`, `Target already exists: ${basename(target)}`));
  }
  return { resolvedSource, resolvedDest, target };
}

/** Resolve the destination for a copy. When the plain basename is available it is
 *  used unchanged; otherwise an Explorer-style localized “name - 副本 (n)” /
 *  “name - copy (n)” name is generated so in-place paste never fails. */
async function copyTargetFor(root: string, source: string, destDir: string): Promise<{ resolvedSource: string; resolvedDest: string; target: string }> {
  const resolvedSource = resolve(source);
  assertInside(root, resolvedSource);
  const resolvedDest = resolve(destDir);
  assertInside(root, resolvedDest);
  const destInfo = await stat(resolvedDest).catch(() => null);
  if (!destInfo?.isDirectory()) {
    throw new Error(L('目标不是目录', 'Target is not a directory'));
  }

  const sourceName = basename(resolvedSource);
  const plainTarget = join(resolvedDest, sourceName);
  if (!(await pathExists(plainTarget))) {
    return { resolvedSource, resolvedDest, target: plainTarget };
  }

  // Collision: derive “name - 副本”/“name - copy”, then “(2)”, “(3)”, …
  // Directories keep their whole name as the stem (including dots).
  const sourceInfo = await stat(resolvedSource).catch(() => null);
  const isDirectory = sourceInfo?.isDirectory() ?? false;
  const ext = isDirectory ? '' : extname(sourceName);
  const stem = sourceName.slice(0, sourceName.length - ext.length);
  const suffix = L('副本', 'copy');
  for (let n = 1; n <= 9999; n++) {
    const candidateName = n === 1 ? `${stem} - ${suffix}${ext}` : `${stem} - ${suffix} (${n})${ext}`;
    const candidate = join(resolvedDest, candidateName);
    if (!(await pathExists(candidate))) {
      return { resolvedSource, resolvedDest, target: candidate };
    }
  }
  throw new Error(L('无法生成不冲突的副本名称', 'Could not generate a unique copy name'));
}

/** Move a file/directory into another directory inside the workspace boundary.
 *  Returns the new absolute path. */
export async function moveEntry(root: string, oldPath: string, destDir: string): Promise<string> {
  const { resolvedSource, target } = await targetPathFor(root, oldPath, destDir);
  await rename(resolvedSource, target);
  log.info('fs', 'moved', { from: resolvedSource, to: target });
  invalidateGitStatusCache(root);
  return target;
}

/** Copy a file/directory into another directory inside the workspace boundary.
 *  Returns the new absolute path. Name collisions get a localized “副本/copy”
 *  suffix instead of failing, which makes in-place paste behave like Explorer. */
export async function copyEntry(root: string, oldPath: string, destDir: string): Promise<string> {
  const { resolvedSource, target } = await copyTargetFor(root, oldPath, destDir);
  await cp(resolvedSource, target, { recursive: true, force: false, errorOnExist: true });
  log.info('fs', 'copied', { from: resolvedSource, to: target });
  invalidateGitStatusCache(root);
  return target;
}

/** Delete a file or directory (recursive). Boundary-checked to root. */
export async function deleteEntry(root: string, path: string): Promise<boolean> {
  const resolved = resolve(path);
  assertInside(root, resolved);
  // Don't allow deleting the root itself
  const rel = relative(realpathResolved(root), realpathResolved(resolved));
  if (!rel || rel === '.') {
    throw new Error(L('不能删除工作区根目录', 'Cannot delete the workspace root'));
  }
  try {
    await rm(resolved, { recursive: true });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const name = basename(resolved);
    if (code === 'EBUSY') {
      throw new Error(L(`删除失败，文件或目录正被其他程序占用：${name}`, `Failed to delete, file or directory is locked by another program: ${name}`));
    }
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(L(`删除失败，没有权限或文件受保护：${name}`, `Failed to delete, permission denied or file is protected: ${name}`));
    }
    throw err;
  }
  log.info('fs', 'deleted', { path: resolved });
  invalidateGitStatusCache(root);
  return true;
}
