#!/usr/bin/env node
/**
 * probe-perf-main.mjs —— 主进程性能三合一探针（只读，不改任何文件）。
 *
 * 背景：2026-09-29「多跑几个任务 CPU 就满」排查。当时实测主进程在**完全空闲**
 * （零 RPC、零引擎事件）下仍稳定烧 136–145% CPU（8 逻辑核），写盘 171 ops/s、
 * 51.5 MB/s，9 个活跃会话各自每秒把整份消息快照重写 3.35–4.3 次。根因是
 * `messageStore.snapshot()` 的 epoch 守卫使 `journalOps/journalBytes` 永不归零，
 * 阈值判据永久超限 → 每个引擎事件都排一次全量 `JSON.stringify` + 原子写。
 *
 * 本探针固化三条口径（与当时人工测量同口径，便于改前/改后对照）：
 *   ① 分组 CPU：main / renderer / gpu / sidecar / 引擎进程 各自的瞬时 CPU%
 *   ② messages/ 写入：次数、字节、MB/s（用 mtime 差分，不依赖任何应用内埋点）
 *   ③ 单会话快照重写率：每个被改写会话的次/秒（识别「每事件一次全量快照」）
 *
 * 用法：
 *   node scripts/probe-perf-main.mjs            # 默认 15s 采样窗
 *   node scripts/probe-perf-main.mjs --seconds 30
 *
 * 判据（改后应达到）：
 *   - 空闲（无在飞回合）主进程 CPU < 15%（改前 136–145%）
 *   - messages/ 写入 < 5 MB/s（改前流式期 51.5、空闲期 2）
 *   - 单会话快照重写 ≤ 0.5 次/s（改前 3.35–4.3）
 *
 * ⚠ 测量口径（2026-09-29 踩过的坑，务必先读）：
 *   - **以 OS 计数器为唯一权威口径**：`WriteOperationCount`/`WriteTransferCount` 不受
 *     采样频率与文件系统时间戳语义限制。实测主进程流式期 160–171 写 ops/s、58–60 MB/s。
 *   - **mtime 差分探针会严重低估（实测差 30 倍）**：Windows 上对已存在文件的**覆盖写
 *     不一定刷新 `LastWriteTime`**，且同一文件在一个采样窗内最多只能被记 1 次。
 *     实测同一窗口：OS 口径 58.64 MB/s vs mtime 探针 1.93 MB/s。
 *     故 ③/④ 段只能用来**识别「>1 次/s 重写」这一形态指纹**，绝不可用来定量。
 *   - 文件扫描若限深不足会漏掉 Chromium 缓存（`Cache/Cache_Data/` 深度 3+）。
 *
 * 注意：必须用 `Get-CimInstance Win32_Process` 取 CommandLine 才能区分
 * main / renderer / gpu / sidecar —— 只按进程名会把 MCP sidecar 误算进
 * 「其他 electron」，从而高估渲染侧、低估 sidecar（当时就踩过这个坑）。
 * 另一个坑：非 Electron 进程不得归入 main（否则整机 257 个进程会污染主进程 CPU，
 * 曾把主进程夸大成 277%）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SECONDS = (() => {
  const i = process.argv.indexOf('--seconds');
  const n = i >= 0 ? Number(process.argv[i + 1]) : 15;
  return Number.isFinite(n) && n > 0 ? n : 15;
})();

const USER_DATA = process.env.CYBER_SLOTS_USER_DATA
  || join(process.env.APPDATA || '', 'CyberSlots');
const MESSAGES_DIR = join(USER_DATA, 'messages');

/** 跑一段 PowerShell 并返回 stdout 文本（UTF-8）。 */
function ps(script) {
  return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * 取进程快照：pid → { name, ppid, cmd, cpuSeconds, rssMB, wOps, wBytes }。
 * cpuSeconds = (KernelModeTime + UserModeTime) / 1e7，是**累计**值，差分后才是瞬时占用。
 * wOps/wBytes = 累计写操作数/写字节数 —— **权威写口径**（mtime 探针有采样上限）。
 */
function snapshotProcesses() {
  const raw = ps(`
$ErrorActionPreference='SilentlyContinue'
Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    Pid = $_.ProcessId
    Ppid = $_.ParentProcessId
    Name = $_.Name
    Cmd = [string]$_.CommandLine
    Cpu = ($_.KernelModeTime + $_.UserModeTime) / 1e7
    Rss = $_.WorkingSetSize
    WOps = $_.WriteOperationCount
    WBytes = $_.WriteTransferCount
    ROps = $_.ReadOperationCount
  }
} | ConvertTo-Json -Compress -Depth 3
`);
  const parsed = JSON.parse(raw || '[]');
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const map = new Map();
  for (const r of rows) {
    if (r == null || r.Pid == null) continue;
    map.set(String(r.Pid), {
      pid: Number(r.Pid),
      name: String(r.Name || ''),
      cmd: String(r.Cmd || ''),
      cpu: Number(r.Cpu) || 0,
      rssMB: (Number(r.Rss) || 0) / 1048576,
      wOps: Number(r.WOps) || 0,
      wBytes: Number(r.WBytes) || 0,
      rOps: Number(r.ROps) || 0,
    });
  }
  return map;
}

/**
 * 按角色分类。**只有 Electron 系进程参与角色归类**——非 Electron 进程一律 'other'。
 * 曾经的 bug：把「无 --type= 的进程」都当 main，于是整机 257 个进程（chrome/pwsh/
 * explorer…）全被算进主进程，CPU 被夸大成 277%。分类必须先从进程名收口。
 * **打包版进程名是 `CyberSlots.exe`（不是 electron.exe）**——只认 electron.exe 会
 * 把整个打包实例漏掉、误报 PASS（2026-09-29 实测踩过）。故按**可执行文件路径**
 * 判定（dev 是 node_modules/electron/dist/electron.exe，打包版是 CyberSlots.exe）。
 * sidecar 必须先于 renderer 判定，否则会被算进「其他 electron」。
 */
function roleOf(p) {
  const cmd = p.cmd;
  const exe = cmd.split(/["\s]/).filter(Boolean)[0] || '';
  const isElectronFamily = /electron\.exe$/i.test(exe) || /CyberSlots\.exe$/i.test(exe);
  if (!isElectronFamily) return 'other';
  if (/mcp[\\/]server\.mjs/i.test(cmd)) return 'sidecar';
  if (/relay-server/i.test(cmd)) return 'relay-server';
  const m = cmd.match(/--type=(\w+)/);
  if (m) return m[1];
  return 'main';
}

/** 引擎进程：引擎 CLI 本体，且命令行指向本仓库。排除 vitest/tinypool（那是测试跑批，非引擎）。 */
const ENGINE_NAMES = new Set(['claude.exe', 'codex.exe', 'bun.exe', 'node.exe']);
function isEngine(p) {
  if (!ENGINE_NAMES.has(p.name.toLowerCase())) return false;
  if (!/cyberslots/i.test(p.cmd)) return false;
  if (/tinypool|vitest|electron-vite|esbuild/i.test(p.cmd)) return false;
  return true;
}

/** 文件 mtime 快照（只扫一层，messages/ 与 changes/ 都是平铺）。 */
function snapshotFiles(dir) {
  const map = new Map();
  if (!existsSync(dir)) return map;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile()) continue;
    const f = join(dir, e.name);
    try {
      const s = statSync(f);
      map.set(f, { mtimeMs: s.mtimeMs, size: s.size });
    } catch { /* 并发删除：忽略 */ }
  }
  return map;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!existsSync(MESSAGES_DIR)) {
    console.error(`未找到消息目录：${MESSAGES_DIR}\n可用 CYBER_SLOTS_USER_DATA 指定 userData 根。`);
    process.exit(1);
  }

  console.log(`采样窗口 ${SECONDS}s    userData=${USER_DATA}`);
  const procA = snapshotProcesses();
  const fileA = snapshotFiles(MESSAGES_DIR);
  const t0 = Date.now();

  await sleep(SECONDS * 1000);

  const procB = snapshotProcesses();
  const fileB = snapshotFiles(MESSAGES_DIR);
  const dt = (Date.now() - t0) / 1000;

  // ---- ① 分组 CPU ----
  const groups = new Map();
  let mainPid = '';
  for (const [pid, b] of procB) {
    const a = procA.get(pid);
    if (!a) continue; // 采样窗内新起的进程不参与差分（会高估）
    const delta = b.cpu - a.cpu;
    if (delta < 0) continue; // PID 复用
    const role = isEngine(b) ? 'engine' : roleOf(b);
    if (role === 'other') continue; // 非本应用进程不进表（否则整机进程会污染 main）
    const g = groups.get(role) || { procs: 0, pct: 0, rssMB: 0 };
    g.procs++;
    g.pct += (delta / dt) * 100;
    g.rssMB += b.rssMB;
    groups.set(role, g);
    if (role === 'main') mainPid = pid;
  }

  console.log('\n=== ① 分组 CPU（占 8 逻辑核的百分比）===');
  const ordered = [...groups.entries()].sort((x, y) => y[1].pct - x[1].pct);
  for (const [role, g] of ordered) {
    console.log(
      `  ${role.padEnd(14)} ${g.pct.toFixed(1).padStart(7)}%   ${String(g.procs).padStart(3)} 进程   ${g.rssMB.toFixed(0).padStart(6)} MB`,
    );
  }
  const appPct = [...groups.entries()]
    .filter(([r]) => r !== 'engine')
    .reduce((s, [, g]) => s + g.pct, 0);
  const engPct = groups.get('engine')?.pct ?? 0;
  console.log(`  ${'—'.repeat(14)}`);
  console.log(`  应用自身(Electron) ${appPct.toFixed(1)}%  +  引擎进程 ${engPct.toFixed(1)}%  =  ${(appPct + engPct).toFixed(1)}%`);

  // ---- ② OS 写口径（权威）----
  const m0 = procA.get(mainPid), m1 = procB.get(mainPid);
  if (m0 && m1) {
    const dwOps = m1.wOps - m0.wOps;
    const dwBytes = m1.wBytes - m0.wBytes;
    const drOps = m1.rOps - m0.rOps;
    console.log('\n=== ② 主进程 OS 写/读口径（权威，不受采样上限影响）===');
    console.log(`  写 ops ${(dwOps / dt).toFixed(0)}/s   写 ${(dwBytes / 1048576 / dt).toFixed(2)} MB/s`);
    console.log(`  读 ops ${(drOps / dt).toFixed(0)}/s`);
  }

  // ---- ③ messages/ 写入（mtime 差分，仅作指纹）----
  let writes = 0;
  let bytes = 0;
  const perFile = new Map();
  for (const [f, b] of fileB) {
    const a = fileA.get(f);
    if (a && a.mtimeMs === b.mtimeMs) continue;
    writes++;
    bytes += b.size;
    const n = (perFile.get(f) || 0) + 1;
    perFile.set(f, n);
  }
  console.log('\n=== ③ messages/ 写入（mtime 差分；次数是**下限**，受采样上限约束）===');
  console.log(`  改写文件数 ${writes}   写入总量 ${(bytes / 1048576).toFixed(2)} MB   吞吐 ${(bytes / 1048576 / dt).toFixed(2)} MB/s`);

  // ---- ④ 单会话快照重写率 ----
  const snapOnly = [...perFile.entries()]
    .filter(([f]) => f.endsWith('.json') && !f.endsWith('.undo-bak.json'))
    .sort((x, y) => y[1] - x[1]);
  if (snapOnly.length) {
    console.log('\n=== ④ 单会话快照重写率（>1 次/s 即「每事件一次全量快照」的指纹）===');
    for (const [f, n] of snapOnly.slice(0, 12)) {
      const name = f.split(/[\\/]/).pop();
      const size = fileB.get(f)?.size ?? 0;
      console.log(`  ${(n / dt).toFixed(2).padStart(5)} 次/s   ${(size / 1048576).toFixed(2).padStart(6)} MB   ${name}`);
    }
  } else {
    console.log('\n=== ④ 单会话快照重写率 ===\n  窗口内无快照重写（空闲/无在飞回合）');
  }

  // ---- 判定 ----
  const main = groups.get('main');
  const mainPct = main?.pct ?? 0;
  const maxRate = snapOnly.length ? snapOnly[0][1] / dt : 0;
  const mainW = m0 && m1 ? (m1.wBytes - m0.wBytes) / 1048576 / dt : 0;
  console.log('\n=== 判据 ===');
  const verdict = (ok, label, now, want) =>
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}：${now}（目标 ${want}）`);
  verdict(mainPct < 15, '主进程 CPU', `${mainPct.toFixed(1)}%`, '<15%');
  verdict(mainW < 5, '主进程写吞吐（OS 口径）', `${mainW.toFixed(2)} MB/s`, '<5 MB/s');
  verdict(maxRate <= 0.5, '最高单会话快照重写率', `${maxRate.toFixed(2)} 次/s`, '≤0.5 次/s（下限口径）');
  if (mainPid) console.log(`\n  主进程 PID=${mainPid}（可在任务管理器按此定位）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
