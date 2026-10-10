#!/usr/bin/env node
/**
 * lock-guard — 打包前置「输出目录被占用」判据（pack:dir / dist / dist:installer / dist:portable 共用）。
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
 * 用法：
 *   node scripts/lock-guard.mjs --check       # 检查真实仓库的 <output>/win-unpacked
 *   node scripts/lock-guard.mjs --selftest    # 反例自检（改坏判据必须红）
 *   import { assertOutputDirFree } from './lock-guard.mjs'
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOCK_PROBE_SUFFIX = '.cs-lockprobe';

/**
 * rename 探测的**嵌套**代表文件（顶层文件由 probeTargets 动态枚举，不需要登记）。
 * 取「emptyDir 会删、且最可能被占用」的每一类各一个代表：asar 实体、asarUnpack 的原生
 * 依赖（主进程急切 import）、locales、extraResources（中继 / 侧车）。
 */
export const PROBE_NESTED_FILES = [
  'resources/app.asar',
  'resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
  'resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-win32-x64/conpty.node',
  'locales/en-US.pak',
  'resources/relay-server/relay.js',
  'resources/computer-sidecar/DesktopSidecar.cs',
];

/** 路径比较口径：统一分隔符、去尾斜杠、小写（Windows 路径大小写不敏感）。 */
export function normalizePath(p) {
  return String(p ?? '')
    .replace(/\\/gu, '/')
    .replace(/\/+$/u, '')
    .toLowerCase();
}

/**
 * electron-builder.yml 顶层 `directories.output`（缺失/读不到回落 `dist`）。
 * 只认这两行、不引 yaml 依赖：输出目录是「闸口探测面」与「builder 实际落盘面」的单一真源，
 * 写死在闸口里会在配置改动后静默探测错目录（假绿）。
 */
export function outputDirFromConfig(root, readFile = readFileSync) {
  const fallback = 'dist';
  let yml;
  try {
    yml = readFile(join(root, 'electron-builder.yml'), 'utf8');
  } catch {
    return fallback;
  }
  const block = /^directories:[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))*)/mu.exec(yml);
  const hit = block ? /^[ \t]+output:[ \t]*["']?([^"'\s#]+)/mu.exec(block[1]) : null;
  return hit ? hit[1] : fallback;
}

/** 打包解包目录 = `<output>/win-unpacked`（electron-builder 的 appOutDir）。 */
export function appOutDirFrom(root, readFile = readFileSync) {
  return resolve(root, outputDirFromConfig(root, readFile), 'win-unpacked');
}

/** 纯决策：哪些进程正从 outDir 里运行（前缀匹配，且不吃同前缀的兄弟目录）。 */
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

  // 非 Windows 兜底：pack:dir 的目标产物是 Windows 应用，这里只做 best-effort（按 argv[0] 判）。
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
  note.push('非 Windows 平台按 argv[0] 判定（best-effort），仅作补充信号');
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

/** 探测面：顶层全部文件（动态枚举，覆盖 exe/dll/pak/data-path.json）+ 嵌套代表文件。 */
export function probeTargets(outDir) {
  let names = [];
  try {
    names = readdirSync(outDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
  } catch {
    /* 目录不可读：交给调用方按「不存在」处理 */
  }
  return [...healProbeResidue(outDir, names), ...PROBE_NESTED_FILES];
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

/** 汇总一次完整探测（不抛错；判定交给 evaluateOccupancy / assertOutputDirFree）。 */
export function inspectOutputDirOccupancy(root, { collect = collectProcesses } = {}) {
  const outDir = appOutDirFrom(root);
  if (!existsSync(outDir)) {
    return { outDir, exists: false, occupants: [], locked: [], probed: 0, missing: 0, scan: { count: 0, error: null, note: [] } };
  }
  const scan = collect();
  const occupants = decideOutputDirOccupancy({ outDir, processes: scan.processes });
  // 主判据已经证实被占用时**不再做改名探测**：阻断理由已充分，没必要；更重要的是别在应用
  // 正在运行时去动它的文件 —— 探针会瞬时改名 `icudtl.dat` 这类「可改名」文件，恰逢新进程
  // 启动就可能读不到（窗口极小，但这是可以零成本避开的）。
  const probe = occupants.length > 0 ? { locked: [], probed: 0, missing: 0 } : probeRenameLocks(outDir);
  return {
    outDir,
    exists: true,
    occupants,
    locked: probe.locked,
    probed: probe.probed,
    missing: probe.missing,
    scan: { count: scan.processes.length, error: scan.error ?? null, note: scan.note ?? [] },
  };
}

/** 判定：是否阻断。扫描不可用只在 Windows 上阻断（本仓产物是 Windows 应用，删除口径才是风险面）。 */
export function evaluateOccupancy(report, { blockOnScanError = process.platform === 'win32' } = {}) {
  const reasons = [];
  if (report.scan.error && blockOnScanError) reasons.push(`占用扫描不可用：${report.scan.error}`);
  if (report.occupants.length > 0) reasons.push(`${report.occupants.length} 个进程正从目标目录运行`);
  if (report.locked.length > 0) reasons.push(`${report.locked.length} 个文件被占用（改名失败）`);
  return { blocked: reasons.length > 0, reasons };
}

/** 阻断正文：点名占用者与被锁文件 + 可执行的两条出路。 */
export function formatOccupancyMessage(report, verdict) {
  const lines = [
    '目标目录被占用，已中止打包（避免 emptyDir 把产物掏空后 EBUSY 半途而废）：',
    `  目标目录：${report.outDir}`,
    `  判定依据：${verdict.reasons.join('；')}`,
  ];
  if (report.scan.error) lines.push(`  扫描故障：${report.scan.error}`);
  for (const p of report.occupants.slice(0, 12)) lines.push(`  · 进程 ${p.pid} ${p.name} → ${p.path}`);
  if (report.occupants.length > 12) lines.push(`  · …另有 ${report.occupants.length - 12} 个同类进程`);
  for (const l of report.locked) lines.push(`  · 文件被占用：${l.file}（${l.code}）`);
  lines.push(
    '  多半是本程序正从该目录运行（含它拉起的引擎/中继/MCP 子进程）。请先完全退出本程序再重跑；',
    '  或改用独立输出目录：node node_modules/electron-builder/cli.js --config.directories.output=dist44 --win --dir',
    '  确认风险自担时可显式跳过本闸口：node scripts/dist.mjs --dir --skip-lock-gate',
  );
  return lines.join('\n');
}

/**
 * 前置闸口入口：占用即抛错（调用方在破坏性步骤之前调用）。
 * 返回探测报告，供调用方打印覆盖面（契约 205 ③）。
 */
export function assertOutputDirFree(root, { collect, blockOnScanError, log = console.log } = {}) {
  const report = inspectOutputDirOccupancy(root, { collect });
  if (!report.exists) {
    log(`[lock-guard] 目标目录不存在（${report.outDir}），跳过占用探测`);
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

  // ② 输出目录解析：配置优先、注释不干扰、缺失回落
  const root = mkdtempSync(join(tmpBase, 'cfg-'));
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

  rmSync(tmpBase, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });

  if (failures.some(Boolean)) {
    console.error(`\n[lock-guard] selftest 失败 ${failures.filter(Boolean).length} 项`);
    process.exitCode = 1;
    return;
  }
  console.log('\n[lock-guard] selftest 全部通过');
}

/* ------------------------------------------------------------------ CLI */

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (process.argv.includes('--selftest')) {
    runSelftest();
  } else if (process.argv.includes('--check')) {
    try {
      assertOutputDirFree(ROOT);
      console.log('[lock-guard] 通过');
    } catch (err) {
      console.error(`\n[lock-guard] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  } else {
    console.log('用法：node scripts/lock-guard.mjs --check | --selftest');
  }
}
