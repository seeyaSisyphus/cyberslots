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
 *   node scan.mjs [--dir <数据目录或logs目录>] [--days N] [--all] [--json] [--samples N] [--selftest]
 */

import { readdirSync, readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join, basename, isAbsolute } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const SCOPES = new Set(['browser', 'browser.host', 'computer', 'computer.host']);
const GROUP_ORDER = ['browser', 'browser.host', 'computer', 'computer.host', 'ipc-escape'];
const GROUP_LABEL = {
  browser: 'browser（browser use 工具层）',
  'browser.host': 'browser.host（受管 Chrome 生命周期）',
  computer: 'computer（computer use 工具层）',
  'computer.host': 'computer.host（桌面侧车生命周期）',
  'ipc-escape': 'ipc 逃逸（面板 handler 抛错，scope=ipc）',
};
const SLOT_HOME_RE = /^(.*?[\\/]+CyberSlots)(?:[\\/]+[^\\/]+[\\/]+accounts[\\/]+slot-[^\\/]+)(?:[\\/]|$)/;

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

function resolveLogsDir(explicitDir, opts = {}) {
  if (explicitDir) {
    if (!existsSync(explicitDir)) fail('--dir 目录不存在: ' + explicitDir);
    return basename(explicitDir).toLowerCase() === 'logs' ? explicitDir : join(explicitDir, 'logs');
  }
  const candidates = buildDataDirCandidates(opts);
  for (const c of candidates) {
    const logs = join(c, 'logs');
    if (existsSync(logs)) return logs;
  }
  fail('未找到 CyberSlots 日志目录（已探测 ' + (candidates[0] ?? '未知路径') + ' 等），请用 --dir <数据目录> 显式指定');
}

/** 本地时区日期串（YYYY-MM-DD），offsetDays 为相对今天的偏移。 */
function localDateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 收集 main-YYYY-MM-DD.jsonl，按 --days/--all 过滤（文件名日期字符串比较，无时区偏差）。 */
function collectFiles(dir, { all = false, days = 7 } = {}) {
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

/** 提取错误文本（摘要字段；优先级 data.error > err.message > data.method）。 */
function errTextOf(j) {
  const d = j.data ?? {};
  if (typeof d.error === 'string' && d.error) return d.error;
  if (d.error && typeof d.error === 'object' && typeof d.error.message === 'string' && d.error.message) {
    return d.error.message;
  }
  const e = j.err;
  if (typeof e === 'string' && e) return e;
  if (e && typeof e === 'object' && typeof e.message === 'string' && e.message) return e.message;
  if (typeof d.method === 'string' && d.method) return 'method=' + d.method;
  return '';
}

/** 错误签名归一：引号串/数字归一化，防每条唯一导致去重失效（method=... 保持原样）。 */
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

/** 扫描并聚合日志目录内匹配的 JSONL 记录（供主流程与 --selftest 共用）。 */
function scanLogs(logsDir, { all = false, days = 7, maxSamples = 3 } = {}) {
  const files = collectFiles(logsDir, { all, days });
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

  return { files, groups, total, badLines };
}

// ------------------------------------------------------------ --selftest 可失败性自检

function runSelftest() {
  const tmp = mkdtempSync(join(tmpdir(), 'cs-bce-selftest-'));
  let failed = 0;
  let totalChecks = 0;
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

  try {
    process.stdout.write('\nbrowser-computer-errors 自检\n');

    // 1. 槽位隔离 HOME 解析优先命中宿主 CyberSlots/logs，不被 cwd/logs 诱饵误导
    const slotRoot = join(tmp, 'host', '.config', 'CyberSlots');
    const slotLogs = join(slotRoot, 'logs');
    const slotHome = join(slotRoot, 'antigravity', 'accounts', 'slot-8', 'home');
    const slotXdg = join(slotHome, '.config');
    const decoyCwd = join(tmp, 'decoy-repo');
    const decoyLogs = join(decoyCwd, 'logs');
    mkdirSync(slotLogs, { recursive: true });
    mkdirSync(slotXdg, { recursive: true });
    mkdirSync(decoyLogs, { recursive: true });

    runCheck(
      () =>
        resolveLogsDir(undefined, {
          platform: 'linux',
          env: { HOME: slotHome, XDG_CONFIG_HOME: slotXdg },
          home: slotHome,
          realHome: join(tmp, 'unused-real'),
          cwd: decoyCwd,
        }) === slotLogs,
      '槽位隔离 HOME/XDG_CONFIG_HOME 命中宿主 CyberSlots/logs（不回落 cwd/logs 诱饵）',
    );

    // 1b. 槽位根含 data-path.json 迁移指针时优先命中迁移目录
    const slotRootMigrated = join(tmp, 'host-migrated', '.config', 'CyberSlots');
    const migratedData = join(tmp, 'migrated-data');
    const migratedLogs = join(migratedData, 'logs');
    const slotHomeMigrated = join(slotRootMigrated, 'antigravity', 'accounts', 'slot-3', 'home');
    mkdirSync(join(slotRootMigrated, 'logs'), { recursive: true });
    mkdirSync(migratedLogs, { recursive: true });
    mkdirSync(slotHomeMigrated, { recursive: true });
    writeFileSync(join(slotRootMigrated, 'data-path.json'), JSON.stringify({ dataDir: migratedData }));

    runCheck(
      () =>
        resolveLogsDir(undefined, {
          platform: 'linux',
          env: { HOME: slotHomeMigrated },
          home: slotHomeMigrated,
          realHome: '',
          cwd: decoyCwd,
        }) === migratedLogs,
      '槽位根 data-path.json 迁移指针优先于槽位根本身',
    );

    // 1c. 非槽位隔离 HOME 且 realHome 有日志时，OS passwd realHome 优先于 cwd/logs
    const customHome = join(tmp, 'custom-home');
    const realHome = join(tmp, 'passwd-home');
    const realLogs = join(realHome, '.config', 'CyberSlots', 'logs');
    mkdirSync(customHome, { recursive: true });
    mkdirSync(realLogs, { recursive: true });

    runCheck(
      () =>
        resolveLogsDir(undefined, {
          platform: 'linux',
          env: { HOME: customHome },
          home: customHome,
          realHome,
          cwd: decoyCwd,
        }) === realLogs,
      '非槽位隔离 HOME 时 OS realHome/.config/CyberSlots/logs 优先于 cwd/logs',
    );

    // 1d. darwin 与 win32 平台路径分支
    const macHome = join(tmp, 'mac-home');
    const macLogs = join(macHome, 'Library', 'Application Support', 'CyberSlots', 'logs');
    const winAppData = join(tmp, 'win-appdata');
    const winLogs = join(winAppData, 'CyberSlots', 'logs');
    mkdirSync(macLogs, { recursive: true });
    mkdirSync(winLogs, { recursive: true });

    runCheck(
      () =>
        resolveLogsDir(undefined, {
          platform: 'darwin',
          env: {},
          home: macHome,
          realHome: '',
          cwd: decoyCwd,
        }) === macLogs,
      'darwin 平台解析 ~/Library/Application Support/CyberSlots/logs',
    );
    runCheck(
      () =>
        resolveLogsDir(undefined, {
          platform: 'win32',
          env: { APPDATA: winAppData },
          home: join(tmp, 'win-home'),
          realHome: '',
          cwd: decoyCwd,
        }) === winLogs,
      'win32 平台解析 %APPDATA%/CyberSlots/logs',
    );

    // 2~4. 合成日志分类、method 粒度拆分与 ipc-escape 过滤
    const synthLogs = join(tmp, 'synth-logs');
    mkdirSync(synthLogs, { recursive: true });
    const day = localDateStr(0);
    const lines = [
      { ts: day + 'T10:00:00.000Z', level: 'info', scope: 'computer', msg: 'tool executed', data: { tool: 'click', ok: false, error: 'timeout' } },
      { ts: day + 'T10:00:01.000Z', level: 'info', scope: 'computer', msg: 'tool executed', data: { tool: 'click', ok: true } },
      { ts: day + 'T10:01:00.000Z', level: 'warn', scope: 'browser.host', msg: 'cdp command failed', data: { method: 'Runtime.callFunctionOn' } },
      { ts: day + 'T10:01:01.000Z', level: 'warn', scope: 'browser.host', msg: 'cdp command failed', data: { method: 'Runtime.callFunctionOn' } },
      { ts: day + 'T10:01:02.000Z', level: 'warn', scope: 'browser.host', msg: 'cdp command failed', data: { method: 'Page.captureScreenshot' } },
      { ts: day + 'T10:02:00.000Z', level: 'error', scope: 'ipc', msg: 'ipc handler failed', data: { channel: 'browser:open', error: 'ipc boom' } },
      { ts: day + 'T10:02:01.000Z', level: 'error', scope: 'ipc', msg: 'ipc handler failed', data: { channel: 'session:prompt', error: 'ignored' } },
    ];
    writeFileSync(
      join(synthLogs, 'main-' + day + '.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot-valid-json\n',
    );

    const scan = scanLogs(synthLogs, { all: true, days: Infinity, maxSamples: 3 });

    runCheck(() => scan.badLines === 1 && scan.total === 5, '合成日志总命中 5 条、坏行 1 条（info ok:true 与 session:prompt 均被过滤）');

    const compBucket = scan.groups.get('computer');
    const compRows = compBucket ? Array.from(compBucket.values()) : [];
    runCheck(
      () => compRows.length === 1 && compRows[0].count === 1 && compRows[0].sigErr === 'timeout',
      'info 级别仅 data.ok === false 命中，data.ok === true 忽略',
    );

    const bhBucket = scan.groups.get('browser.host');
    const bhRows = bhBucket ? Array.from(bhBucket.values()).sort((a, b) => b.count - a.count) : [];
    runCheck(
      () =>
        bhRows.length === 2 &&
        bhRows[0].sigErr === 'method=Runtime.callFunctionOn' &&
        bhRows[0].count === 2 &&
        bhRows[1].sigErr === 'method=Page.captureScreenshot' &&
        bhRows[1].count === 1,
      'browser.host cdp command failed 按 method=Runtime.callFunctionOn(×2) 与 method=Page.captureScreenshot(×1) 拆分且不合并',
    );

    const ipcBucket = scan.groups.get('ipc-escape');
    const ipcRows = ipcBucket ? Array.from(ipcBucket.values()) : [];
    runCheck(
      () =>
        ipcRows.length === 1 &&
        ipcRows[0].count === 1 &&
        ipcRows[0].samples[0]?.tool === 'browser:open',
      'ipc error 仅 channel=browser:* 命中 ipc-escape，session:prompt 忽略',
    );

    process.stdout.write('\n' + (failed === 0 ? '自检通过（' + totalChecks + ' 项）\n' : '自检失败 ' + failed + ' 项\n'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}

// ------------------------------------------------------------ 主流程

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    try {
      runSelftest();
    } catch (err) {
      process.stdout.write('  ✗ FAIL 自检自身崩溃: ' + (err?.message ?? err) + '\n');
      process.exit(1);
    }
    return;
  }

  const argValue = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const explicitDir = argValue('--dir');
  const all = args.includes('--all');
  const days = all ? Infinity : Math.max(1, Number(argValue('--days') ?? 7));
  const asJson = args.includes('--json');
  const maxSamples = Math.max(1, Number(argValue('--samples') ?? 3));

  const logsDir = resolveLogsDir(explicitDir);
  const { files, groups, total, badLines } = scanLogs(logsDir, { all, days, maxSamples });

  if (files.length === 0) {
    if (asJson) {
      process.stdout.write(JSON.stringify({ dir: logsDir, files: 0, total: 0, groups: {} }) + '\n');
    } else {
      process.stdout.write('目录 ' + logsDir + ' 内没有匹配窗口的 main-*.jsonl（--days=' + days + '，--all 可全量）\n');
    }
    process.exit(0);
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
}

function isMainEntry() {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main();
}
