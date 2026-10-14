/**
 * externalFolderTarget — 「通过 CyberSlots 打开」传进来的**目标目录解析**（纯逻辑，可单测）。
 *
 * 与 `externalFolderGate`（投递去重判据）分工：本模块只回答「这串 argv 里的目标目录
 * 是哪个」，不碰 Electron、不看时钟、不投递。
 *
 * ── 为什么不能「取第一个存在的目录」 ───────────────────────────────────────
 * 2026-10-14 实测故障（Windows）：资源管理器的注册命令是**开发态**命令行
 *
 *     "D:\demo\cyberslots\node_modules\electron\dist\electron.exe" "D:\demo\cyberslots" "%1"
 *
 * 于是右键 `D:\projects\scanner` 时真实 argv 是
 * `[electron.exe, D:\demo\cyberslots, D:\projects\scanner]` —— 第一个位置参数
 * 是 **Electron 的应用目录（appPath）**，目标目录在**最后一个**位置参数。旧实现从
 * `argv[1]` 起取第一个存在的目录，于是把 `D:\demo\cyberslots` 当成目标：新建会话
 * 预选目标与会话 cwd 全错，且日志里根本没有 `scanner` 出现过（没有任何报错，
 * 这就是最难排查的形态）。
 *
 * 之所以「取末位」在两个方向上都成立：
 *   - 目标目录恒由启动器**追加在最后**（`%1` / `%V` / `%F` 都在命令行尾部）；
 *   - Electron/Chromium 重建命令行时插入的额外参数（`--allow-file-access-from-files`、
 *     `--original-process-start-time=…` 等）都是 `-` 开头，会被跳过。
 *
 * **未验证前提（评审标注）**：Electron 官方文档只说 second-instance 的 argv「顺序可能变、
 * 可能被追加参数」，并建议需要原样参数时改用 `additionalData` —— 即「开关一定在位置参数
 * 之前」并非承诺（实测确实有开关被插在中间，见 electron/electron#20322）。因此这里**只**
 * 依赖「`-` 前缀可排除开关」这一条；若有朝一日 Chromium 追加了**非开关**参数且它恰是已存在
 * 的目录，兜底路径会选错 —— 这正是载荷通道（广播方解析、首实例只认结果）存在的意义。
 * 再叠一道「跳过本应用自身的 appPath / exe 所在目录」，即使出现「目标在前、appPath 在后」
 * 的启动形态也不会误判。
 *
 * 调用方（`src/main/index.ts`）对**同一个目标**用两条独立路径求解：第二实例在广播前
 * 先解析并随 `requestSingleInstanceLock(additionalData)` 传出（argv 会被 Chromium
 * 追加/重排，additionalData 不会），首实例优先采用该字段；拿不到（老版本广播方）时
 * 退回本条判据自行解析 argv。
 */

import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/**
 * 规范化用于「是不是同一个路径」的比较：Windows 大小写不敏感 + 去掉尾部路径分隔符。
 * 剥完只剩分隔符本身（POSIX 根 `/`）时保留原值；`D:\` 剥成 `d:` 与 `d:\` 等价，无害。
 */
export function normalizeForCompare(p: string, platform: string): string {
  const stripped = p.replace(/[/\\]+$/, '');
  const s = stripped.length > 0 ? stripped : p;
  return platform === 'win32' ? s.toLowerCase() : s;
}

/** 是否为「本应用自身」的路径（appPath 目录本体，或 exe 所在目录）。
 *
 * 用 resolve 归一化两侧：`D:\app` 与 `D:\app\` 必须视为同一路径 —— 否则注册命令里带尾
 * 分隔符时会漏过自身路径判据（2026-10-14 评审指出；`normalizeForCompare` 已剥尾分隔符，
 * 这里再叠一层 resolve 以覆盖 `.`/`..` 形态）。
 */
function isSelfPath(candidate: string, selfPaths: readonly string[], platform: string): boolean {
  const target = normalizeForCompare(resolve(candidate), platform);
  return selfPaths.some(
    (self) => self.length > 0 && normalizeForCompare(resolve(self), platform) === target,
  );
}

/** 存在且是目录（读不到/不存在一律 false —— 解析阶段绝不允许抛给启动链路）。 */
function isExistingDirectory(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 从 argv 里解析出目标工作目录。
 *
 * @param argv      进程命令行（`process.argv` 或 `second-instance` 回调的 argv）。
 * @param selfPaths 本应用自身的路径（`app.getAppPath()`、exe 所在目录）：命中即跳过。
 * @param cwd       相对路径的解析基准（默认 `process.cwd()`；注入以便单测）。
 * @param platform  用于路径比较的大小写口径（默认 `process.platform`；注入以便单测）。
 * @returns 绝对目录路径；解析不出返回 null（调用方据此不投递任何事件）。
 */
export function pickExternalFolder(
  argv: readonly string[],
  selfPaths: readonly string[] = [],
  cwd: string = process.cwd(),
  platform: string = process.platform,
): string | null {
  // 从末位往前扫：目标目录是启动器追加的最后一个位置参数（见文件头）。取首个命中的
  // 可读目录即可 —— 「跳过自身路径」只是兜底，不影响正常形态。
  for (let i = argv.length - 1; i >= 1; i--) {
    const raw = argv[i]?.trim();
    // 开关（含 Electron 追加的 `--user-data-dir=…` 等）与空参数一律不是目录。
    if (!raw || raw.startsWith('-')) continue;
    // 先解析成绝对路径再与自身路径比对：`D:\app\.`（或 cwd 恰为 appPath 时的 `.`）
    // 归一化后就是 appPath 本身 —— 拿**原始字面量**去比会漏过去（2026-10-14 自审修正）。
    // `resolve` 只做纯字符串拼装，不会抛（读取/存在性判断在下一步，各自 try/catch）。
    const abs = resolve(cwd, raw);
    // 开发态启动命令里第一个位置参数就是 appPath（本轮故障的元凶），必须跳过。
    if (isSelfPath(abs, selfPaths, platform)) continue;
    if (isExistingDirectory(abs)) return abs;
  }
  return null;
}

/**
 * 取「exe 所在目录」——与 `app.getAppPath()` 一起构成自身路径集合。
 *
 * 纯字符串计算（不判断存在性）：Windows 上 `dirname('D:\\a\\b.exe') === 'D:\\a'`，
 * Unix 同理；拿不到分隔符时原样返回（比较时自然不命中，不影响主判据）。
 *
 * 盘根特例：`D:\CyberSlots.exe` 的父目录是 `D:`（盘相对）而非 `D:\`，而 path.resolve
 * 产出的盘根是 `D:\` —— 不补分隔符就会「归一化后相等」，把**用户右键的盘根**误判成
 * 自身路径而静默不投递（评审 nit，已按此修）。
 */
export function executableDir(execPath: string): string {
  const idx = Math.max(execPath.lastIndexOf('/'), execPath.lastIndexOf('\\'));
  if (idx <= 0) return execPath;
  const dir = execPath.slice(0, idx);
  return /^[a-zA-Z]:$/.test(dir) ? `${dir}\\` : dir;
}

/**
 * 校验**广播方随载荷传来**的目标目录（评审 F3）。
 *
 * 为什么必须校验而不是直接信任：载荷是另一进程算出来的字符串，可能（a）在广播与处理之间
 * 被改名/删除，（b）来自另一个版本或异常启动器，是相对路径/文件路径。直接投递会让渲染层
 * `openExternalFolder` 拿到一个不存在的 `cwd`（旧的 argv 兜底路径至少还过 `existsSync`）。
 * 校验不通过一律返回 null（调用方**不投递**）—— 宁可这次少开一次，也不给渲染层一个假目标。
 */
export function validateExternalTarget(
  raw: string,
  opts: { cwd?: string; isDirectory?: (path: string) => boolean } = {},
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 相对路径一律拒：两端 cwd 未必相同（Explorer 启动时首实例可能在 system32），
  // 「解析得出一个目录」不代表它是用户选的那个。
  if (!isAbsolute(trimmed)) return null;
  const abs = resolve(trimmed);
  const isDirectory = opts.isDirectory ?? isExistingDirectory;
  try {
    return isDirectory(abs) ? abs : null;
  } catch {
    return null;
  }
}

/** 第二实例目标目录的求解结果：目标 + 来源（用于日志与用例判别）。 */
export interface SecondInstanceTarget {
  folder: string | null;
  /** `payload` = 采用广播方解析结果；`argv` = 广播方未带字段，本地兜底解析；`none` = 无目标。 */
  targetFrom: 'payload' | 'argv' | 'none';
}

/**
 * 首实例在 `second-instance` 里**如何确定目标目录**（评审要求抽成纯函数：这是本次修复的
 * 核心分支，原先埋在 `index.ts` 里零覆盖 —— 把 `=== undefined` 手改成 `!` 或删掉 `null`
 * 分支都能让全套用例保持全绿，而线上会退回「自解析 argv 选错目录」）。
 *
 * 三态语义（`readExternalFolderTarget` 的返回值）：
 *   - `undefined`：广播方**没有**这个字段（未升级的老版本）→ 本地解析 argv 兜底；
 *   - `null`     ：广播方解析过、确实没有目标 → **不投递**，也**不**退回本地解析；
 *   - `string`   ：广播方认定的目标 → 校验通过即采用，不通过按 `null` 处理。
 */
export function resolveSecondInstanceFolder(input: {
  /** 载荷里的目标目录：`undefined` 表示字段缺失。 */
  payloadFolder: string | null | undefined;
  /** `second-instance` 回调给的 argv（仅在载荷字段缺失时使用）。 */
  argv: readonly string[];
  selfPaths?: readonly string[];
  /** 兜底解析相对路径时的基准（`second-instance` 回调的 workingDirectory）。 */
  cwd?: string;
  platform?: string;
  isDirectory?: (path: string) => boolean;
}): SecondInstanceTarget {
  if (input.payloadFolder !== undefined) {
    if (input.payloadFolder === null) return { folder: null, targetFrom: 'none' };
    const validated = validateExternalTarget(input.payloadFolder, { isDirectory: input.isDirectory });
    return validated === null
      ? { folder: null, targetFrom: 'none' }
      : { folder: validated, targetFrom: 'payload' };
  }
  const folder = pickExternalFolder(
    input.argv,
    input.selfPaths ?? [],
    input.cwd,
    input.platform,
  );
  return folder === null ? { folder: null, targetFrom: 'none' } : { folder, targetFrom: 'argv' };
}
