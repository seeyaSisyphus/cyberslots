#!/usr/bin/env node
/**
 * CyberSlots 硬件性能诊断扫描器（skill: perf-diagnostics）
 *
 * 只读融合三端 JSONL 与诊断报告，输出六板块性能证据：
 *   1. 整机高负载与进程归属（system.device / system.diag / diag-*.json）
 *   2. 主进程 Event Loop、V8、应用进程画像与渲染崩溃
 *   3. 慢 IPC/RPC、快照、冷加载、算价及复发签名
 *   4. 桌面与手机卡顿、重水合和常驻抖动
 *   5. ±2 分钟事故时间线与证据等级
 *   6. 数据窗口、坏行与盲区自陈
 *
 * `--live` 复用主进程同源逻辑，Windows 走 Win32_Process、macOS 走 ps、
 * Linux 走原生 /proc。只读业务目录；临时 esbuild bundle 写在 os.tmpdir 并自清。
 *
 * 已知盲区（汇报时如实告知）：
 *   · 主进程日志仅保留 14 天（logger.sweepOldShards 自动清理，可在存储设置改）
 *   · 诊断报告有节流与单飞；外部 live 不猜 Electron 内部角色
 *   · **不采集命令行**（引擎 CLI 的 argv 可能带 API Key/Token），故看不到启动参数，
 *     只能靠进程树与名字归因
 *
 * 用法：
 *   node scan.mjs [--dir <数据目录>] [--days N] [--all] [--json] [--samples N] [--live] [--selftest]
 */

import { readdirSync, readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename, isAbsolute, dirname } from 'node:path';
import { homedir, tmpdir, cpus, totalmem, userInfo } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..'); // .agents/skills/perf-diagnostics → 仓库根

const DEVICE_SCOPE = 'system.device';
const DIAG_SCOPE = 'system.diag';
const SAMPLE_WINDOW_MS = 1200;
const PROC_SNAPSHOT_PS =
  'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ' +
  'WorkingSetSize, KernelModeTime, UserModeTime | ConvertTo-Json -Depth 2 -Compress';

// ------------------------------------------------------------ 参数

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const explicitDir = argValue('--dir');
const all = args.includes('--all');
const days = all ? Infinity : Math.max(1, Number(argValue('--days') ?? 14));
const asJson = args.includes('--json');
const live = args.includes('--live');
const selftest = args.includes('--selftest');
const maxSamples = Math.max(1, Number(argValue('--samples') ?? 3));
const stream = argValue('--stream');
const since = argValue('--since');
const sessionId = argValue('--session');
const appOnly = args.includes('--app-only');
const topN = Math.max(1, Math.min(100, Number(argValue('--top') ?? 10)));
if (stream && !['main', 'renderer', 'mobile'].includes(stream)) fail('--stream 仅支持 main|renderer|mobile');

function fail(msg) {
  process.stderr.write('[scan] ' + msg + '\n');
  process.exit(1);
}

// ------------------------------------------------------------ 数据目录探测

const SLOT_HOME_RE = /^(.*?[\\/]+CyberSlots)(?:[\\/]+[^\\/]+[\\/]+accounts[\\/]+slot-[^\\/]+)(?:[\\/]|$)/;

/** 读数据目录指针文件（JSON，形如 {"dataDir": "D:/…"}，BOM 容忍）。 */
function readPointer(file) {
  try {
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const p = typeof parsed?.dataDir === 'string' ? parsed.dataDir.trim() : '';
    return p && isAbsolute(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

function safeHomedir() {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function safeRealHomedir() {
  try {
    return userInfo().homedir || '';
  } catch {
    return '';
  }
}

function platformUserDataDir(platform, targetHome, env) {
  if (platform === 'linux') {
    const cfg = env?.XDG_CONFIG_HOME || (targetHome ? join(targetHome, '.config') : '');
    return cfg ? join(cfg, 'CyberSlots') : undefined;
  }
  if (platform === 'darwin') {
    return targetHome ? join(targetHome, 'Library', 'Application Support', 'CyberSlots') : undefined;
  }
  const appData = env?.APPDATA || (targetHome ? join(targetHome, 'AppData', 'Roaming') : '');
  return appData ? join(appData, 'CyberSlots') : undefined;
}

/** 按优先级生成候选数据目录（可注入参数供 --selftest 隔离环境）。 */
function buildDataDirCandidates(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? (opts.env ? ((platform === 'win32' ? (env.USERPROFILE || env.HOME) : env.HOME) || '') : safeHomedir());
  const realHome = opts.realHome !== undefined ? opts.realHome : safeRealHomedir();
  const cwd = opts.cwd ?? process.cwd();

  const candidates = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    candidates.push(dir);
  };
  const addWithPointer = (baseDir) => {
    if (!baseDir) return;
    add(readPointer(join(baseDir, 'data-path.json')));
    add(baseDir);
  };

  // a) 槽位隔离环境（slot-N）祖先提取：优先取宿主 CyberSlots 根及迁移指针
  for (const raw of [env.XDG_CONFIG_HOME, env.APPDATA, env.HOME, home]) {
    if (typeof raw !== 'string' || !raw) continue;
    const m = SLOT_HOME_RE.exec(raw);
    if (m) addWithPointer(m[1]);
  }

  // b) 当前环境对应平台 userData（打包版切换数据目录后的兜底指针优先）
  addWithPointer(platformUserDataDir(platform, home, env));

  // c) OS passwd 真实 home（应对非槽位方式改写 HOME/XDG_CONFIG_HOME/APPDATA）
  if (typeof realHome === 'string' && realHome && realHome !== home) {
    addWithPointer(platformUserDataDir(platform, realHome, undefined));
  }

  // d) 仓库 dev 兜底（.data-path.json 在 repo 根）
  if (cwd) {
    add(readPointer(join(cwd, '.data-path.json')));
    add(cwd);
  }

  return candidates;
}

/** 解析数据目录（不是 logs 目录 —— 诊断报告也挂在它下面）。 */
function resolveDataDir(explicitDirArg = explicitDir, opts = {}) {
  if (explicitDirArg) {
    if (!existsSync(explicitDirArg)) fail('--dir 目录不存在: ' + explicitDirArg);
    return basename(explicitDirArg).toLowerCase() === 'logs' ? dirname(explicitDirArg) : explicitDirArg;
  }
  const candidates = buildDataDirCandidates(opts);
  for (const c of candidates) {
    if (existsSync(join(c, 'logs'))) return c;
  }
  fail('未找到 CyberSlots 数据目录（已探测 ' + (candidates[0] ?? '未知路径') + ' 等），请用 --dir <数据目录> 显式指定');
}

/** 本地时区日期串（YYYY-MM-DD），offsetDays 为相对今天的偏移。 */
function localDateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 收集窗口内的 main-YYYY-MM-DD.jsonl（文件名日期字符串比较，无时区偏差）。
 *  目录读不到时返回 `null`（调用方决定是报错还是降级）—— **不得在此 exit**：
 *  `analyze` 也被自检与非致命路径调用，中途退进程会把「目录不存在」变成无法处理的硬崩。 */
function collectLogFiles(logsDir, windowDays) {
  const cutoff = localDateStr(-windowDays);
  const out = [];
  let entries;
  try {
    entries = readdirSync(logsDir);
  } catch {
    return null;
  }
  for (const name of entries) {
    const m = /^main-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m) continue;
    if (windowDays !== Infinity && m[1] < cutoff) continue;
    out.push({ name, path: join(logsDir, name), date: m[1] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 从报告文件名解析时刻：`diag-YYYY-MM-DDTHH-MM-SS-mmmZ.json`。
 *  注意毫秒分隔符也被换成了 `-`，还原时必须用 `.`（`10:57:27:389` 不是合法 ISO，
 *  `Date.parse` 会给出 NaN —— 实测真机上首跑即崩在 `toISOString()`）。 */
function parseReportStamp(name) {
  const m = /^diag-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/.exec(name);
  if (!m) return NaN;
  return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
}

/** 收集诊断报告（JSON 明细；同名的 .txt 一并记下，供人读时直达）。 */
function collectReports(diagDir, windowDays) {
  if (!existsSync(diagDir)) return [];
  const cutoff = Date.now() - windowDays * 86400000;
  const out = [];
  for (const name of readdirSync(diagDir)) {
    if (!name.startsWith('diag-') || !name.endsWith('.json')) continue;
    const at = parseReportStamp(name);
    // 名字解析不出来也**照收**（宁可报告里时间显示为未知，也不要静默漏掉一份现场）——
    // 窗口过滤仅在时刻可解析时生效。
    if (Number.isFinite(at) && windowDays !== Infinity && at < cutoff) continue;
    out.push({ name, path: join(diagDir, name), txt: join(diagDir, name.replace(/\.json$/, '.txt')), at });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function collectPerfLogFiles(logsDir, windowDays, streamName) {
  const cutoff = localDateStr(-windowDays);
  const out = [];
  let entries;
  try {
    entries = readdirSync(logsDir);
  } catch {
    return null;
  }
  for (const name of entries) {
    const match = new RegExp(`^${streamName}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`).exec(name);
    if (!match) continue;
    if (windowDays !== Infinity && match[1] < cutoff) continue;
    out.push({ name, path: join(logsDir, name), date: match[1], stream: streamName });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function parseSinceMs(value) {
  if (!value) return null;
  const match = /^(\d+(?:\.\d+)?)([smhd])$/u.exec(value.trim());
  if (!match) fail('--since 仅支持如 30m / 2h / 24h / 7d');
  const scale = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  return Number(match[1]) * scale;
}

async function readFullStackEntries(dataDir, options, mod) {
  const streams = options.stream ? [options.stream] : ['main', 'renderer', 'mobile'];
  const entries = [];
  const coverage = [];
  const sinceMs = parseSinceMs(options.since);
  const sinceAt = sinceMs === null ? null : Date.now() - sinceMs;
  for (const streamName of streams) {
    const files = collectPerfLogFiles(join(dataDir, 'logs'), options.days, streamName) ?? [];
    const streamCoverage = { stream: streamName, files: files.map((file) => file.name), firstAt: null, lastAt: null, eventCount: 0, badLines: 0 };
    for (const file of files) {
      let text;
      try {
        text = readFileSync(file.path, 'utf8');
      } catch {
        streamCoverage.badLines += 1;
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const entry = mod.parsePerfLogLine(line);
        if (!entry) {
          streamCoverage.badLines += 1;
          continue;
        }
        if (sinceAt !== null && Date.parse(entry.ts) < sinceAt) continue;
        streamCoverage.firstAt ??= entry.ts;
        streamCoverage.lastAt = entry.ts;
        streamCoverage.eventCount += 1;
        entries.push(entry);
      }
    }
    coverage.push(streamCoverage);
  }
  const analysis = mod.analyzePerfEvents(entries, { sessionId: options.sessionId, appOnly: options.appOnly, top: options.top });
  return {
    ...analysis,
    dataCoverage: {
      streams: coverage,
      badLines: coverage.reduce((sum, item) => sum + item.badLines, 0),
      filters: { stream: options.stream ?? 'all', since: options.since ?? null, session: options.sessionId ?? null, appOnly: options.appOnly },
      blindSpots: coverage.filter((item) => item.files.length === 0 || item.eventCount === 0).map((item) => `${item.stream}: no matching log events`),
    },
  };
}

// ------------------------------------------------------------ 小工具

function fmtTs(ts) {
  const s = String(ts ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(s);
  return m ? m[1] + ' ' + m[2] : s.slice(0, 19);
}
function shorten(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}
function fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + (s % 60) + 's';
}
function gb(bytes) {
  return (Number(bytes ?? 0) / 1024 ** 3).toFixed(1) + 'G';
}

// ------------------------------------------------------------ 分析（纯函数，可被自检直接调用）

/**
 * 扫窗口内的日志与报告，产出结构化结果。**不打印、不退出** —— 输出层与自检共用。
 *
 * 为什么把分析抽成函数：`--selftest` 必须能在**合成数据**上跑同一条代码路径，
 * 否则自检只是把输出格式又抄了一遍，改坏真逻辑照样全绿（契约 203）。
 */
function analyze(dataDir, windowDays) {
  const logsDir = join(dataDir, 'logs');
  const diagDir = join(logsDir, 'diagnostics');

  const logFiles = collectLogFiles(logsDir, windowDays) ?? [];
  const reports = collectReports(diagDir, windowDays);

  /** 配对中的告警（未配对的留在 openAlert，收尾时标 unfinished）。 */
  const alerts = [];
  let openAlert = null;
  const diagEvents = [];
  const sampleFailures = [];
  let badLines = 0;
  let deviceEvents = 0;

  for (const f of logFiles) {
    let text;
    try {
      text = readFileSync(f.path, 'utf8');
    } catch (err) {
      badLines++;
      process.stderr.write('[scan] 读取失败 ' + f.name + ': ' + (err?.message ?? err) + '\n');
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        badLines++;
        continue;
      }
      const scope = j.scope;
      if (scope !== DEVICE_SCOPE && scope !== DIAG_SCOPE) continue;
      const msg = String(j.msg ?? '');
      const d = j.data ?? {};

      if (scope === DEVICE_SCOPE && msg === 'Device overload detected') {
        deviceEvents++;
        openAlert = {
          at: j.ts,
          thresholdPercent: d.thresholdPercent ?? null,
          minDurationSec: d.minDurationSec ?? null,
          peakCpu: Number(d.cpu ?? 0),
          peakMem: Number(d.mem ?? 0),
          samples: 1,
        };
        continue;
      }
      if (scope === DEVICE_SCOPE && msg === 'Device overload recovered') {
        deviceEvents++;
        if (openAlert) {
          openAlert.recoveredAt = j.ts;
          openAlert.endCpu = Number(d.cpu ?? 0);
          openAlert.endMem = Number(d.mem ?? 0);
          alerts.push(openAlert);
          openAlert = null;
        }
        continue;
      }
      if (scope === DEVICE_SCOPE && /sample failed/.test(msg)) {
        sampleFailures.push({ ts: j.ts, msg: shorten(msg, 80) });
        continue;
      }
      if (scope === DIAG_SCOPE && msg === 'high load diagnosis captured') {
        diagEvents.push({
          at: j.ts,
          verdict: d.verdict ?? 'unknown',
          appCpu: Number(d.appCpu ?? 0),
          appMemBytes: Number(d.appMemBytes ?? 0),
          appCount: Number(d.appCount ?? 0),
          externalCount: Number(d.externalCount ?? 0),
          cpuPercent: Number(d.cpuPercent ?? 0),
          memoryPercent: Number(d.memoryPercent ?? 0),
          thresholdPercent: d.thresholdPercent ?? null,
          reason: String(d.reason ?? ''),
          file: String(d.file ?? ''),
        });
        continue;
      }
      if (scope === DIAG_SCOPE && /failed/.test(msg)) {
        sampleFailures.push({ ts: j.ts, msg: shorten(msg, 80) });
      }
    }
  }

  // 阈值变更历史：detected 事件自带当时的 thresholdPercent，去重后按时间给变更点。
  const thresholdHistory = [];
  for (const a of alerts) {
    if (a.thresholdPercent == null) continue;
    const prev = thresholdHistory[thresholdHistory.length - 1];
    if (!prev || prev.thresholdPercent !== a.thresholdPercent) {
      thresholdHistory.push({ at: a.at, thresholdPercent: a.thresholdPercent, minDurationSec: a.minDurationSec });
    }
  }

  // 报告解析：归因分布 + Top 外部占用者聚合（跨报告按名字归并）。
  const verdictTally = { 'app-dominated': 0, 'external-dominated': 0, inconclusive: 0 };
  const externalByName = new Map();
  const parsedReports = [];
  let unreadableReports = 0;
  for (const r of reports) {
    let j;
    try {
      j = JSON.parse(readFileSync(r.path, 'utf8'));
    } catch {
      unreadableReports++;
      continue;
    }
    if (j && typeof j.verdict === 'string' && verdictTally[j.verdict] !== undefined) verdictTally[j.verdict]++;
    const ext = Array.isArray(j?.external?.processes) ? j.external.processes : [];
    for (const p of ext) {
      const key = String(p?.name ?? '').toLowerCase();
      if (!key) continue;
      const rec = externalByName.get(key) ?? { name: String(p.name), cpu: 0, mem: 0, hits: 0 };
      rec.cpu += Number(p.cpuPercent ?? 0);
      rec.mem += Number(p.memoryBytes ?? 0);
      rec.hits++;
      externalByName.set(key, rec);
    }
    // 报告自带 `at`（主进程写入的真实毫秒）优先于文件名解析 —— 文件名是给排序看的，
    // `at` 才是权威时刻；两者都拿不到才显示未知。
    const atFromBody = Number(j?.at);
    parsedReports.push({
      at: Number.isFinite(atFromBody) && atFromBody > 0 ? atFromBody : r.at,
      file: r.path,
      txt: r.txt,
      verdict: j?.verdict ?? 'unknown',
      reason: String(j?.reason ?? ''),
      cpuPercent: Number(j?.cpuPercent ?? 0),
      memoryPercent: Number(j?.memoryPercent ?? 0),
      thresholdPercent: j?.thresholdPercent ?? null,
      hasIdle: ext.some((p) => /idle/i.test(String(p?.name ?? ''))),
      ...(j?.roleSummary ? { roleSummary: j.roleSummary } : {}),
      app: { count: Number(j?.app?.count ?? 0), cpu: Number(j?.app?.cpuPercent ?? 0), mem: Number(j?.app?.memoryBytes ?? 0) },
      external: {
        count: Number(j?.external?.count ?? 0),
        cpu: Number(j?.external?.cpuPercent ?? 0),
        mem: Number(j?.external?.memoryBytes ?? 0),
      },
    });
  }

  const topExternal = Array.from(externalByName.values())
    .sort((a, b) => b.cpu - a.cpu || b.mem - a.mem)
    .slice(0, 10);

  return {
    dataDir,
    logsDir,
    diagDir,
    logFiles,
    reports,
    alerts,
    unfinishedAlert: openAlert,
    deviceEvents,
    diagEvents,
    sampleFailures,
    thresholdHistory,
    verdictTally,
    parsedReports,
    topExternal,
    badLines,
    unreadableReports,
  };
}

// ------------------------------------------------------------ 输出（人读）

function printHuman(a, opts) {
  const out = process.stdout;
  out.write('\nCyberSlots 硬件性能诊断扫描\n');
  out.write('数据目录: ' + a.dataDir + '\n');
  const win = opts.all ? '全部' : opts.days + ' 天';
  out.write(
    '日志: ' + a.logFiles.length + ' 个 main-*.jsonl（窗口 ' + win + '）  诊断报告: ' + a.reports.length + ' 份' +
      (a.badLines ? '（坏行 ' + a.badLines + '）' : '') +
      (a.unreadableReports ? '（报告损坏 ' + a.unreadableReports + '）' : '') +
      '\n',
  );

  if (a.deviceEvents === 0 && a.reports.length === 0) {
    out.write('\n窗口内没有任何告警事件与诊断报告。\n');
    out.write('提示：报告只在「CPU/内存越过阈值且持续达时长」时生成（带 10 分钟节流）。\n');
    out.write('      想立刻看现场而不等阈值 —— 加 --live 参数。\n');
    return;
  }

  // ── 告警事件 ──
  out.write('\n── 高负载事件（' + a.alerts.length + ' 次已收尾' + (a.unfinishedAlert ? ' + 1 次进行中' : '') + '）──\n');
  if (a.alerts.length === 0 && !a.unfinishedAlert) {
    out.write('  （窗口内无告警）\n');
  }
  const showAlerts = a.alerts.slice(-opts.samples);
  for (const al of showAlerts) {
    const dur = al.recoveredAt ? (Date.parse(al.recoveredAt) - Date.parse(al.at)) / 1000 : null;
    out.write(
      '  ' + fmtTs(al.at) + '  持续 ' + (dur == null ? '?' : fmtDuration(dur)) +
        '  峰值 CPU ' + al.peakCpu.toFixed(1) + '% / 内存 ' + al.peakMem.toFixed(1) + '%' +
        '  阈值 ' + (al.thresholdPercent ?? '?') + '%（≥' + (al.minDurationSec ?? '?') + 's 触发）\n',
    );
  }
  if (a.alerts.length > showAlerts.length) {
    out.write('  …（较早 ' + (a.alerts.length - showAlerts.length) + ' 次省略，--samples N 调整）\n');
  }
  if (a.unfinishedAlert) {
    out.write('  ' + fmtTs(a.unfinishedAlert.at) + '  进行中（窗口内未见 recovered，可能仍在高负载或跨天分片）\n');
  }

  if (a.thresholdHistory.length > 1) {
    out.write('\n  阈值变更历史:\n');
    for (const h of a.thresholdHistory) {
      out.write('    ' + fmtTs(h.at) + '  →  ' + h.thresholdPercent + '%（≥' + (h.minDurationSec ?? '?') + 's）\n');
    }
  }

  // ── 归属结论 ──
  const t = a.verdictTally;
  out.write('\n── 归属结论（诊断报告 ' + a.parsedReports.length + ' 份）──\n');
  if (a.parsedReports.length === 0) {
    out.write('  （窗口内无报告 —— 可能阈值从未被越过，或报告已过清理期）\n');
  } else {
    out.write(
      '  本程序为主因 app-dominated: ' + t['app-dominated'] + ' 次' +
        ' ｜ 外部为主因 external-dominated: ' + t['external-dominated'] + ' 次' +
        ' ｜ 不可判 inconclusive: ' + t.inconclusive + ' 次\n',
    );
    for (const r of a.parsedReports.slice(-opts.samples)) {
      const when = Number.isFinite(r.at) ? fmtTs(new Date(r.at).toISOString()) : '(时间未知)';
      out.write('  ' + when + '  [' + r.verdict + ']  ' + shorten(r.reason, 110) + '\n');
      out.write('      整机 CPU ' + r.cpuPercent + '% / 内存 ' + r.memoryPercent + '%' +
        '  本程序 ' + r.app.count + ' 进程（' + r.app.cpu + '% / ' + gb(r.app.mem) + '）' +
        '  外部 ' + r.external.count + ' 进程（' + r.external.cpu + '% / ' + gb(r.external.mem) + '）\n');
      out.write('      报告: ' + r.txt + '\n');
    }
  }

  // ── Top 外部占用者 ──
  if (a.topExternal.length > 0) {
    out.write('\n── 外部占用者 TOP' + Math.min(10, a.topExternal.length) + '（跨 ' + a.parsedReports.length + ' 份报告归并）──\n');
    a.topExternal.forEach((p, i) => {
      out.write(
        '  [' + (i + 1) + '] ' + p.name.padEnd(24) +
          ' 累计 CPU ' + p.cpu.toFixed(1) + '%  累计内存 ' + gb(p.mem) + '  出现 ' + p.hits + ' 次\n',
      );
    });
    out.write('  口径：累计 = 各报告内该名字所有进程实例之和；出现次数 = 实例累计（非报告份数）。\n');
    out.write('  提示：同一名字反复出现 = 同一个元凶复发（如孤儿进程 / 安全软件扫描）。\n');
    // 旧报告的兼容提醒：System Idle Process 是**空闲**计数，早于解析层剔除修复的报告里仍有它。
    // 它累积巨大且无意义，混进排行会顶掉真正的元凶 —— 点名说明，别让用户按它去排查。
    if (a.topExternal.some((p) => /idle/i.test(p.name))) {
      const legacy = a.parsedReports.filter((r) => r.hasIdle).map((r) => fmtTs(new Date(r.at).toISOString()));
      out.write(
        '  ⚠ 列表含 System Idle Process（空闲计数，不是真实占用）—— 它来自**修复前生成的旧报告**：' +
          legacy.join('、') + '。\n' +
          '    解析层已剔除它，新报告不会再出现；旧报告建议直接忽略该项。\n',
      );
    }
  }

  // ── 采样失败 ──
  if (a.sampleFailures.length > 0) {
    out.write('\n── 采样/写入失败（' + a.sampleFailures.length + ' 条）──\n');
    for (const s of a.sampleFailures.slice(-opts.samples)) {
      out.write('  ' + fmtTs(s.ts) + '  ' + s.msg + '\n');
    }
  }

  // ── 在哪里看 / 怎么看 ──
  out.write('\n── 数据在哪里 ──\n');
  out.write('  告警事件流 : ' + a.logsDir + '\\main-<日期>.jsonl   （scope=system.device / system.diag）\n');
  out.write('  诊断报告   : ' + a.diagDir + '\\diag-<时间戳>.json / .txt\n');
  out.write('  界面入口   : 设置 → 存储 → 程序日志 → 「打开日志目录」（诊断目录是其子目录）\n');
  out.write('              桌面标题栏 ⚡ 胶囊 / 手机端延迟左侧胶囊 → 点击看实时读数与阈值\n');
  out.write('  阈值配置   : 设置 → 通用 → 硬件高负载提醒\n');

  out.write('\n盲区：日志默认保留 14 天；报告有节流；不采集命令行；外部 live 不猜 Electron 内部角色。\n');
}

function printFullStack(full, hardware) {
  const out = process.stdout;
  out.write('\n── 2. 主进程健康与崩溃 ──\n');
  out.write(`  Event Loop max ${full.mainHealth.eventLoopMaxMs}ms / p95 max ${full.mainHealth.eventLoopP95MaxMs}ms · heap 峰值 ${full.mainHealth.heapUsedPeakMb}MiB · large object 峰值 ${full.mainHealth.largeObjectPeakMb}MiB · 进程峰值 ${full.mainHealth.processCountPeak}\n`);
  out.write(`  heap 变化 ${full.mainHealth.heapDeltaMb}MiB · 斜率 ${full.mainHealth.heapSlopeMbPerHour ?? 'n/a'} MiB/h · renderer 崩溃/无响应 ${full.mainHealth.crashCount}\n`);
  const role = hardware.parsedReports.at(-1)?.roleSummary;
  if (role) out.write(`  应用内精确角色：主 ${role.main.count} / 渲染 ${role.renderer.count} / GPU ${role.gpu.count} / Utility ${role.utility.count} / 其他子进程 ${role.childProcesses.count}\n`);
  else out.write('  无应用内 roleSummary；不根据进程名猜 Electron 内部角色。\n');

  out.write('\n── 3. 热路径慢操作与复发签名 TOP ──\n');
  out.write(`  慢/大快照 ${full.hotPaths.snapshots.slowLargeCount} · 常驻升高 ${full.hotPaths.snapshots.residentElevatedCount} · 最大 ${(full.hotPaths.snapshots.maxBytes / 1048576).toFixed(1)}MiB · stringify max ${full.hotPaths.snapshots.maxStringifyMs}ms · write max ${full.hotPaths.snapshots.maxWriteMs}ms\n`);
  out.write(`  慢 IPC ${full.hotPaths.ipcTop.count} · 慢 RPC/背压 ${full.hotPaths.rpcTop.count} · 慢冷加载 ${full.hotPaths.coldLoads.count} · 慢算价 ${full.hotPaths.pricing.count}\n`);
  for (const item of full.hotPaths.recurrent) out.write(`  ${item.count}× ${item.signature} · p50/p95/max ${item.p50}/${item.p95}/${item.max}ms · ${item.scenario}\n`);
  if (full.unmappedSignatures.length > 0) {
    out.write('  未映射性能签名（需补入静态规则、元不变量或包络场景）:\n');
    for (const item of full.unmappedSignatures) out.write(`  ${item.count}× ${item.signature} · ${item.firstAt ?? 'n/a'} → ${item.lastAt ?? 'n/a'}\n`);
  }

  out.write('\n── 4. 渲染层与移动端卡顿 ──\n');
  out.write(`  renderer jank ${full.rendererMobile.renderer.jankCount} · switch slow ${full.rendererMobile.renderer.sessionSwitchSlowCount} · projector storm ${full.rendererMobile.renderer.projectorStormCount} · resident thrash ${full.rendererMobile.renderer.residentThrashCount} · rehydrate ${full.rendererMobile.renderer.rehydrateCount}\n`);
  out.write(`  mobile refreshAll ${full.rendererMobile.mobile.refreshAllWarnCount} · switch slow ${full.rendererMobile.mobile.sessionSwitchSlowCount} · boot ${full.rendererMobile.mobile.bootEventCount}\n`);

  out.write('\n── 5. 事故因果关联时间线（±2 分钟）──\n');
  if (full.incidents.length === 0) out.write('  无可关联异常事件。\n');
  for (const incident of full.incidents.slice(-10)) out.write(`  ${fmtTs(incident.startAt)} → ${fmtTs(incident.endAt)} [${incident.evidenceLevel}] ${incident.labels.join(', ')} · ${incident.eventCount} events${incident.sessionIds.length ? ` · ${incident.sessionIds.join(',')}` : ''}\n    ${incident.evidence.join('；')}${incident.guidance.length ? `\n    ${incident.guidance.join('；')}` : ''}\n`);

  out.write('\n── 6. 数据窗口与盲区自陈 ──\n');
  for (const stream of full.dataCoverage.streams) out.write(`  ${stream.stream}: ${stream.files.length} files / ${stream.eventCount} events / ${stream.badLines} bad · ${stream.firstAt ?? 'n/a'} → ${stream.lastAt ?? 'n/a'}\n`);
  out.write(`  总坏行 ${full.dataCoverage.badLines}；盲区：${full.dataCoverage.blindSpots.join('；') || '无'}\n`);
}

// ------------------------------------------------------------ --live 现场诊断

/** 跑一次进程枚举（同步；本命令是用户主动触发的短任务，不冻结常驻进程）。 */
function snapshotProcesses() {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PROC_SNAPSHOT_PS], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  });
  return out;
}

async function snapshotLiveProcesses(mod) {
  if (process.platform === 'linux') {
    const rows = await mod.captureLinuxProcessSnapshot();
    if (!rows) throw new Error('Linux /proc sampling failed or returned no readable processes');
    return rows;
  }
  if (process.platform === 'darwin') {
    const stdout = execFileSync('/bin/ps', ['-ax', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', '-o', 'time=', '-o', 'comm='], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
    });
    const rows = mod.parseDarwinPsRows(stdout);
    if (!rows.length) throw new Error('macOS ps sampling returned no processes');
    return rows;
  }
  if (process.platform === 'win32') {
    const rows = mod.parseProcRows(JSON.parse(snapshotProcesses()));
    if (!rows.length) throw new Error('Win32_Process sampling returned no processes');
    return rows;
  }
  throw new Error(`unsupported platform: ${process.platform}`);
}

/**
 * 用 esbuild 把纯逻辑模块打成单文件（仓库既有做法，见 scripts/probe-datadir-migrate.mjs）。
 *
 * 直接打 `src/main/system/processDiagnosis.ts` 源文件，**不经本目录的中转入口**：
 * 该模块本身就在 `tsconfig.node.json` 的 include 里（`src/main/**`），所以导入改名、
 * 路径写错一律会被 `npm run typecheck` 拦住。原先的 `live-entry.ts` 中转壳不属任何
 * tsconfig 的 include（`.agents/**` 无人扫），坏了只会在用户真跑 `--live` 时才炸 ——
 * 删掉中转层即根除该类问题，不是靠补一道运行时守卫去兜。
 */
async function bundleLiveEntry() {
  let build;
  try {
    ({ build } = await import('esbuild'));
  } catch {
    const { createRequire } = await import('node:module');
    const req = createRequire(join(ROOT, 'package.json'));
    ({ build } = await import(pathToFileURL(req.resolve('esbuild')).href));
  }
  const tmp = mkdtempSync(join(tmpdir(), 'cs-perf-live-'));
  const outfile = join(tmp, 'live.mjs');
  const sources = [
    'export * from "./src/main/system/processDiagnosis.ts";',
    'export * from "./src/main/system/perfLogAnalysis.ts";',
    'export * from "./src/main/system/diagnostics.ts";',
    'export * from "./src/shared/perfBudgets.ts";',
  ].join('\n');
  await build({
    stdin: { contents: sources, resolveDir: ROOT, sourcefile: 'perf-diagnostics-entry.ts', loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    tsconfig: join(ROOT, 'tsconfig.node.json'),
    outfile,
    external: ['node:*'],
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'perf-stub' }));
        builder.onLoad({ filter: /.*/, namespace: 'perf-stub' }, () => ({
          contents: 'export const app = { getAppMetrics: () => [], getPath: () => { throw new Error("Electron app unavailable in read-only CLI"); } };',
          loader: 'js',
        }));
      },
    }],
    logLevel: 'warning',
  });
  return { mod: await import(pathToFileURL(outfile).href), tmp };
}

async function runLive() {
  let bundled;
  try {
    bundled = await bundleLiveEntry();
  } catch (err) {
    fail('打包归属逻辑失败（需要仓库内 esbuild，可在仓库根目录执行）: ' + (err?.message ?? err));
  }
  try {
    const { attributeByTree, buildDiagnosisReport, buildTopologyProcessGroups, detectAppRoot, diffUsage, summarizeDiagnosis } = bundled.mod;
    let before;
    try {
      before = await snapshotLiveProcesses(bundled.mod);
    } catch (err) {
      process.stdout.write(JSON.stringify({ live: true, inconclusive: true, reason: String(err?.message ?? err) }, null, 2) + '\n');
      return;
    }
    const startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, SAMPLE_WINDOW_MS));
    let after;
    try {
      after = await snapshotLiveProcesses(bundled.mod);
    } catch (err) {
      process.stdout.write(JSON.stringify({ live: true, inconclusive: true, reason: String(err?.message ?? err) }, null, 2) + '\n');
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    const coreCount = cpus().length;
    const usage = diffUsage(before, after, elapsedMs, coreCount);
    const appRoot = detectAppRoot(after);
    const rootPid = appRoot?.pid ?? process.pid;
    const { ours } = attributeByTree(after, rootPid);
    const oursPids = new Set(ours.map((row) => row.pid));
    const totalBusy = usage.reduce((sum, row) => sum + row.cpuPercent, 0);
    const cpuPercent = Math.round(totalBusy * 10) / 10;
    const totalBytes = totalmem();
    const { freemem } = await import('node:os');
    const freeBytes = freemem();
    const memoryPercent = Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10;
    const report = buildDiagnosisReport({
      rootPid,
      cores: coreCount,
      totalMemoryBytes: totalBytes,
      cpuPercent,
      memoryPercent,
      thresholdPercent: 0,
      appUsage: appRoot ? usage.filter((row) => oursPids.has(row.pid)) : [],
      externalUsage: appRoot ? usage.filter((row) => !oursPids.has(row.pid)) : usage,
      at: Date.now(),
    });
    const attribution = {
      status: appRoot ? 'app-root' : 'inconclusive',
      platform: process.platform,
      roleSource: 'tree-topology',
      electronInternalRoles: 'not-inferred',
    };
    if (!appRoot) {
      report.verdict = 'inconclusive';
      report.reason = '未能确认 CyberSlots 主进程根；只展示进程树与可执行名分组，不判定应用内部角色或主因。';
    }
    const processGrouping = buildTopologyProcessGroups(after, rootPid);
    if (asJson) {
      process.stdout.write(JSON.stringify({ live: true, elapsedMs, report, attribution, processGrouping }, null, 2) + '\n');
      return;
    }
    process.stdout.write('\nCyberSlots 现场诊断（--live，未写业务文件）\n');
    process.stdout.write(`平台 ${process.platform} · 采样窗口 ${(elapsedMs / 1000).toFixed(1)}s · ${coreCount} 逻辑核 · 整机 CPU ${cpuPercent.toFixed(1)}% / 内存 ${memoryPercent.toFixed(1)}%\n`);
    process.stdout.write(appRoot
      ? `归属根：${appRoot.name}#${appRoot.pid}（可验证的应用主进程拓扑）\n\n`
      : '归属：inconclusive（未确认应用主进程根；不猜 Electron 内部角色）\n\n');
    process.stdout.write(summarizeDiagnosis(report, 8) + '\n');
    process.stdout.write(`\n进程树分组：根 ${processGrouping.root.length} / 同名应用子进程 ${processGrouping.sameApplicationName.length} / 异名后代 ${processGrouping.otherDescendants.length} / 外部 ${processGrouping.external.length}\n`);
    process.stdout.write('不采集命令行；外部 live 仅按进程树与可执行名分组，不按名字猜渲染/GPU/Utility。\n');
  } finally {
    rmSync(bundled.tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ --selftest 可失败性自检

/** 造一份合成数据目录（日志 + 报告），跑同一条 analyze 路径断言结果。 */
async function checkLiveEntryBundles() {
  try {
    const { mod, tmp } = await bundleLiveEntry();
    const needed = [
      'attributeByTree', 'buildDiagnosisReport', 'buildTopologyProcessGroups', 'detectAppRoot', 'diffUsage', 'summarizeDiagnosis',
      'parseProcRows', 'parseDarwinPsRows', 'captureLinuxProcessSnapshot', 'parsePerfLogLine', 'analyzePerfEvents',
    ];
    const missing = needed.filter((key) => typeof mod[key] !== 'function');
    if (missing.length) {
      rmSync(tmp, { recursive: true, force: true });
      return { ok: false, label: '--live 打包源模块缺少导出: ' + missing.join(', ') };
    }
    const requiredOps = ['main.eventLoopLag', 'main.largeObject', 'renderer.longtask', 'store.coldLoad', 'mobile.sessionSwitch'];
    const missingOps = requiredOps.filter((op) => !mod.PERF_OP_NAMES.includes(op));
    const fixtureText = readFileSync(join(ROOT, 'test', 'fixtures', 'perf', '2026-12-07-deidentified.jsonl'), 'utf8');
    const fixtureEntries = fixtureText.split(/\r?\n/u).filter(Boolean).map((line) => mod.parsePerfLogLine(line));
    const analysis = mod.analyzePerfEvents(fixtureEntries, { top: 10 });
    const fixtureOk = analysis.hotPaths.snapshots.slowLargeCount === 97 && analysis.hotPaths.snapshots.residentElevatedCount === 58 &&
      analysis.hotPaths.snapshots.maxWriteMs >= 1299 && analysis.hotPaths.snapshots.maxStringifyMs >= 759.4 &&
      analysis.incidents.some((incident) => incident.labels.includes('main-thread-block'));
    const root = mod.detectAppRoot([
      { pid: 50, ppid: 1, name: 'bash', workingSetBytes: 1, cpuTime100ns: 0 },
      { pid: 200, ppid: 50, name: '/tmp/.mount_x/cyberslots (deleted)', workingSetBytes: 9000, cpuTime100ns: 0 },
      { pid: 201, ppid: 200, name: 'CyberSlots Helper (Renderer)', workingSetBytes: 1000, cpuTime100ns: 0 },
    ]);
    const orphanRoot = mod.detectAppRoot([{ pid: 201, ppid: 200, name: 'cyberslots', workingSetBytes: 1000, cpuTime100ns: 0 }]);
    rmSync(tmp, { recursive: true, force: true });
    const ok = missingOps.length === 0 && fixtureOk && root?.pid === 200 && orphanRoot === null;
    return ok
      ? { ok: true, label: '打包导出/op 对齐 + 12-07 夹具 97/58 与耗时阶段 + AppImage/多实例/fail-closed 全部通过' }
      : { ok: false, label: `打包自检失败：missingOps=${missingOps.join(',')} fixtureOk=${fixtureOk} root=${root?.pid} orphan=${orphanRoot}` };
  } catch (err) {
    return { ok: false, label: '--live 打包源模块失败: ' + (err?.message ?? err) };
  }
}

async function runSelftest() {
  const tmp = mkdtempSync(join(tmpdir(), 'cs-perf-selftest-'));
  const logsDir = join(tmp, 'logs');
  const diagDir = join(logsDir, 'diagnostics');
  mkdirSync(diagDir, { recursive: true });
  const day = localDateStr(0);

  // 报告文件名必须与真实命名规则一致（`diag-<ISO 且 : . 换成 ->.json`）——
  // 自检第一版用了 `diag-A.json` 这种好写的名字，收集器的正则直接跳过，
  // 于是所有断言都建立在空集合上。自检的价值恰恰在这里：它抓出了自己的假绿。
  const stampOf = (agoMs) => new Date(Date.now() - agoMs).toISOString().replace(/[:.]/g, '-');
  const stampA = stampOf(3600_000);
  const stampB = stampOf(1800_000);

  const lines = [
    { ts: day + 'T10:00:00.000+08:00', level: 'warn', scope: 'system.device', msg: 'Device overload detected',
      data: { cpu: 95.2, mem: 60.1, duration: 16, thresholdPercent: 90, minDurationSec: 15 } },
    { ts: day + 'T10:00:20.000+08:00', level: 'warn', scope: 'system.diag', msg: 'high load diagnosis captured',
      data: { verdict: 'external-dominated', appCpu: 3, appMemBytes: 1073741824, appCount: 10, externalCount: 200,
              cpuPercent: 95, memoryPercent: 60, thresholdPercent: 90, reason: '外部为主', file: join(diagDir, 'diag-' + stampA + '.json') } },
    { ts: day + 'T10:02:00.000+08:00', level: 'info', scope: 'system.device', msg: 'Device overload recovered',
      data: { cpu: 20, mem: 40 } },
    { ts: day + 'T11:00:00.000+08:00', level: 'warn', scope: 'system.device', msg: 'Device overload detected',
      data: { cpu: 88.0, mem: 91.5, duration: 16, thresholdPercent: 80, minDurationSec: 15 } },
    { ts: day + 'T11:01:00.000+08:00', level: 'warn', scope: 'system.diag', msg: 'high load diagnosis captured',
      data: { verdict: 'app-dominated', appCpu: 70, appMemBytes: 8589934592, appCount: 40, externalCount: 150,
              cpuPercent: 88, memoryPercent: 91, thresholdPercent: 80, reason: '本程序为主', file: join(diagDir, 'diag-' + stampB + '.json') } },
    { ts: day + 'T11:03:00.000+08:00', level: 'info', scope: 'system.device', msg: 'Device overload recovered',
      data: { cpu: 30, mem: 50 } },
    // 第三次告警沿用与第二次相同的阈值 80 —— 专为钉住「阈值历史按值去重」而设：
    // 只有「出现过的阈值值域」有变化才该记一段，重复同一阈值不得新增段。
    { ts: day + 'T12:00:00.000+08:00', level: 'warn', scope: 'system.device', msg: 'Device overload detected',
      data: { cpu: 84.0, mem: 83.0, duration: 16, thresholdPercent: 80, minDurationSec: 15 } },
    { ts: day + 'T12:02:00.000+08:00', level: 'info', scope: 'system.device', msg: 'Device overload recovered',
      data: { cpu: 25, mem: 45 } },
    { ts: day + 'T11:05:00.000+08:00', level: 'warn', scope: 'system.device', msg: 'cpu sample failed (further failures muted)' },
    { ts: day + 'T11:06:00.000+08:00', level: 'info', scope: 'other.scope', msg: 'noise that must be ignored', data: {} },
  ];
  writeFileSync(join(logsDir, 'main-' + day + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  writeFileSync(join(diagDir, 'diag-' + stampA + '.json'), JSON.stringify({
    at: Date.now() - 3600_000, cpuPercent: 95, memoryPercent: 60, thresholdPercent: 90, totalMemoryBytes: 1, cpuCores: 8,
    app: { count: 10, cpuPercent: 3, memoryBytes: 1073741824, processes: [] },
    external: { count: 200, cpuPercent: 92, memoryBytes: 4294967296,
                processes: [{ name: 'yes.exe', pid: 1, cpuPercent: 70, memoryBytes: 1000 },
                            { name: 'MsMpEng.exe', pid: 2, cpuPercent: 5, memoryBytes: 2000 }] },
    rootPid: 1234, verdict: 'external-dominated', reason: '外部为主',
  }));
  writeFileSync(join(diagDir, 'diag-' + stampA + '.txt'), 'stub\n');
  writeFileSync(join(diagDir, 'diag-' + stampB + '.json'), JSON.stringify({
    at: Date.now() - 1800_000, cpuPercent: 88, memoryPercent: 91, thresholdPercent: 80, totalMemoryBytes: 1, cpuCores: 8,
    app: { count: 40, cpuPercent: 70, memoryBytes: 8589934592, processes: [] },
    external: { count: 150, cpuPercent: 15, memoryBytes: 2147483648,
                processes: [{ name: 'yes.exe', pid: 1, cpuPercent: 8, memoryBytes: 500 }] },
    rootPid: 1234, verdict: 'app-dominated', reason: '本程序为主',
  }));

  /** 惰性求值：`analyze` **本身**在实现被改坏时也可能抛错，必须让它落进 `runCheck` 的 try，
   *  否则整个自检会在第一条断言之前就崩掉 —— 实测破坏报告文件名正则即此形态：
   *  exit=1 但一条 FAIL 都不打印，看输出会以为「只是崩了」，看不出是哪条判据失守。 */
  let _a = null;
  const A = () => (_a ??= analyze(tmp, 14));

  /** 全部写成 thunk：**取值本身就可能崩**（实现被改坏时 alerts 为空，取下标即 TypeError）。
   *  写成数组字面量会在这里就先崩掉，`runCheck` 根本轮不到 —— 那样「自检通过」可能其实只是
   *  「自检崩了没人看」。实测：把 recovered 分支短路掉，第一版自检直接 TypeError 退出、
   *  ✗ 计数为 0（退出码非 0 但输出里一个 FAIL 都没有，极易误读）。 */
  const checks = [
    [() => A().alerts.length === 3, '配出 3 次完整告警（detected↔recovered 成对）'],
    [() => A().alerts[0].peakCpu === 95.2, '首次告警峰值 CPU 取 detected 事件值'],
    [() => Math.round((Date.parse(A().alerts[0].recoveredAt) - Date.parse(A().alerts[0].at)) / 1000) === 120, '首次告警时长 = 120s（配对差值）'],
    [() => A().alerts[1].thresholdPercent === 80, '第二次告警携带当时的阈值 80'],
    [() => A().thresholdHistory.length === 2, '阈值历史按值去重：90 → 80 共 2 段（第三次同值 80 不得新增段）'],
    [() => A().diagEvents.length === 2, '抓到 2 条诊断结论事件'],
    [() => A().verdictTally['external-dominated'] === 1 && A().verdictTally['app-dominated'] === 1, '归因分布各 1 次'],
    [() => A().topExternal.length === 2 && A().topExternal[0].name === 'yes.exe', 'Top 外部占用者按累计 CPU 排序，yes.exe 居首'],
    [() => A().topExternal[0].hits === 2, 'yes.exe 跨 2 份报告被归并（hits=2）'],
    [() => A().sampleFailures.length === 1, '采样失败被单独归类（不污染告警配对）'],
    [() => A().deviceEvents === 6, 'device 事件计数 = 6（3 detected + 3 recovered，噪声行不计）'],
    [() => A().badLines === 0, '无坏行'],
    [() => A().unfinishedAlert === null, '三次告警都收尾，无进行中残留'],
    [() => A().parsedReports.length === 2, '两份报告都被解析（文件名正则匹配真实命名规则）'],
  ];

  let failed = 0;
  let totalChecks = 0;
  process.stdout.write('\nperf-diagnostics 自检（合成数据 → 同一条 analyze 路径）\n');
  const runCheck = (cond, label) => {
    totalChecks++;
    let ok = false;
    try {
      ok = typeof cond === 'function' ? !!cond() : !!cond;
    } catch {
      ok = false;
    }
    process.stdout.write((ok ? '  ✓ ' : '  ✗ FAIL ') + label + '\n');
    if (!ok) failed++;
  };

  for (const [cond, label] of checks) runCheck(cond, label);

  // 负向：目录不存在时必须优雅降级（返回空结果），不得抛错、不得 exit。
  runCheck(() => analyze(join(tmp, 'nope'), 14).alerts.length === 0, '不存在的目录不抛错、返回空结果（调用方自行提示）');
  // 负向：坏行必须计入 badLines 而不是静默丢弃。
  writeFileSync(join(logsDir, 'main-' + day + '.jsonl'), 'not json\n' + JSON.stringify(lines[0]) + '\n');
  runCheck(() => analyze(tmp, 14).badLines === 1, '坏行计入 badLines（不静默吞掉）');
  // 负向：只有 detected 无 recovered 时必须留作 unfinished，不得凭空造一次完整告警。
  writeFileSync(
    join(logsDir, 'main-' + day + '.jsonl'),
    JSON.stringify({ ts: day + 'T13:00:00.000+08:00', level: 'warn', scope: 'system.device',
                     msg: 'Device overload detected', data: { cpu: 90, mem: 90, thresholdPercent: 90, minDurationSec: 15 } }) + '\n',
  );
  runCheck(() => {
    const lone = analyze(tmp, 14);
    return lone.alerts.length === 0 && lone.unfinishedAlert !== null;
  }, '只有 detected 无 recovered → 留作「进行中」，不凭空配成完整告警');

  // 槽位隔离 HOME / 跨平台数据目录解析检查
  const resRoot = join(tmp, 'resolve-tests');
  const slotRoot = join(resRoot, 'host', '.config', 'CyberSlots');
  const slotHome = join(slotRoot, 'antigravity', 'accounts', 'slot-8', 'home');
  const slotXdg = join(slotHome, '.config');
  const decoyCwd = join(resRoot, 'decoy-repo');
  mkdirSync(join(slotRoot, 'logs'), { recursive: true });
  mkdirSync(slotXdg, { recursive: true });
  mkdirSync(join(decoyCwd, 'logs'), { recursive: true });

  runCheck(
    () =>
      resolveDataDir(undefined, {
        platform: 'linux',
        env: { HOME: slotHome, XDG_CONFIG_HOME: slotXdg },
        home: slotHome,
        realHome: join(resRoot, 'unused-real'),
        cwd: decoyCwd,
      }) === slotRoot,
    '槽位隔离 HOME/XDG_CONFIG_HOME 解析命中宿主 CyberSlots 数据目录（不回落 cwd 诱饵）',
  );

  const slotRootMigrated = join(resRoot, 'host-migrated', '.config', 'CyberSlots');
  const migratedData = join(resRoot, 'migrated-data');
  const slotHomeMigrated = join(slotRootMigrated, 'antigravity', 'accounts', 'slot-3', 'home');
  mkdirSync(join(slotRootMigrated, 'logs'), { recursive: true });
  mkdirSync(join(migratedData, 'logs'), { recursive: true });
  mkdirSync(slotHomeMigrated, { recursive: true });
  writeFileSync(join(slotRootMigrated, 'data-path.json'), JSON.stringify({ dataDir: migratedData }));
  runCheck(
    () =>
      resolveDataDir(undefined, {
        platform: 'linux',
        env: { HOME: slotHomeMigrated },
        home: slotHomeMigrated,
        realHome: '',
        cwd: decoyCwd,
      }) === migratedData,
    '槽位根 data-path.json 迁移指针优先于槽位根本身',
  );

  const customHome = join(resRoot, 'custom-home');
  const realHome = join(resRoot, 'passwd-home');
  const realData = join(realHome, '.config', 'CyberSlots');
  mkdirSync(customHome, { recursive: true });
  mkdirSync(join(realData, 'logs'), { recursive: true });
  runCheck(
    () =>
      resolveDataDir(undefined, {
        platform: 'linux',
        env: { HOME: customHome },
        home: customHome,
        realHome,
        cwd: decoyCwd,
      }) === realData,
    '非槽位隔离 HOME 时 OS realHome/.config/CyberSlots 优先于 cwd',
  );

  const macHome = join(resRoot, 'mac-home');
  const macData = join(macHome, 'Library', 'Application Support', 'CyberSlots');
  const winAppData = join(resRoot, 'win-appdata');
  const winData = join(winAppData, 'CyberSlots');
  mkdirSync(join(macData, 'logs'), { recursive: true });
  mkdirSync(join(winData, 'logs'), { recursive: true });
  runCheck(
    () => resolveDataDir(undefined, { platform: 'darwin', env: {}, home: macHome, realHome: '', cwd: decoyCwd }) === macData,
    'darwin 平台解析 ~/Library/Application Support/CyberSlots',
  );
  runCheck(
    () => resolveDataDir(undefined, { platform: 'win32', env: { APPDATA: winAppData }, home: join(resRoot, 'win-home'), realHome: '', cwd: decoyCwd }) === winData,
    'win32 平台解析 %APPDATA%/CyberSlots',
  );

  writeFileSync(join(logsDir, 'renderer-' + day + '.jsonl'), JSON.stringify({ ts: day + 'T13:00:30.000+08:00', level: 'warn', scope: 'perf.renderer', msg: 'renderer jank', data: { maxTaskMs: 230 } }) + '\n');
  writeFileSync(join(logsDir, 'mobile-' + day + '.jsonl'), JSON.stringify({ ts: day + 'T13:01:00.000+08:00', level: 'warn', scope: 'perf.mobile', msg: 'session switch slow', data: { switchMs: 1600 } }) + '\nnot-json\n');
  writeFileSync(
    join(logsDir, 'main-' + day + '.jsonl'),
    readFileSync(join(logsDir, 'main-' + day + '.jsonl'), 'utf8') +
      JSON.stringify({ ts: day + 'T13:02:00.000+08:00', level: 'warn', scope: 'perf.store', msg: 'future degradation signature', data: { sessionId: 's1', ms: 20 } }) + '\n',
  );
  const fullBundle = await bundleLiveEntry();
  const full = await readFullStackEntries(tmp, { days: 14, top: 5 }, fullBundle.mod);
  rmSync(fullBundle.tmp, { recursive: true, force: true });
  runCheck(() => full.dataCoverage.streams.length === 3 && full.rendererMobile.renderer.jankCount === 1 && full.rendererMobile.mobile.sessionSwitchSlowCount === 1, '三日志流聚合与六板块新增字段齐全');
  runCheck(() => full.incidents.some((incident) => incident.labels.includes('renderer-jank') && ['high', 'medium', 'low'].includes(incident.evidenceLevel)), '±2 分钟时间线包含证据等级');
  runCheck(() => full.dataCoverage.badLines === 1 && full.dataCoverage.streams.every((stream) => Array.isArray(stream.files)), '数据覆盖范围与坏行自陈');
  runCheck(
    () => full.unmappedSignatures.length === 1 && full.unmappedSignatures[0].signature === 'perf.store:future degradation signature' && full.unmappedSignatures[0].scenario === 'unmapped',
    `未映射性能签名显式进入 unmappedSignatures（不再静默回落时间线）：${JSON.stringify(full.unmappedSignatures)}`,
  );
  runCheck(
    () => ['mainHealth', 'hotPaths', 'rendererMobile', 'incidents', 'dataCoverage'].every((key) => key in full),
    '旧全栈顶层键保持兼容，unmappedSignatures 只做增量',
  );

  // `--live` 的打包入口同时校验分析模块、预算 op 和真实日志形态夹具。
  const bundleCheck = await checkLiveEntryBundles();
  runCheck(bundleCheck.ok, bundleCheck.label);

  rmSync(tmp, { recursive: true, force: true });
  process.stdout.write('\n' + (failed === 0 ? '自检通过（' + totalChecks + ' 项）\n' : '自检失败 ' + failed + ' 项\n'));
  process.exit(failed === 0 ? 0 : 1);
}

// ------------------------------------------------------------ 入口

if (selftest) {
  // 顶层兜底：连准备阶段（建临时目录/写合成数据）崩掉也要以 FAIL 形式报出来，
  // 否则「自检崩了」与「自检通过」在只看输出时难以区分（退出码虽非 0，但一条 FAIL 都没有）。
  try {
    await runSelftest();
  } catch (err) {
    process.stdout.write('  ✗ FAIL 自检自身崩溃（准备阶段或未捕获异常）: ' + (err?.message ?? err) + '\n');
    process.exit(1);
  }
} else if (live) {
  await runLive();
} else {
  const dataDir = resolveDataDir();
  // 入口处做一次友好校验（analyze 本身容忍缺目录，但 CLI 直接跑时应给出可操作提示）。
  if (!existsSync(join(dataDir, 'logs'))) {
    fail('数据目录下没有 logs 子目录: ' + join(dataDir, 'logs') + ' —— 用 --dir <数据目录> 显式指定');
  }
  const result = analyze(dataDir, days);
  let fullBundled;
  try {
    fullBundled = await bundleLiveEntry();
  } catch (err) {
    process.stderr.write('[scan] 全栈分析不可用，降级为硬件板块：' + (err?.message ?? err) + '\n');
  }
  try {
    const full = fullBundled ? await readFullStackEntries(dataDir, { days, since, stream, sessionId, appOnly, top: topN }, fullBundled.mod) : null;
    if (asJson) {
      process.stdout.write(JSON.stringify({
        dataDir: result.dataDir,
        days: all ? 'all' : days,
        logFiles: result.logFiles.map((f) => f.name),
        reports: result.reports.map((r) => r.name),
        alerts: result.alerts,
        unfinishedAlert: result.unfinishedAlert,
        thresholdHistory: result.thresholdHistory,
        diagEvents: result.diagEvents,
        verdictTally: result.verdictTally,
        reportsParsed: result.parsedReports,
        topExternal: result.topExternal,
        sampleFailures: result.sampleFailures,
        badLines: result.badLines,
        ...(full ? {
          mainHealth: full.mainHealth,
          hotPaths: full.hotPaths,
          rendererMobile: full.rendererMobile,
          incidents: full.incidents,
          unmappedSignatures: full.unmappedSignatures,
        } : {}),
        dataCoverage: full?.dataCoverage ?? { streams: [], badLines: 0, blindSpots: ['full-stack analysis unavailable (esbuild/bundle failure)'] },
      }, null, 2) + '\n');
    } else {
      printHuman(result, { days, all, samples: maxSamples });
      if (full) printFullStack(full, result);
    }
  } finally {
    if (fullBundled) rmSync(fullBundled.tmp, { recursive: true, force: true });
  }
}
