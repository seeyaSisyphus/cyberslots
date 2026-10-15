#!/usr/bin/env node
/**
 * CyberSlots browser/computer 工具层错误扫描器（skill: browser-computer-errors）
 *
 * 只读扫描 userData/logs/main-*.jsonl，聚合输出两个工具服务层的报错：
 *  - 模块日志：scope ∈ {browser, browser.host, computer, computer.host}
 *    命中 = level ∈ {warn, error} 或 data.ok === false（工具执行失败记 info 级，
 *    只筛 level=error 会漏掉绝大多数失败，必须看 ok 标志）
 *  - ipc 逃逸：scope === 'ipc' 且 level === 'error' 且 channel 以 browser:/computer:
 *    开头（ipc.ts 统一 handler 包装记录的面板调用异常）
 *
 * 已知盲区：主进程日志仅保留 14 天（sweepOldShards 自动清理）；部分校验类
 * 失败只作为工具返回值不经审计日志点；渲染层无 browser/computer 专属 scope。
 *
 * 用法：
 *   node scan.mjs [--dir <数据目录或logs目录>] [--days N] [--all] [--json] [--samples N]
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename, isAbsolute } from 'node:path';
import { homedir } from 'node:os';

const SCOPES = new Set(['browser', 'browser.host', 'computer', 'computer.host']);
const GROUP_ORDER = ['browser', 'browser.host', 'computer', 'computer.host', 'ipc-escape'];
const GROUP_LABEL = {
  browser: 'browser（browser use 工具层）',
  'browser.host': 'browser.host（受管 Chrome 生命周期）',
  computer: 'computer（computer use 工具层）',
  'computer.host': 'computer.host（桌面侧车生命周期）',
  'ipc-escape': 'ipc 逃逸（面板 handler 抛错，scope=ipc）',
};

// ------------------------------------------------------------ 参数

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const explicitDir = argValue('--dir');
const all = args.includes('--all');
const days = all ? Infinity : Math.max(1, Number(argValue('--days') ?? 7));
const asJson = args.includes('--json');
const maxSamples = Math.max(1, Number(argValue('--samples') ?? 3));

function fail(msg) {
  process.stderr.write('[scan] ' + msg + '\n');
  process.exit(1);
}

// ------------------------------------------------------------ 日志目录探测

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

function resolveLogsDir() {
  if (explicitDir) {
    if (!existsSync(explicitDir)) fail('--dir 目录不存在: ' + explicitDir);
    return basename(explicitDir).toLowerCase() === 'logs' ? explicitDir : join(explicitDir, 'logs');
  }
  // userData 根目录按平台分流（Electron userData = 平台 appData 根 + 应用名）：
  // win %APPDATA%；linux $XDG_CONFIG_HOME（缺省 ~/.config）；mac ~/Library/Application Support。
  let def;
  if (process.platform === 'linux') {
    def = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'CyberSlots');
  } else if (process.platform === 'darwin') {
    def = join(homedir(), 'Library', 'Application Support', 'CyberSlots');
  } else {
    def = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'CyberSlots');
  }
  const candidates = [];
  // 打包版切换数据目录后的兜底指针（dataDir.ts fallbackPointerFile）
  const p1 = readPointer(join(def, 'data-path.json'));
  if (p1) candidates.push(join(p1, 'logs'));
  candidates.push(join(def, 'logs'));
  // dev 指针（.data-path.json 在 repo 根；引擎会话 cwd 恰在 repo 时可命中）
  const p2 = readPointer(join(process.cwd(), '.data-path.json'));
  if (p2) candidates.push(join(p2, 'logs'));
  candidates.push(join(process.cwd(), 'logs'));
  for (const c of candidates) if (existsSync(c)) return c;
  fail('未找到 CyberSlots 日志目录（已探测 ' + def + ' 等），请用 --dir <数据目录> 显式指定');
}

/** 本地时区日期串（YYYY-MM-DD），offsetDays 为相对今天的偏移。 */
function localDateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 收集 main-YYYY-MM-DD.jsonl，按 --days/--all 过滤（文件名日期字符串比较，无时区偏差）。 */
function collectFiles(dir) {
  const cutoff = localDateStr(-days);
  const files = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (err) {
    fail('读取日志目录失败 ' + dir + ': ' + (err?.message ?? err));
  }
  for (const name of entries) {
    const m = /^main-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m) continue;
    if (!all && m[1] < cutoff) continue;
    files.push({ name: name, path: join(dir, name) });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

// ------------------------------------------------------------ 匹配与聚合

/** 行分类：命中返回组名，未命中返回 null。 */
function classify(j) {
  if (!j || typeof j.scope !== 'string') return null;
  const lvl = j.level;
  if (SCOPES.has(j.scope)) {
    // 工具执行失败记 info 级（data.ok === false），level 筛不出，必须并集。
    return lvl === 'error' || lvl === 'warn' || j.data?.ok === false ? j.scope : null;
  }
  if (j.scope === 'ipc' && lvl === 'error') {
    const ch = String(j.data?.channel ?? '');
    if (ch.startsWith('browser:') || ch.startsWith('computer:')) return 'ipc-escape';
  }
  return null;
}

/** 提取错误文本（摘要字段；优先级 data.error > err.message）。 */
function errTextOf(j) {
  const d = j.data ?? {};
  if (typeof d.error === 'string' && d.error) return d.error;
  if (d.error && typeof d.error === 'object' && typeof d.error.message === 'string') return d.error.message;
  const e = j.err;
  if (typeof e === 'string' && e) return e;
  if (e && typeof e === 'object' && typeof e.message === 'string') return e.message;
  return '';
}

/** 错误签名归一：引号串/数字归一化，防每条唯一导致去重失效。 */
function normalizeSig(s) {
  return String(s)
    .replace(/['"][^'"]{0,80}['"]/g, 'Q')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function fmtTs(ts) {
  const s = String(ts ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(s);
  return m ? m[1] + ' ' + m[2] : s.slice(0, 19);
}

function shorten(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// ------------------------------------------------------------ 主流程

const logsDir = resolveLogsDir();
const files = collectFiles(logsDir);
if (files.length === 0) {
  if (asJson) {
    process.stdout.write(JSON.stringify({ dir: logsDir, files: 0, total: 0, groups: {} }) + '\n');
  } else {
    process.stdout.write('目录 ' + logsDir + ' 内没有匹配窗口的 main-*.jsonl（--days=' + days + '，--all 可全量）\n');
  }
  process.exit(0);
}

const groups = new Map();
let total = 0;
let badLines = 0;

for (const f of files) {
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
    const group = classify(j);
    if (!group) continue;
    total++;
    const msg = shorten(j.msg ?? '', 80);
    const errText = errTextOf(j);
    const sig = msg + ' | ' + normalizeSig(errText);
    let bucket = groups.get(group);
    if (!bucket) {
      bucket = new Map();
      groups.set(group, bucket);
    }
    let rec = bucket.get(sig);
    if (!rec) {
      rec = { count: 0, msg: msg, sigErr: shorten(errText, 120), first: j.ts, last: j.ts, samples: [] };
      bucket.set(sig, rec);
    }
    rec.count++;
    rec.last = j.ts;
    if (String(rec.first) > String(j.ts)) rec.first = j.ts;
    rec.samples.push({ ts: fmtTs(j.ts), tool: j.data?.tool ?? j.data?.channel ?? '', text: shorten(errText, 200) });
    if (rec.samples.length > maxSamples) rec.samples.shift(); // 保最近样本
  }
}

// ------------------------------------------------------------ 输出

if (asJson) {
  const out = {
    dir: logsDir,
    files: files.length,
    from: files[0].name.slice(5, 15),
    to: files[files.length - 1].name.slice(5, 15),
    days: all ? 'all' : days,
    total: total,
    badLines: badLines,
    groups: {},
  };
  for (const g of GROUP_ORDER) {
    const bucket = groups.get(g);
    if (!bucket) continue;
    out.groups[g] = Array.from(bucket.values())
      .sort((a, b) => b.count - a.count)
      .map((r) => ({ count: r.count, msg: r.msg, error: r.sigErr, first: r.first, last: r.last, samples: r.samples }));
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(0);
}

process.stdout.write('\nCyberSlots 工具层错误扫描（browser / computer）\n');
process.stdout.write('目录: ' + logsDir + '\n');
process.stdout.write('文件: ' + files.length + ' 个（' + files[0].name.slice(5, 15) + ' ~ ' + files[files.length - 1].name.slice(5, 15) + '，窗口 ' + (all ? '全部' : days + ' 天') + '）  命中: ' + total + ' 条' + (badLines ? '（坏行 ' + badLines + '）' : '') + '\n');

if (total === 0) {
  process.stdout.write('\n窗口内无报错命中。\n');
} else {
  for (const g of GROUP_ORDER) {
    const bucket = groups.get(g);
    if (!bucket) continue;
    const rows = Array.from(bucket.values()).sort((a, b) => b.count - a.count);
    const n = rows.reduce((s, r) => s + r.count, 0);
    process.stdout.write('\n── ' + GROUP_LABEL[g] + '：' + n + ' 条，' + rows.length + ' 类 ──\n');
    rows.forEach((r, i) => {
      process.stdout.write('  [' + (i + 1) + '] ×' + r.count + '  ' + r.msg + (r.sigErr ? '  |  ' + r.sigErr : '') + '\n');
      process.stdout.write('      ' + fmtTs(r.first) + ' ~ ' + fmtTs(r.last) + '\n');
      for (const s of r.samples) {
        process.stdout.write('      · ' + s.ts + (s.tool ? ' ' + s.tool : '') + '  ' + s.text + '\n');
      }
    });
  }
  process.stdout.write('\n盲区提醒：主进程日志仅保留 14 天；校验类失败可能未落日志；渲染层无专属 scope。\n');
}
