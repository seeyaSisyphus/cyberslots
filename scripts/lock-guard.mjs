#!/usr/bin/env node
/**
 * lock-guard — 打包前置「输出目录被占用」判据（pack:dir / pack:dir:linux / dist / dist:installer / dist:portable 共用）。
 *
 * 为什么必须有（契约 340）：electron-builder 的 `emptyDir(appOutDir)` 是**先删后建**的破坏性
 * 操作。此刻目录里若还有被占用的文件，copyDir 会在第一个 unlink 上抛 EBUSY 而中止，留下
 * 「被掏空但没重建」的残骸 —— exe/DLL 因占用幸存、其余全失，而进程照常运行掩盖了产物已废
 * （2026-10-02 实证）。所以破坏性步骤之前必须能判定占用，且判据必须与 emptyDir 的**删除**
 * 口径一致。
 *
 * 判据为什么要分两层（2026-10-09 实测纠偏，原实现只用 rename 一层且口径写错）：
 *   · Windows 上「运行中的映像（exe/dll）」与「被映射的数据文件」是**可改名、不可删除**的，
 *     而 emptyDir 做的是删除。实测（本机 Electron 44.5.1，32 个 CyberSlots 进程正从
 *     `dist/win-unpacked` 运行）：
 *       CyberSlots.exe      改名成功（MoveFileW=OK；被 23 个进程持有）  ← emptyDir 会在这里失败
 *       icudtl.dat          改名成功（被 23 个进程持有）
 *       resources/app.asar  改名失败（Win32 错误 32 = 共享冲突，持有人正是运行中的应用）
 *     对照实验：把一份 ping.exe 跑起来 → 改名成功、unlink 报 EPERM；杀掉进程后 unlink 立刻成功。
 *     也就是说：**改名探测对「应用正从该目录运行」这个最致命场景是瞎的**，当时能拦住全靠
 *     app.asar 恰好被 Electron 以「不含 FILE_SHARE_DELETE」的方式持有 —— 单点信号，且随
 *     Electron 实现漂移（旧注释里那条「icudtl.dat 被占用时 rename EBUSY」在本机已不成立）。
 *     更糟的是探针遇到文件不存在就跳过，而残骸态（resources/** 已被上次中断的打包删掉）
 *     恰好没有 app.asar —— 闸口会判「空闲」放行破坏性打包，正是它要拦的那次事故。
 *   · 故**主判据 = 有没有进程正从目标目录运行**（进程可执行路径前缀匹配；用
 *     ELECTRON_RUN_AS_NODE 拉起的引擎/中继子进程路径同为该 exe，天然覆盖），
 *     `renameSync` 降级为**补充信号**（覆盖「应用已退出但仍有残留句柄」的残余占用）。
 *
 * 纪律（契约 205）：① `--selftest` 合成反例证明它真会拦；③ 通过时**自陈覆盖面**（比对了多少条
 * 进程、探测了多少个文件、跳过多少不存在）；扫描不可信（清单为空 / 找不到本进程）在 Windows
 * 上按**阻断**处理 —— 宁可让用户先关掉应用，也不要在占用状态下开一次会掏空产物的打包
 * （紧急放行口：`--skip-lock-gate` / `DIST_SKIP_LOCK_GATE=1`，跳过即视为自担风险）。
 *
 * 已知边界：① 受保护/提权进程的可执行路径读不到（枚举时跳过），这类占用只剩 rename 探测兜底；
 * ② 主判据已证实占用时**不做** rename 探测（不动运行中应用的文件），故那种情况下报告里不会列
 * 「被锁文件」—— 占用进程清单本身就是阻断依据。
 *
 * 平台面（2026-10-16 补，契约 340）：目标平台由 `scripts/pack-target.mjs` 单一真源给出 —— 配置
 * 文件、appOutDir 目录名（Windows `win-unpacked` / Linux `linux-unpacked`）、嵌套探测面代表文件
 * （原生依赖包名与侧车源码后缀都不同）全部按平台取。此前这里写死 Windows 口径，于是 Linux 产物
 * 在闸口眼里是「目标目录不存在 → 跳过探测 → 通过」：实证 —— 本机多个 `cyberslots` 进程正从
 * `dist/linux-unpacked` 运行（当日快照 15 → 7，随渲染/引擎子进程生灭浮动），`--check` 仍报「通过」。
 * Linux 上另改用 `/proc/<pid>/exe` 做**精确**枚举（内核给出的真实
 * 可执行路径，比 `ps` 的 argv[0] 可靠；相对路径启动 / argv0 被改写都能认），并剥掉内核给「已被
 * unlink 的运行中映像」附加的 ` (deleted)` 后缀 —— 不剥的话，恰恰是被上一次打包掏空过的幽灵实例
 * 会从占用清单里消失，闸口在它最该拦的场景假绿。
 *
 * 用法：
 *   node scripts/lock-guard.mjs --check             # 检查真实仓库的 Windows 产物目录
 *   node scripts/lock-guard.mjs --check --linux     # 检查真实仓库的 Linux 产物目录
 *   node scripts/lock-guard.mjs --selftest          # 反例自检（改坏判据必须红）
 *   import { assertOutputDirFree } from './lock-guard.mjs'
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectExecution } from './module-main.mjs';
import {
  DEFAULT_PACK_TARGET,
  PACK_TARGETS,
  appOutDirNameFor,
  nativeUnpackedEntriesFor,
  packTargetFor,
  resolveEffectiveArchs,
  resolvePackTarget,
  unpackedEntryCandidates,
} from './pack-target.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOCK_PROBE_SUFFIX = '.cs-lockprobe';

/** 构造目标平台（+ 可选架构）的嵌套代表文件清单。 */
function buildProbeNestedFiles(target, arch) {
  const nativeEntries = nativeUnpackedEntriesFor(target, arch);
  return [
    `${target.resourcesRelative}/app.asar`,
    // 每个 asarUnpack 实体按**全部落位候选**登记（hoisted / 嵌在 node-pty 下）：
    // 安装把平台二进制放在哪边不可预知，只存声明位会让探测面在另一种落位下静默缩水。
    ...nativeEntries.flatMap((entry) => unpackedEntryCandidates(entry)),
    target.localeProbeFile,
    `${target.resourcesRelative}/relay-server/relay.js`,
    target.sidecarSourceFile,
  ];
}

export const PROBE_NESTED_FILES_BY_PLATFORM = Object.fromEntries(
  Object.values(PACK_TARGETS).map((target) => [target.platform, buildProbeNestedFiles(target)]),
);

/**
 * 目标平台的嵌套代表文件清单（`packTargetFor` 严格判定：未知平台抛错）。
 * 支持按 `arch` 展开 `darwin` arm64/x64 原生依赖（避免 `--x64` 构建时探错 arm64 条目而缩水）。
 */
export function probeNestedFiles(platform = DEFAULT_PACK_TARGET.platform, arch) {
  const target = packTargetFor(platform);
  return arch ? buildProbeNestedFiles(target, arch) : PROBE_NESTED_FILES_BY_PLATFORM[target.platform];
}

/** 路径比较口径：统一分隔符、去尾斜杠、小写（Windows 路径大小写不敏感）。 */
export function normalizePath(p) {
  return String(p ?? '')
    .replace(/\\/gu, '/')
    .replace(/\/+$/u, '')
    .toLowerCase();
}

/**
 * 目标平台配置的顶层 `directories.output`（缺失回落 `dist`）。
 * 只认这两行、不引 yaml 依赖：输出目录是「闸口探测面」与「builder 实际落盘面」的单一真源，
 * 写死在闸口里会在配置改动后静默探测错目录（假绿）。配置文件名由平台决定（见 pack-target.mjs）——
 * Linux 产物读的是 `electron-builder-linux.yml`，拿 Windows 配置的输出目录去探同样是假绿。
 *
 * **必须沿 `extends` 链解析**（2026-10-30 修复）：公共配置下沉后 `directories.output` 在
 * `electron-builder-base.yml` 里，平台文件不再自己声明 —— 只读平台文件会「恰好」回落 `dist`
 * 而掩盖问题；一旦公共配置换了输出目录，闸口就会继续探旧目录 → 占用状态下的破坏性打包放行。
 * 口径与 electron-builder 的 `loadParentConfig` 一致：`extends` 是**相对项目根**的路径
 * （app-builder-lib：`path.resolve(projectDir, spec)`，不是相对当前配置文件所在目录），可递归；
 * 父配置自己的 `directories.output` 覆盖孙辈。异常一律 fail closed（抛错，不回落默认值）：
 *   · 根配置不存在 → 保留历史回落 `dist`（全新 checkout / 非打包仓库的调用面）；
 *   · 链上父配置读不到 / `extends` 形态不受支持（数组、空值）/ 成环 / 链过深 → 抛错点名。
 * 回落 `dist` 在这些情形下是**假绿温床**：builder 会按它解析出的输出目录落盘，闸口却按 `dist`
 * 去探，两边一旦分叉，占用探测就看不见正在运行的产物。
 */
export function outputDirFromConfig(root, { configFile = DEFAULT_PACK_TARGET.configFile, readFile = readFileSync } = {}) {
  let current = resolve(root, configFile);
  const chain = [];
  for (;;) {
    if (chain.length > MAX_EXTENDS_DEPTH) {
      throw new Error(`配置 extends 链过深（>${MAX_EXTENDS_DEPTH} 层）：${chain.join(' → ')}`);
    }
    if (chain.includes(current)) {
      throw new Error(`配置 extends 成环：${[...chain, current].join(' → ')}`);
    }
    chain.push(current);
    let yml;
    try {
      yml = readFile(current, 'utf8');
    } catch (err) {
      if (chain.length === 1) return OUTPUT_DIR_FALLBACK;
      const why = err?.code ?? err?.message ?? String(err);
      throw new Error(`配置 ${current} 的父配置读不到（${why}）：extends 链 ${chain.join(' → ')} 无法解析，输出目录不可判定`);
    }
    const own = directoriesOutputOf(yml);
    if (own) return own;
    const parent = extendsTargetOf(yml);
    if (parent === null) return OUTPUT_DIR_FALLBACK; // 没有 output 也没有 extends：与 builder 默认口径一致
    if (!parent) {
      throw new Error(`配置 ${current} 的 extends 形态不受支持（数组 / 空值）：只接受相对项目根的路径，输出目录不可判定`);
    }
    current = resolve(root, parent);
  }
}

/** electron-builder 的默认输出目录（没在配置链里声明时 builder 也落这里）。 */
const OUTPUT_DIR_FALLBACK = 'dist';
/** extends 链深度上限：防病态配置把闸口拖死（正常最多 2 层）。 */
const MAX_EXTENDS_DEPTH = 16;

/** `directories.output` 的读法：只认顶层 `directories:` 块里的 `output:`，注释行不干扰。 */
function directoriesOutputOf(yml) {
  const block = /^directories:[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))*)/mu.exec(yml);
  const hit = block ? /^[ \t]+output:[ \t]*["']?([^"'\s#]+)/mu.exec(block[1]) : null;
  return hit ? hit[1] : null;
}

/**
 * 顶层 `extends` 的值：`null` = 没有声明；`''` = 声明了但形态不受支持（数组 / 空标量）。
 * 只认行内标量 —— 数组形态（`extends:` 换行 + `- xxx`）在 electron-builder 里也受支持，
 * 但本仓配置从不用它，闸口不支持就明确报错，不猜一份可能错的输出目录。
 */
function extendsTargetOf(yml) {
  const scalar = /^extends:[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/mu.exec(yml);
  if (scalar) return (scalar[1] ?? scalar[2] ?? scalar[3]).trim();
  if (/^extends:[ \t]*(?:#.*)?$/mu.test(yml)) return '';
  return null;
}

/**
 * 打包解包目录 = `<output>/<平台 appOutDir 名>`（electron-builder 的 appOutDir）：
 * Windows `win-unpacked` / Linux `linux-unpacked`。目录名与配置都按平台取，
 * 未知平台由 `packTargetFor` 抛错（不再回落 Windows 口径 —— 那会静默探错目录）。
 * `output` 沿配置的 `extends` 链解析（见 outputDirFromConfig），与 builder 实际落盘面同源。
 * @param {string} root
 * @param {{ platform?: string, configFile?: string, arch?: string, readFile?: (path: string, encoding: string) => string }} [options]
 */
export function appOutDirFrom(
  root,
  { platform = DEFAULT_PACK_TARGET.platform, configFile, arch, readFile = readFileSync } = {},
) {
  const config = configFile ?? packTargetFor(platform).configFile;
  return resolve(root, outputDirFromConfig(root, { configFile: config, readFile }), appOutDirNameFor(platform, arch));
}

/**
 * 纯决策：哪些进程正从 outDir 里运行（前缀匹配，且不吃同前缀的兄弟目录）。
 * `processes` 允许含 null / 缺字段条目：真实清单来自外部命令解析，健壮性由这里兜住。
 * @param {{ outDir?: string, processes?: Array<{ pid?: number, name?: string, path?: string } | null | undefined> }} args
 * @returns {Array<{ pid?: number, name?: string, path?: string }>}
 */
export function decideOutputDirOccupancy({ outDir, processes = [] }) {
  const dir = normalizePath(outDir);
  if (!dir) return [];
  return processes.filter((proc) => {
    const exe = normalizePath(proc?.path);
    if (!exe) return false;
    return exe === dir || exe.startsWith(`${dir}/`);
  });
}

/** 解析 `ConvertTo-Json` 输出（0 / 1 / N 条都要能解析）；非法 JSON 必须抛，不得静默当空清单。 */
export function parseProcessList(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  const raw = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((e) => ({ pid: Number(e?.pid) || 0, name: String(e?.name ?? ''), path: String(e?.path ?? '') }))
    .filter((e) => e.path);
}

/** PowerShell 命令：枚举「可执行路径可读」的进程，UTF-8 输出（PS 5.1 需显式指定）。 */
const WIN_ENUM_COMMAND = [
  '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);',
  '$OutputEncoding=[System.Text.UTF8Encoding]::new($false);',
  'Get-Process -ErrorAction SilentlyContinue | ForEach-Object {',
  '  $p = $_; $path = $null; try { $path = $p.Path } catch { }',
  '  if ($path) { [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; path = $path } }',
  '} | ConvertTo-Json -Compress',
].join(' ');

function encodeUtf16Base64(text) {
  return Buffer.from(text, 'utf16le').toString('base64');
}

/** 首选 pwsh（输出默认 UTF-8），缺失回落系统自带 powershell.exe。 */
function pickWindowsShell(runner) {
  for (const shell of ['pwsh', 'powershell.exe']) {
    const probe = runner(shell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!probe.error) return shell;
  }
  return null;
}

/**
 * Linux：直接读 `/proc/<pid>/exe`（内核维护的**可执行文件真实路径**）。
 *
 * 比 `ps -eo args=` 取 argv[0] 可靠：相对路径启动、argv[0] 被改写、`ELECTRON_RUN_AS_NODE`
 * 拉起的子进程都能认；也省掉一次子进程。两个必须处理的细节：
 *   · 权限不足 / 进程刚退出 → `readlink` 抛错，跳过该条（与 Windows 侧「读不到路径就跳过」同口径）；
 *   · **运行中已被 unlink 的映像**（上一次打包把产物掏空重建过，老实例还在跑）内核会给路径加
 *     ` (deleted)` 后缀 —— 必须剥掉再比对：不剥的话这种「幽灵实例」会从占用清单里消失，
 *     而它恰恰是占用闸口最该拦的形态（它的文件已经不在目录里了，可它仍在跑、仍占着单实例锁）。
 * @param {{ procRoot?: string, readdir?: (path: string) => string[], readlink?: (path: string) => string }} [options]
 *   注入点供测试替换 /proc 读取（真实调用不传）。
 * @returns {{ processes: Array<{ pid: number, name: string, path: string }>, error: string | null }}
 */
export function collectProcProcesses({ procRoot = '/proc', readdir = readdirSync, readlink = readlinkSync } = {}) {
  let entries;
  try {
    entries = readdir(procRoot);
  } catch (err) {
    return { processes: [], error: `无法读取 ${procRoot}（${err?.message ?? String(err)}）` };
  }
  const processes = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(String(entry))) continue;
    let target;
    try {
      target = String(readlink(posix.join(procRoot, String(entry), 'exe')));
    } catch {
      continue; // 读不到（权限 / 已退出）→ 跳过，不伪造成空路径条目
    }
    const path = target.replace(/ \(deleted\)$/u, '');
    if (!path) continue;
    processes.push({ pid: Number(entry), name: posix.basename(path), path });
  }
  return { processes, error: null };
}

/**
 * 枚举本机进程（pid / 名称 / 可执行路径）。返回 `{ processes, error, note }`：
 * error 非空 = 扫描不可信（调用方在 Windows 上按阻断处理），绝不能当成「清单为空 = 空闲」。
 */
export function collectProcesses({
  platform = process.platform,
  execPath = process.execPath,
  run = spawnSync,
  env = process.env,
} = {}) {
  const note = [];
  if (platform === 'win32') {
    const shell = pickWindowsShell(run);
    if (!shell) return { processes: [], error: '未找到 pwsh / powershell.exe，无法枚举进程', note };
    const r = run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeUtf16Base64(WIN_ENUM_COMMAND)], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env,
    });
    if (r.error || r.status !== 0) {
      const why = r.error ? r.error.message : `exit=${r.status ?? 'null'}`;
      return { processes: [], error: `进程枚举失败（${shell} ${why}）`, note };
    }
    let processes;
    try {
      processes = parseProcessList(r.stdout);
    } catch (err) {
      return { processes: [], error: `进程清单解析失败：${err instanceof Error ? err.message : String(err)}`, note };
    }
    if (String(r.stdout ?? '').includes('\uFFFD')) note.push('进程清单含替换字符（编码可疑），路径匹配可能失真');
    return { processes, error: canaryError(processes, execPath, note), note };
  }

  // Linux 是一等产物平台（`pack:dir:linux` → `dist/linux-unpacked`），主判据必须在这里真的成立，
  // 故走 /proc 精确枚举；只有 /proc 不可用（容器裁剪 / 非 Linux 内核）才回落 ps 的 best-effort。
  if (platform === 'linux') {
    const proc = collectProcProcesses();
    if (!proc.error) return { processes: proc.processes, error: canaryError(proc.processes, execPath, note), note };
    note.push(`/proc 枚举不可用（${proc.error}），回落 ps 的 argv[0] 口径`);
  }

  // macOS：无 /proc，改用 `ps -axo pid=,comm=` 拿完整可执行路径（不会在含空格的 `.app` 路径处截断）。
  if (platform === 'darwin') {
    const r = run('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env });
    if (r.error || r.status !== 0) {
      return { processes: [], error: `ps 不可用（${r.error ? r.error.message : `exit=${r.status ?? 'null'}`}）`, note };
    }
    const processes = String(r.stdout ?? '')
      .split('\n')
      .map((line) => {
        const m = /^\s*(\d+)\s+(.*\S)\s*$/u.exec(line);
        if (!m) return null;
        const fullPath = m[2].trim();
        return fullPath ? { pid: Number(m[1]), name: basename(fullPath), path: fullPath } : null;
      })
      .filter(Boolean);
    return { processes, error: canaryError(processes, execPath, note), note };
  }

  // 其他非 Windows 兜底：只做 best-effort（按 argv[0] 判）。
  const r = run('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env });
  if (r.error || r.status !== 0) {
    return { processes: [], error: `ps 不可用（${r.error ? r.error.message : `exit=${r.status ?? 'null'}`}）`, note };
  }
  const processes = String(r.stdout ?? '')
    .split('\n')
    .map((line) => {
      const m = /^\s*(\d+)\s+(.*)$/u.exec(line);
      if (!m) return null;
      const argv0 = m[2].trim().split(/\s+/u)[0];
      return argv0 ? { pid: Number(m[1]), name: basename(argv0), path: argv0 } : null;
    })
    .filter(Boolean);
  note.push('非 Windows 平台回落 ps 的 argv[0] 口径（best-effort），仅作补充信号');
  return { processes, error: null, note };
}

/** 扫描可信度自检：清单里必须找得到本进程（全路径优先，同名兜底只记提示）。 */
function canaryError(processes, execPath, note) {
  if (processes.length === 0) return '进程清单为空';
  const want = normalizePath(execPath);
  if (processes.some((p) => normalizePath(p.path) === want)) return null;
  const wantName = basename(want);
  if (processes.some((p) => basename(normalizePath(p.path)) === wantName)) {
    note.push(`未按全路径找到本进程（${execPath}），按同名兜底继续`);
    return null;
  }
  return `进程清单里找不到本进程（${execPath}），扫描结果不可信`;
}

/**
 * 探测面：顶层全部文件（动态枚举，覆盖可执行文件 / dll·so / pak / data-path.json）+ 目标平台的
 * 嵌套代表文件。顶层是动态的，所以换平台不会漏掉主程序；嵌套面按平台取（见 probeNestedFiles）。
 */
export function probeTargets(outDir, platform = DEFAULT_PACK_TARGET.platform, arch) {
  let names = [];
  try {
    names = readdirSync(outDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
  } catch {
    /* 目录不可读：交给调用方按「不存在」处理 */
  }
  return [...healProbeResidue(outDir, names), ...probeNestedFiles(platform, arch)];
}

/**
 * 自愈探针残骸，返回自愈后的目标名（「改名 + 改回」不是原子操作，被中断就留残骸）。
 * 两种残骸都必须处理：
 *   · 只剩 `xxx.cs-lockprobe`（原件还在探针名下）→ 改回 `xxx`：否则该文件从探测面**静默消失**；
 *   · `xxx` 与 `xxx.cs-lockprobe` 并存（打包重建过 `xxx`）→ 清掉探针名下的旧副本：
 *     否则下一次改名会因目标名已存在而 **EPERM 假红**（误报占用、白阻断一次打包）。
 */
function healProbeResidue(outDir, names) {
  const healed = [];
  for (const name of names) {
    if (!name.endsWith(LOCK_PROBE_SUFFIX)) {
      healed.push(name);
      continue;
    }
    const base = name.slice(0, -LOCK_PROBE_SUFFIX.length);
    const probePath = join(outDir, name);
    const basePath = join(outDir, base);
    try {
      if (!existsSync(basePath)) {
        renameSync(probePath, basePath);
        healed.push(base);
      } else {
        unlinkSync(probePath);
      }
    } catch {
      healed.push(name); // 清不掉就照原样探测，不掩盖
    }
  }
  return healed;
}

/**
 * 清理探针名残骸（固定名清单用：原件缺失时先还原，再做存在性判定）。
 */
function recoverStaleProbe(p, probe) {
  try {
    if (!existsSync(probe)) return;
    if (!existsSync(p)) renameSync(probe, p); // 上次中断：原件还在探针名下 → 先还原
    else unlinkSync(probe); // 原件已是新的（打包重建过）→ 探针名下的旧副本清掉
  } catch {
    /* 清不掉就留给后面的改名报错，不掩盖 */
  }
}

/**
 * 改名探测（补充信号）。返回 `{ locked, probed, missing }`：locked 逐条含失败码。
 * 注意它**拦不住运行中的 exe/dll**（见文件头实测），主判据是进程扫描。
 */
export function probeRenameLocks(outDir, files = probeTargets(outDir)) {
  const locked = [];
  let probed = 0;
  let missing = 0;
  for (const f of files) {
    const p = join(outDir, f);
    const probe = `${p}${LOCK_PROBE_SUFFIX}`;
    recoverStaleProbe(p, probe); // 必须先自愈：原件缺失时要把探针名下的它还原回来
    if (!existsSync(p)) {
      missing += 1;
      continue;
    }
    try {
      renameSync(p, probe);
      renameSync(probe, p);
      probed += 1;
    } catch (err) {
      locked.push({ file: f, code: err?.code ?? String(err?.message ?? err) });
      try {
        if (existsSync(probe) && !existsSync(p)) renameSync(probe, p);
      } catch {
        /* 回滚尽力而为 */
      }
    }
  }
  return { locked, probed, missing };
}

/**
 * 汇总一次完整探测（不抛错；判定交给 evaluateOccupancy / assertOutputDirFree）。
 * @param {string} root
 * @param {{
 *   collect?: (options?: object) => { processes: Array<{ pid?: number, name?: string, path?: string } | null | undefined>, error?: string | null, note?: string[] },
 *   platform?: string,
 *   configFile?: string,
 * }} [options]
 */
export function inspectOutputDirOccupancy(
  root,
  { collect = collectProcesses, platform = DEFAULT_PACK_TARGET.platform, configFile, arch } = {},
) {
  const outDir = appOutDirFrom(root, { platform, configFile, arch });
  const dirExists = existsSync(outDir);
  // 即使输出目录已被删（Linux/macOS 允许 unlink 运行中的二进制），仍必须扫描进程以拦住持锁幽灵实例；
  // 只有基于文件改名的锁探测在目录不存在时跳过。
  const scan = collect();
  const occupants = decideOutputDirOccupancy({ outDir, processes: scan.processes });
  const probe =
    !dirExists || occupants.length > 0
      ? { locked: [], probed: 0, missing: 0 }
      : probeRenameLocks(outDir, probeTargets(outDir, platform, arch));
  return {
    outDir,
    platform,
    exists: dirExists,
    occupants,
    locked: probe.locked,
    probed: probe.probed,
    missing: probe.missing,
    scan: { count: scan.processes.length, error: scan.error ?? null, note: scan.note ?? [] },
  };
}

/**
 * 判定：是否阻断。
 *
 * 「有占用者 / 有改名失败」在**所有平台**都阻断（Linux 也一样：产物被掏空重建时老实例会变成
 * 幽灵，且它仍占着单实例锁，新构建的实例根本起不来）。
 * 只有「扫描不可信」按平台分流：Windows 上必须阻断 —— emptyDir 删不掉被占用的文件会在 copyDir
 * 第一个 unlink 上 EBUSY 中止，留下「被掏空但没重建」的残骸；Linux 上 unlink 运行中的映像会成功，
 * 不存在这种残骸形态，扫描故障只降级为告警（否则容器里 /proc 被裁剪就会白阻断一次打包）。
 */
export function evaluateOccupancy(report, { blockOnScanError = process.platform === 'win32' } = {}) {
  const reasons = [];
  if (report.scan.error && blockOnScanError) reasons.push(`占用扫描不可用：${report.scan.error}`);
  if (report.occupants.length > 0) reasons.push(`${report.occupants.length} 个进程正从目标目录运行`);
  if (report.locked.length > 0) reasons.push(`${report.locked.length} 个文件被占用（改名失败）`);
  return { blocked: reasons.length > 0, reasons };
}

/** 阻断正文：点名占用者与被锁文件 + 可执行的两条出路（出路按目标平台给，不给错平台的命令）。 */
export function formatOccupancyMessage(report, verdict) {
  const target = packTargetFor(report.platform);
  // Windows 是默认平台，`--dir` 即 Windows 口径；其他平台必须带上平台参数，否则用户照抄会打错产物。
  const platformArgs = target.platform === DEFAULT_PACK_TARGET.platform ? '--dir' : `${target.builderFlag} --dir`;
  // 阻断理由按平台说人话：Windows 是「掏空后 EBUSY 半途而废」，Linux 是「老实例变幽灵 + 单实例锁」。
  const why =
    target.platform === DEFAULT_PACK_TARGET.platform
      ? '避免 emptyDir 撞上被占用文件后半途而废，留下「被掏空但没重建」的残骸'
      : '避免把正在运行的应用目录整体换新：老实例会变成幽灵且仍占着单实例锁，新构建的实例起不来';
  const lines = [
    `目标目录被占用，已中止打包（${why}）：`,
    `  目标平台：${target.label}（配置 ${target.configFile}）`,
    `  目标目录：${report.outDir}`,
    `  判定依据：${verdict.reasons.join('；')}`,
  ];
  if (report.scan.error) lines.push(`  扫描故障：${report.scan.error}`);
  for (const p of report.occupants.slice(0, 12)) lines.push(`  · 进程 ${p.pid} ${p.name} → ${p.path}`);
  if (report.occupants.length > 12) lines.push(`  · …另有 ${report.occupants.length - 12} 个同类进程`);
  for (const l of report.locked) lines.push(`  · 文件被占用：${l.file}（${l.code}）`);
  lines.push(
    '  多半是本程序正从该目录运行（含它拉起的引擎/中继/MCP 子进程）。请先完全退出本程序再重跑；',
    `  或改用独立输出目录：node node_modules/electron-builder/cli.js --config.directories.output=dist44 ${target.builderFlag} --dir`,
    `  确认风险自担时可显式跳过本闸口：node scripts/dist.mjs ${platformArgs} --skip-lock-gate`,
  );
  return lines.join('\n');
}

/**
 * 前置闸口入口：占用即抛错（调用方在破坏性步骤之前调用）。
 * 返回探测报告，供调用方打印覆盖面（契约 205 ③）。
 * `platform` / `configFile` 决定探哪个平台的产物目录（见 pack-target.mjs 单一真源）。
 * @param {string} root
 * @param {{
 *   collect?: (options?: object) => { processes: Array<{ pid?: number, name?: string, path?: string } | null | undefined>, error?: string | null, note?: string[] },
 *   blockOnScanError?: boolean,
 *   platform?: string,
 *   configFile?: string,
 *   log?: (...data: any[]) => void,
 * }} [options]
 */
export function assertOutputDirFree(
  root,
  { collect, blockOnScanError, platform = DEFAULT_PACK_TARGET.platform, configFile, arch, log = console.log } = {},
) {
  const report = inspectOutputDirOccupancy(root, { collect, platform, configFile, arch });
  const target = packTargetFor(platform);
  log(`[lock-guard] 目标：${target.label} 产物 ${report.outDir}（配置 ${target.configFile}）`);
  if (!report.exists && report.occupants.length === 0 && !report.scan.error) {
    log(`[lock-guard] 目标目录不存在（${report.outDir}），跳过文件锁探测（进程比对 ${report.scan.count} 条无占用）`);
    return report;
  }
  const verdict = evaluateOccupancy(report, { blockOnScanError });
  if (verdict.blocked) throw new Error(formatOccupancyMessage(report, verdict));
  log(
    `[lock-guard] 目标目录空闲：比对 ${report.scan.count} 条进程、探测 ${report.probed} 个文件` +
      `（跳过 ${report.missing} 个不存在）`,
  );
  for (const n of report.scan.note) log(`[lock-guard] 提示：${n}`);
  if (report.scan.error) log(`[lock-guard] !! 占用扫描不可用（${report.scan.error}）—— 本平台按告警处理，仅剩改名探测`);
  return report;
}

/* ------------------------------------------------------------------ selftest */

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function caseLog(ok, name, detail) {
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
  return ok;
}

/** 造一个真独占锁（FILE_SHARE_NONE）：改名/删除都会失败。仅 Windows 可用。 */
function spawnExclusiveHolder(file) {
  const cmd =
    `$h=[System.IO.File]::Open('${file.replace(/'/gu, "''")}',[System.IO.FileMode]::Open,` +
    '[System.IO.FileAccess]::Read,[System.IO.FileShare]::None);Start-Sleep -Seconds 30';
  const shell = pickWindowsShell(spawnSync);
  if (!shell) return null;
  return spawn(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeUtf16Base64(cmd)], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

/** 轮询等锁生效（PowerShell 启动 ~1s，固定 sleep 会偶发假绿）。 */
function waitForRenameLock(file, timeoutMs = 12_000) {
  const probe = `${file}${LOCK_PROBE_SUFFIX}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      renameSync(file, probe);
      renameSync(probe, file);
    } catch {
      try {
        if (existsSync(probe) && !existsSync(file)) renameSync(probe, file);
      } catch {
        /* 保持被锁状态即可 */
      }
      return true;
    }
    sleep(200);
  }
  return false;
}

function runSelftest() {
  const failures = [];
  const tmpBase = join(process.env.TEMP || process.env.TMPDIR || '/tmp', `cs-lockguard-selftest-${process.pid}`);
  mkdirSync(tmpBase, { recursive: true });

  // ① 进程判据：命中 / 兄弟目录不误伤 / 目录外不误伤 / 大小写与分隔符
  const outDir = 'D:\\repo\\dist\\win-unpacked';
  const proc = (pid, path) => ({ pid, name: 'x', path });
  const occ = decideOutputDirOccupancy({
    outDir,
    processes: [
      proc(1, 'D:\\repo\\dist\\win-unpacked\\CyberSlots.exe'),
      proc(2, 'd:/repo/dist/WIN-UNPACKED/CyberSlots.exe'),
      proc(3, 'D:\\repo\\dist\\win-unpacked-old\\CyberSlots.exe'),
      proc(4, 'D:\\repo\\node_modules\\electron\\dist\\electron.exe'),
      proc(5, ''),
      proc(6, 'D:\\repo\\dist\\win-unpacked'),
    ],
  });
  failures.push(
    !caseLog(
      occ.length === 3 && occ.map((p) => p.pid).join(',') === '1,2,6',
      'decideOutputDirOccupancy 命中目录内进程、不误伤同前缀兄弟目录',
      `命中 ${occ.map((p) => p.pid).join(',') || '无'}`,
    ),
  );

  // ② 输出目录解析：配置优先、注释不干扰、缺失回落、extends 链继承与 fail closed
  const root = mkdtempSync(join(tmpBase, 'cfg-'));
  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  try {
    writeFileSync(join(root, 'electron-builder.yml'), 'appId: x\ndirectories:\n  # output: wrong\n  output: dist44\nwin:\n  target: []\n');
    failures.push(
      !caseLog(
        appOutDirFrom(root).endsWith(join('dist44', 'win-unpacked')),
        'outputDirFromConfig 认顶层 directories.output（注释行不干扰）',
        appOutDirFrom(root),
      ),
    );
    writeFileSync(join(root, 'electron-builder.yml'), 'appId: x\nwin:\n  target: []\n');
    failures.push(!caseLog(appOutDirFrom(root).endsWith(join('dist', 'win-unpacked')), 'outputDirFromConfig 缺失回落 dist'));
    rmSync(join(root, 'electron-builder.yml'));
    failures.push(!caseLog(appOutDirFrom(root).endsWith(join('dist', 'win-unpacked')), 'outputDirFromConfig 文件缺失回落 dist'));

    // extends 链（契约 340 · 2026-10-30）：output 已下沉公共配置，平台文件只写 extends。
    // 不沿链解析就会「恰好」回落 dist —— 公共配置换目录后闸口静默探错目录。
    writeFileSync(join(root, 'electron-builder-base.yml'), 'directories:\n  output: distBase\n');
    writeFileSync(join(root, 'electron-builder.yml'), 'extends: electron-builder-base.yml\n');
    failures.push(
      !caseLog(
        appOutDirFrom(root).endsWith(join('distBase', 'win-unpacked')),
        '★ outputDirFromConfig 沿 extends 继承父配置的 output（不得回落 dist）',
        appOutDirFrom(root),
      ),
    );
    writeFileSync(join(root, 'mid.yml'), 'extends: electron-builder-base.yml\n');
    writeFileSync(join(root, 'electron-builder.yml'), 'extends: mid.yml\n');
    failures.push(!caseLog(appOutDirFrom(root).endsWith(join('distBase', 'win-unpacked')), 'outputDirFromConfig 递归解析多级 extends'));
    writeFileSync(join(root, 'mid.yml'), 'directories:\n  output: distMid\nextends: electron-builder-base.yml\n');
    failures.push(!caseLog(appOutDirFrom(root).endsWith(join('distMid', 'win-unpacked')), 'outputDirFromConfig 就近声明覆盖父配置'));
    writeFileSync(join(root, 'mid.yml'), 'extends: loop.yml\n');
    writeFileSync(join(root, 'loop.yml'), 'extends: electron-builder.yml\n');
    failures.push(!caseLog(throws(() => appOutDirFrom(root)), '★ outputDirFromConfig extends 成环必须抛错（不得回落 dist）'));
    writeFileSync(join(root, 'electron-builder.yml'), 'extends: nope.yml\n');
    failures.push(!caseLog(throws(() => appOutDirFrom(root)), '★ outputDirFromConfig 父配置缺失必须抛错（不得回落 dist）'));
    writeFileSync(join(root, 'electron-builder.yml'), 'extends:\n  - a.yml\n');
    failures.push(!caseLog(throws(() => appOutDirFrom(root)), '★ outputDirFromConfig extends 数组形态必须抛错（不支持就 fail closed）'));

    // extends 相对**项目根**解析（app-builder-lib loadParentConfig: path.resolve(projectDir, spec)），
    // 不是相对当前配置文件所在目录：子目录配置 + 根 base 必须认根 base，而不是去子目录找同名。
    mkdirSync(join(root, 'configs'), { recursive: true });
    writeFileSync(join(root, 'configs/electron-builder.yml'), 'extends: electron-builder-base.yml\n');
    writeFileSync(join(root, 'configs/electron-builder-base.yml'), 'directories:\n  output: distWrong\n');
    failures.push(
      !caseLog(
        outputDirFromConfig(root, { configFile: 'configs/electron-builder.yml' }) === 'distBase',
        '★ extends 相对项目根解析（子目录配置不得按自身目录找父配置）',
        outputDirFromConfig(root, { configFile: 'configs/electron-builder.yml' }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // ③ 改名探测：空闲文件不误报 + 残骸可自愈
  const probeDir = mkdtempSync(join(tmpBase, 'probe-'));
  try {
    writeFileSync(join(probeDir, 'free.bin'), 'x');
    const free = probeRenameLocks(probeDir);
    failures.push(!caseLog(free.locked.length === 0 && free.probed === 1, 'probeRenameLocks 空闲文件不误报', JSON.stringify(free)));

    // 残骸：原件已被改名走（上次中断）→ 必须先还原，而不是报占用 / 静默跳过
    renameSync(join(probeDir, 'free.bin'), join(probeDir, `free.bin${LOCK_PROBE_SUFFIX}`));
    const healed = probeRenameLocks(probeDir);
    failures.push(
      !caseLog(
        healed.locked.length === 0 && existsSync(join(probeDir, 'free.bin')) && !existsSync(join(probeDir, `free.bin${LOCK_PROBE_SUFFIX}`)),
        'probeRenameLocks 自愈上次中断留下的探针残骸',
        JSON.stringify(healed),
      ),
    );

    // 真独占锁：改名必须报占用（这条是「能红」锚点 —— 判据失效即红）
    if (process.platform === 'win32') {
      const lockedFile = join(probeDir, 'locked.bin');
      writeFileSync(lockedFile, 'x');
      const holder = spawnExclusiveHolder(lockedFile);
      try {
        const armed = holder ? waitForRenameLock(lockedFile) : false;
        const hit = armed ? probeRenameLocks(probeDir, ['locked.bin']) : { locked: [] };
        failures.push(
          !caseLog(hit.locked.length === 1, 'probeRenameLocks 抓到真独占锁（FILE_SHARE_NONE）', JSON.stringify(hit.locked)),
        );
      } finally {
        holder?.kill();
        sleep(500); // 等持有进程退出，否则下面的清理会撞 EPERM
      }
    } else {
      console.log('  ⏭  跳过真独占锁用例（仅 Windows 可构造 FILE_SHARE_NONE）');
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }

  // ④ 判定：占用即阻断；扫描故障按平台分流
  const fake = (over) => ({ outDir, exists: true, occupants: [], locked: [], probed: 0, missing: 0, scan: { count: 1, error: null, note: [] }, ...over });
  failures.push(!caseLog(evaluateOccupancy(fake({ occupants: [proc(1, 'x')] })).blocked, 'evaluateOccupancy 有占用进程即阻断'));
  failures.push(!caseLog(evaluateOccupancy(fake({ locked: [{ file: 'a', code: 'EBUSY' }] })).blocked, 'evaluateOccupancy 有改名失败即阻断'));
  failures.push(
    !caseLog(
      evaluateOccupancy(fake({ scan: { count: 0, error: 'x', note: [] } }), { blockOnScanError: true }).blocked &&
        !evaluateOccupancy(fake({ scan: { count: 0, error: 'x', note: [] } }), { blockOnScanError: false }).blocked,
      'evaluateOccupancy 扫描故障在 Windows 阻断、其他平台不阻断',
    ),
  );
  failures.push(!caseLog(!evaluateOccupancy(fake({})).blocked, 'evaluateOccupancy 空闲放行'));

  // ⑤ 真枚举：必须能找到本进程（PowerShell 调用坏掉 / 解析坏掉即红）
  const scan = collectProcesses();
  const selfHit = scan.processes.some((p) => normalizePath(p.path) === normalizePath(process.execPath));
  failures.push(!caseLog(!scan.error && selfHit, 'collectProcesses 真枚举到本进程', scan.error ?? `${scan.processes.length} 条`));

  // ⑥ 平台面（契约 340 · 2026-10-16 补）：配置 / appOutDir / 探测面必须按平台同源 —— 此前写死
  //    Windows 口径，Linux 产物在闸口眼里是「目录不存在 → 跳过探测 → 通过」（本次修复的假绿）。
  const platRoot = mkdtempSync(join(tmpBase, 'plat-'));
  try {
    writeFileSync(join(platRoot, 'electron-builder.yml'), 'directories:\n  output: distWin\n');
    writeFileSync(join(platRoot, 'electron-builder-linux.yml'), 'directories:\n  output: distLinux\n');
    writeFileSync(join(platRoot, 'electron-builder-mac.yml'), 'directories:\n  output: distMac\n');
    const winDir = appOutDirFrom(platRoot);
    const linuxDir = appOutDirFrom(platRoot, { platform: 'linux' });
    const macArmDir = appOutDirFrom(platRoot, { platform: 'darwin', arch: 'arm64' });
    const macX64Dir = appOutDirFrom(platRoot, { platform: 'darwin', arch: 'x64' });
    failures.push(!caseLog(winDir.endsWith(join('distWin', 'win-unpacked')), 'Windows 口径：electron-builder.yml + win-unpacked', winDir));
    failures.push(
      !caseLog(
        linuxDir.endsWith(join('distLinux', 'linux-unpacked')),
        '★ Linux 口径：electron-builder-linux.yml + linux-unpacked（不得拿 Windows 面顶替）',
        linuxDir,
      ),
    );
    failures.push(
      !caseLog(
        macArmDir.endsWith(join('distMac', 'mac-arm64')) && macX64Dir.endsWith(join('distMac', 'mac')),
        '★ macOS 口径：electron-builder-mac.yml + mac-arm64 / mac（按 arch 分流）',
        `${macArmDir} | ${macX64Dir}`,
      ),
    );
    const winProbe = probeNestedFiles('win32');
    const linuxProbe = probeNestedFiles('linux');
    const macX64Probe = probeNestedFiles('darwin', 'x64');
    failures.push(
      !caseLog(
        linuxProbe.includes('resources/computer-sidecar/DesktopSidecar.py') &&
          linuxProbe.some((f) => f.includes('node-pty-linux-x64/pty.node')) &&
          !linuxProbe.some((f) => f.includes('win32-x64')),
        'Linux 探测面登记 Linux 侧车与原生依赖（不含 win32 专有项）',
        `${linuxProbe.length} 项`,
      ),
    );
    failures.push(
      !caseLog(
        macX64Probe.includes('CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js') &&
          macX64Probe.includes('CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/en.lproj') &&
          macX64Probe.some((f) => f.includes('node-pty-darwin-x64/pty.node')) &&
          macX64Probe.some((f) => f.includes('node-pty-darwin-x64/spawn-helper')),
        'macOS x64 探测面包含 framework .lproj 与 darwin-x64 原生依赖',
        `${macX64Probe.length} 项`,
      ),
    );
    failures.push(
      !caseLog(
        winProbe.includes('resources/computer-sidecar/DesktopSidecar.cs') && winProbe.some((f) => f.includes('win32-x64/conpty.node')),
        'Windows 探测面保持原样（回归锚点）',
        `${winProbe.length} 项`,
      ),
    );
    // 未知平台不得静默回落 Windows 表（与 packTargetFor 同口径 fail closed）：
    // 回落等于拿 Windows 探测面探未知平台产物，探测面全 miss 时闸口照样报通过。
    failures.push(
      !caseLog(
        throws(() => probeNestedFiles('plan9')) && throws(() => appOutDirFrom(platRoot, { platform: 'plan9' })),
        '★ 未知平台探测面 / appOutDir 必须抛错（不得静默回落 Windows 口径）',
      ),
    );
  } finally {
    rmSync(platRoot, { recursive: true, force: true });
  }

  // ⑦ Linux 占用判据：/proc 清单（注入）→ 目录内进程命中，且「已被 unlink 的幽灵实例」仍算占用
  const procReadlink = (p) => {
    if (p.includes('/4242/')) return '/repo/dist/linux-unpacked/cyberslots (deleted)';
    if (p.includes('/4243/')) return '/repo/node_modules/electron/dist/electron';
    throw new Error('ENOENT');
  };
  const got = collectProcProcesses({ readdir: () => ['1', '4242', '4243', 'self', 'uptime'], readlink: procReadlink });
  failures.push(
    !caseLog(
      got.processes.length === 2 && got.processes.find((p) => p.pid === 4242)?.path === '/repo/dist/linux-unpacked/cyberslots',
      '★ collectProcProcesses 剥掉内核的 " (deleted)" 后缀（幽灵实例必须仍算占用）',
      JSON.stringify(got.processes),
    ),
  );
  const linuxHit = decideOutputDirOccupancy({ outDir: '/repo/dist/linux-unpacked', processes: got.processes });
  failures.push(
    !caseLog(
      linuxHit.length === 1 && linuxHit[0].pid === 4242,
      'Linux 目录内进程命中、打包自身的 electron 不误伤',
      JSON.stringify(linuxHit.map((p) => p.pid)),
    ),
  );
  failures.push(
    !caseLog(
      evaluateOccupancy({ ...fake({}), outDir: '/repo/dist/linux-unpacked', occupants: linuxHit }).blocked,
      '★ Linux 口径占用 → 阻断（闸口在 Linux 上真的会红）',
    ),
  );

  // ⑧ 入口判定：symlink / junction 路径下必须仍认出「这是在直接执行我」。
  //    否则 `node <链接>/lock-guard.mjs --check` 会 exit 0 而一次探测都不做（静默空转）。
  //    只造文件系统链接、不起真实进程 —— realpath 语义与入口一致。
  const linkRoot = mkdtempSync(join(tmpBase, 'link-'));
  try {
    const linkPath = join(linkRoot, 'lock-guard-link.mjs');
    let linked = true;
    try {
      symlinkSync(fileURLToPath(import.meta.url), linkPath);
    } catch {
      linked = false;
    }
    if (!linked) {
      console.log('  ⏭  跳过 symlink 入口判定（当前账户无创建符号链接权限）');
    } else {
      // 真实启动形态：Node 按 realpath 载入模块（import.meta.url = 真实路径），
      // 而 argv[1] 是用户给的链接路径 —— 判定必须为 true。
      failures.push(
        !caseLog(
          isDirectExecution(import.meta.url, linkPath),
          '★ symlink 路径下的入口判定仍为「直接执行」（否则 --check 静默空转）',
        ),
      );
      failures.push(
        !caseLog(
          !isDirectExecution(import.meta.url, join(ROOT, 'scripts', 'dev.mjs')),
          '其它脚本不得被误判为直接执行（入口判定不得放宽成永远 true）',
        ),
      );
    }
  } finally {
    rmSync(linkRoot, { recursive: true, force: true });
  }

  rmSync(tmpBase, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });

  if (failures.some(Boolean)) {
    console.error(`\n[lock-guard] selftest 失败 ${failures.filter(Boolean).length} 项`);
    process.exitCode = 1;
    return;
  }
  console.log('\n[lock-guard] selftest 全部通过');
}

/* ------------------------------------------------------------------ CLI */

// 入口判定走 module-main（两侧 realpath 比较）：symlink / junction 启动时 argv[1] 是链接
// 路径而 import.meta.url 是真实路径，字符串相等会让 `--check` **静默空转**（exit 0 但一次
// 占用探测都没做）—— 那正是本闸口最不能出现的失败形态。
if (isDirectExecution(import.meta.url, process.argv[1])) {
  if (process.argv.includes('--selftest')) {
    runSelftest();
  } else if (process.argv.includes('--check')) {
    try {
      const cliArgs = process.argv.slice(2);
      const target = resolvePackTarget(cliArgs);
      for (const arch of resolveEffectiveArchs(target, cliArgs)) {
        assertOutputDirFree(ROOT, { platform: target.platform, configFile: target.configFile, arch });
      }
      console.log('[lock-guard] 通过');
    } catch (err) {
      console.error(`\n[lock-guard] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  } else {
    console.log('用法：node scripts/lock-guard.mjs --check [--linux] | --selftest');
  }
}
