#!/usr/bin/env node
/**
 * 一次性修复：Claude Code resume 首帧把 `result.modelUsage` 全量历史累计
 * 当成本回合用量后落盘的脏数据。
 *
 * 背景：`ClaudeAdapter` 旧实现在 resume 代际首个 result 时基线为空，
 * `diffCumulative(undefined, cur)` 直接返回整份会话累计；本应只记本回合。
 * 新代码已堵住写入路径，但已落盘的 `turn_end` / 台账行不会自愈。
 *
 * ⚠ 2026-10-18 复核更新：本脚本早期版本使用「会话+自然日」单一比例缩放，
 *   只能修正日总量，无法修正逐回合分布与不同模型各自的虚增倍数，现已把
 *   `--apply` 委托给 `repair-claude-usage-perturn.mjs`（按 transcript 逐调用
 *   时间落入应用行，重算 token/calls/byModel）。不要再恢复下方旧的比例缩放写盘。
 *
 * 修复口径：
 *   · 以 `~/.claude/projects` 下所有 `.jsonl` 的逐 assistant 调用为真值：
 *     同一 `message.id` 的多条记录取 usage 最大的一条（CLI 会先写零值帧，
 *     再写完整帧；不能按首条去重，否则会系统性少计）。
 *   · 按「App 会话 + 本地自然日」聚合，跟该会话当日所有 Claude 来源行
 *     （消息 turn_end + rollback/checkpoint/deleted 台账）对齐；
 *     只在两侧都有真实 token 时按比例缩放该日所有 Claude 行。
 *   · 非 Claude 行、无 transcript 证据的会话、以及当日差异 < max(100k, 1%)
 *     的会话保持不动。
 *
 * 安全：
 *   · 默认 dry-run，只打印计划；`--apply` 才写盘。
 *   · 写入前把涉及的文件备份到 `usage-repair-backups/<timestamp>/`。
 *   · 检测同 userData 的 CyberSlots 进程；运行中拒绝写盘（避免驻留缓存回写）。
 *   · 写后删除 `usage-row-cache.json`（派生缓存，重启后按修复后的消息重建）。
 *
 * 用法：
 *   node scripts/repair-claude-usage-cumulative.mjs            # dry-run
 *   node scripts/repair-claude-usage-cumulative.mjs --apply    # 写入
 *   node scripts/repair-claude-usage-cumulative.mjs --day 2026-10-18
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const UD = process.env.CS_UD || path.join(HOME, '.config', 'CyberSlots');
const CLAUDE_PROJECTS = process.env.CS_CLAUDE_PROJECTS || path.join(HOME, '.claude', 'projects');
const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const ALLOW_RUNNING = args.has('--allow-running');
const VERBOSE = args.has('--verbose');
const dayArgIdx = process.argv.indexOf('--day');
const DAY_FILTER = dayArgIdx >= 0 ? process.argv[dayArgIdx + 1] : undefined;

const messagesDir = path.join(UD, 'messages');
const ledgerFiles = {
  rollback: 'usage-rollback-ledger.json',
  deleted: 'usage-ledger.json',
  checkpoint: 'usage-checkpoint-ledger.json',
};
const rowCache = path.join(UD, 'usage-row-cache.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dayStart(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}
function tokenOf(u) {
  return (u?.inputTokens ?? u?.input ?? 0) + (u?.outputTokens ?? u?.output ?? 0);
}
function fmt(n) { return Math.round(n).toLocaleString('en-US'); }

function checkNotRunning() {
  if (!APPLY || ALLOW_RUNNING) return;
  let hit = [];
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let cmd = '';
      try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { continue; }
      if (cmd.includes(UD) && /cyberslots/i.test(cmd)) hit.push(`${pid} ${cmd.slice(0, 180)}`);
    }
  } catch { /* not linux / proc unavailable */ }
  if (hit.length) {
    console.error('拒绝写盘：检测到 CyberSlots 正在使用同一 userData 目录。');
    for (const h of hit) console.error('  ' + h);
    console.error('请先完全退出 CyberSlots 再执行 --apply。dry-run 不受影响。');
    process.exit(2);
  }
}

// ---------------------------------------------------------------- transcript truth

const sessions = readJson(path.join(UD, 'sessions.json'), []);
const sessionById = new Map(sessions.map((s) => [s.id, s]));

/** App 会话 → 该会话历史用过的 Claude engineSessionId。 */
const engineIdsByApp = new Map();
function addEngineId(sid, esid) {
  if (!sid || !esid) return;
  if (!engineIdsByApp.has(sid)) engineIdsByApp.set(sid, new Set());
  engineIdsByApp.get(sid).add(esid);
}
for (const s of sessions) addEngineId(s.id, s.engineSessionId);
try {
  for (const f of fs.readdirSync(path.join(UD, 'logs')).filter((x) => /^main-.*\.jsonl$/.test(x))) {
    for (const line of fs.readFileSync(path.join(UD, 'logs', f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const d = o.data || {};
      if (d.sessionId && d.engineSessionId) addEngineId(d.sessionId, d.engineSessionId);
    }
  }
} catch { /* logs 缺失时退回 sessions.json 的当前 engineSessionId */ }

/** engineSessionId → assistant usage records。兼容不同 cwd 的 Claude project 目录。 */
const assistantByEngine = new Map();
const seenTranscriptFiles = new Set();
function addTranscriptFile(esid, file) {
  if (seenTranscriptFiles.has(file)) return;
  seenTranscriptFiles.add(file);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'assistant') continue;
    const ts = Date.parse(o.timestamp);
    if (!Number.isFinite(ts)) continue;
    const u = o.message?.usage;
    if (!u) continue;
    const id = o.message?.id || `${file}:${o.uuid}`;
    const rec = {
      id,
      ts,
      input: u.input_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
      cacheCreate: u.cache_creation_input_tokens || 0,
      output: u.output_tokens || 0,
    };
    if (!assistantByEngine.has(esid)) assistantByEngine.set(esid, []);
    assistantByEngine.get(esid).push(rec);
  }
}
function walkProject(dir, projectRoot) {
  for (const x of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, x.name);
    if (x.isDirectory()) walkProject(p, projectRoot);
    else if (x.name.endsWith('.jsonl')) {
      const rel = path.relative(projectRoot, p);
      const first = rel.split(path.sep)[0];
      const esid = rel.includes(path.sep) ? first : x.name.slice(0, -6);
      addTranscriptFile(esid, p);
    }
  }
}
try {
  for (const proj of fs.readdirSync(CLAUDE_PROJECTS)) {
    const root = path.join(CLAUDE_PROJECTS, proj);
    if (fs.statSync(root).isDirectory()) walkProject(root, root);
  }
} catch (e) {
  console.error('无法读取 Claude transcript 目录：' + CLAUDE_PROJECTS);
  process.exit(1);
}

/** sid|day → 真实 Claude token。同一 message.id 取 usage 最大的一条。 */
const trueByAppDay = new Map();
function trueBucket(sid, day) {
  const k = `${sid}|${day}`;
  let v = trueByAppDay.get(k);
  if (!v) { v = { input: 0, output: 0, cached: 0, calls: 0 }; trueByAppDay.set(k, v); }
  return v;
}
for (const [sid, esids] of engineIdsByApp) {
  const bestById = new Map();
  for (const esid of esids) {
    for (const rec of assistantByEngine.get(esid) || []) {
      const prev = bestById.get(rec.id);
      const score = rec.input + rec.cacheRead + rec.cacheCreate + rec.output;
      const prevScore = prev ? prev.input + prev.cacheRead + prev.cacheCreate + prev.output : -1;
      if (!prev || score > prevScore) bestById.set(rec.id, rec);
    }
  }
  for (const rec of bestById.values()) {
    const day = dayKey(rec.ts);
    if (DAY_FILTER && day !== DAY_FILTER) continue;
    const v = trueBucket(sid, day);
    v.input += rec.input + rec.cacheRead + rec.cacheCreate;
    v.cached += rec.cacheRead;
    v.output += rec.output;
    v.calls += 1;
  }
}

// ---------------------------------------------------------------- app rows

/** 每个会话/日/来源的待缩放行。message 行与台账行使用不同写回 shape。 */
const appByAppDay = new Map();
function appBucket(sid, day) {
  const k = `${sid}|${day}`;
  let v = appByAppDay.get(k);
  if (!v) {
    v = { sid, day, input: 0, output: 0, cached: 0, calls: 0, rows: [] };
    appByAppDay.set(k, v);
  }
  return v;
}
function isClaudeRow(engine, sid) {
  const e = engine || sessionById.get(sid)?.engine;
  return e === 'claude';
}
function addAppRow(src, sid, ts, engine, input, output, cached, calls, obj, key) {
  if (!Number.isFinite(ts)) return;
  if (!isClaudeRow(engine, sid)) return;
  const day = dayKey(ts);
  if (DAY_FILTER && day !== DAY_FILTER) return;
  const b = appBucket(sid, day);
  b.input += input || 0;
  b.output += output || 0;
  b.cached += cached || 0;
  b.calls += calls || 0;
  b.rows.push({ src, obj, key });
}

/** 读取 messages 文件。 */
const messageFiles = [];
try {
  for (const f of fs.readdirSync(messagesDir)) {
    if (!f.endsWith('.json') || f.includes('.journal') || f.includes('.undo-bak') || f.includes('.tmp')) continue;
    messageFiles.push(f);
  }
} catch { /* no messages dir */ }
const messagesBySession = new Map();
for (const f of messageFiles) {
  const sid = f.slice(0, -5);
  const msgs = readJson(path.join(messagesDir, f), undefined);
  if (!Array.isArray(msgs)) continue;
  messagesBySession.set(sid, msgs);
  for (const m of msgs) {
    if (m.kind !== 'turn_end' || !m.usage || m.usage.approx) continue;
    addAppRow('message', sid, m.createdAt, m.engine, m.usage.inputTokens || 0, m.usage.outputTokens || 0, m.usage.cachedInputTokens || 0, m.usage.apiCalls || 0, m, null);
  }
}

const ledgerData = {};
for (const [src, file] of Object.entries(ledgerFiles)) {
  const arr = readJson(path.join(UD, file), []);
  if (!Array.isArray(arr)) continue;
  ledgerData[src] = arr;
  for (const e of arr) {
    for (const r of e.rows || []) {
      addAppRow(src, e.sessionId, r.ts, r.engine || e.engine, r.input || 0, r.output || 0, r.cached || 0, r.calls || 0, r, null);
    }
  }
}

// ---------------------------------------------------------------- scaling

function scaleInt(n, factor) { return Math.max(0, Math.round(n * factor)); }
function scaleRow(row, factor, target) {
  // target 只在需要精确配平的 row 上提供；返回实际 allocation，便于最后一行校准。
  if (row.src === 'message') {
    const u = row.obj.usage;
    const newInput = scaleInt(u.inputTokens || 0, factor);
    const newOutput = scaleInt(u.outputTokens || 0, factor);
    const newCached = Math.min(newInput, scaleInt(u.cachedInputTokens || 0, factor));
    u.inputTokens = newInput;
    u.outputTokens = newOutput;
    if (newCached > 0) u.cachedInputTokens = newCached;
    else delete u.cachedInputTokens;
    u.totalTokens = newInput + newOutput;
    scaleModelSegments(u.byModel, newInput, newCached, newOutput);
    return { input: newInput, output: newOutput, cached: newCached };
  }
  const r = row.obj;
  const newInput = scaleInt(r.input || 0, factor);
  const newOutput = scaleInt(r.output || 0, factor);
  const newCached = Math.min(newInput, scaleInt(r.cached || 0, factor));
  r.input = newInput;
  r.output = newOutput;
  if (newCached > 0) r.cached = newCached;
  else r.cached = 0;
  scaleModelSegments(r.byModel, newInput, newCached, newOutput);
  return { input: newInput, output: newOutput, cached: newCached };
}
function scaleModelSegments(segs, totalInput, totalCached, totalOutput) {
  if (!Array.isArray(segs) || !segs.length) return;
  const before = segs.map((s) => ({
    input: s.inputTokens || 0,
    cached: s.cachedInputTokens || 0,
    output: s.outputTokens || 0,
  }));
  const sumIn = before.reduce((s, x) => s + x.input, 0);
  const sumOut = before.reduce((s, x) => s + x.output, 0);
  const sumCached = before.reduce((s, x) => s + x.cached, 0);
  let usedIn = 0, usedOut = 0, usedCached = 0;
  for (let i = 0; i < segs.length; i++) {
    const last = i === segs.length - 1;
    const sin = last ? Math.max(0, totalInput - usedIn) : (sumIn ? Math.round(totalInput * (before[i].input / sumIn)) : 0);
    const sout = last ? Math.max(0, totalOutput - usedOut) : (sumOut ? Math.round(totalOutput * (before[i].output / sumOut)) : 0);
    const sc = last ? Math.max(0, totalCached - usedCached) : (sumCached ? Math.round(totalCached * (before[i].cached / sumCached)) : 0);
    segs[i].inputTokens = sin;
    segs[i].outputTokens = sout;
    if (sc > 0) segs[i].cachedInputTokens = Math.min(sin, sc);
    else delete segs[i].cachedInputTokens;
    usedIn += sin; usedOut += sout; usedCached += Math.min(sin, sc);
  }
}

const plans = [];
for (const [k, app] of appByAppDay) {
  const [sid, day] = k.split('|');
  const truth = trueByAppDay.get(k);
  if (!truth || truth.input + truth.output <= 0) continue;
  const appTotal = app.input + app.output;
  if (appTotal <= 0) continue;
  const trueTotal = truth.input + truth.output;
  const diff = Math.abs(appTotal - trueTotal);
  if (diff <= Math.max(100_000, trueTotal * 0.01)) continue;
  plans.push({ sid, day, app, truth, appTotal, trueTotal, factor: trueTotal / appTotal });
}
plans.sort((a, b) => b.day.localeCompare(a.day) || b.appTotal - a.appTotal);

console.log(APPLY ? '\n=== APPLY 修复计划 ===' : '\n=== DRY-RUN 修复计划（未写盘）===');
console.log(`userData: ${UD}`);
console.log(`transcript: ${CLAUDE_PROJECTS}`);
console.log(`会话/日计划数: ${plans.length}\n`);
for (const p of plans) {
  console.log(`${p.day}  ${p.sid}  ${sessionById.get(p.sid)?.title || ''}`);
  console.log(`  app  ${fmt(p.app.input)} in / ${fmt(p.app.cached)} cache / ${fmt(p.app.output)} out = ${fmt(p.appTotal)}  calls=${p.app.calls} rows=${p.app.rows.length}`);
  console.log(`  true ${fmt(p.truth.input)} in / ${fmt(p.truth.cached)} cache / ${fmt(p.truth.output)} out = ${fmt(p.trueTotal)}  calls=${p.truth.calls}`);
  console.log(`  factor=${p.factor.toFixed(6)}  (${fmt(p.appTotal - p.trueTotal)} token ${p.appTotal > p.trueTotal ? '虚增' : '少计'})\n`);
}

if (!APPLY) {
  console.log('dry-run 结束。确认后请退出 CyberSlots，再执行：');
  console.log('  node scripts/repair-claude-usage-cumulative.mjs --apply' + (DAY_FILTER ? ` --day ${DAY_FILTER}` : ''));
  process.exit(0);
}
if (!plans.length) { console.log('无需修复。'); process.exit(0); }

checkNotRunning();

// `--apply` 委托逐回合修复：日级 factor 只保日总量，会破坏逐回合与逐模型。
// 这里把本次扫描出的 session/day 计划交给 perturn 脚本，后者按 transcript
// 逐调用时间重算每一行；旧的比例缩放写盘路径保留仅作历史见，不再执行。
{
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const planDir = path.join(UD, 'usage-repair-backups');
  fs.mkdirSync(planDir, { recursive: true });
  const planFile = path.join(planDir, `plans-${stamp}.json`);
  fs.writeFileSync(planFile, JSON.stringify(plans.map((p) => ({ sid: p.sid, day: p.day })), null, 2));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'repair-claude-usage-perturn.mjs');
  console.log(`委托逐回合修复：${script}`);
  execFileSync(process.execPath, [script, '--apply', `--plans=${planFile}`], { stdio: 'inherit' });
  console.log(`逐回合修复完成；计划文件：${planFile}`);
  process.exit(0);
}

// ---------------------------------------------------------------- backup + mutate（LEGACY：不再执行）

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(UD, 'usage-repair-backups', stamp);
fs.mkdirSync(backupDir, { recursive: true });
const filesToBackup = new Set([
  path.join(UD, 'sessions.json'),
  ...Object.values(ledgerFiles).map((f) => path.join(UD, f)),
  rowCache,
  ...messageFiles.map((f) => path.join(messagesDir, f)),
]);
for (const f of filesToBackup) {
  if (!fs.existsSync(f)) continue;
  const rel = path.relative(UD, f);
  const dst = path.join(backupDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(f, dst);
}
fs.writeFileSync(path.join(backupDir, 'PLANS.json'), JSON.stringify(plans.map((p) => ({
  sid: p.sid, day: p.day, appTotal: p.appTotal, trueTotal: p.trueTotal, factor: p.factor,
})), null, 2));
console.log('备份已写到: ' + backupDir);

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-repair-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

// 按计划逐会话/日缩放；每个计划独立校验目标，最后一笔配平到精确值。
const touchedMessageSessions = new Set();
const touchedLedgers = new Set();
for (const p of plans) {
  let leftIn = p.truth.input;
  let leftOut = p.truth.output;
  let leftCached = p.truth.cached;
  // 先普通缩放，最后用最大行配平尾差
  const rows = p.app.rows;
  const balancer = rows.reduce((best, r) => (tokenOf(r.obj) > tokenOf(best?.obj || {}) ? r : best), rows[0]);
  for (const row of rows) {
    // 只要该会话/日本次可能被改写，就必须把承载它的文件纳入写回集合；
    // 不能只在 balancer 分支登记，否则同一计划里先缩放的非 balancer 行会只改内存。
    if (row.src === 'message') touchedMessageSessions.add(p.sid);
    else touchedLedgers.add(row.src);
    const isLast = row === balancer;
    if (!isLast) {
      const got = scaleRow(row, p.factor);
      leftIn -= got.input; leftOut -= got.output; leftCached -= got.cached;
    }
  }
  // balancer：把剩余量一次性写入（下限 0；浮点四舍五入误差不会在这里变大）
  if (balancer) {
    const targetIn = Math.max(0, Math.round(leftIn));
    const targetOut = Math.max(0, Math.round(leftOut));
    const targetCached = Math.max(0, Math.min(targetIn, Math.round(leftCached)));
    if (balancer.src === 'message') {
      const u = balancer.obj.usage;
      u.inputTokens = targetIn;
      u.outputTokens = targetOut;
      if (targetCached > 0) u.cachedInputTokens = targetCached; else delete u.cachedInputTokens;
      u.totalTokens = targetIn + targetOut;
      scaleModelSegments(u.byModel, targetIn, targetCached, targetOut);
    } else {
      const r = balancer.obj;
      r.input = targetIn; r.output = targetOut; r.cached = targetCached;
      scaleModelSegments(r.byModel, targetIn, targetCached, targetOut);
    }
  }
}

for (const sid of touchedMessageSessions) {
  const file = path.join(messagesDir, sid + '.json');
  if (messagesBySession.has(sid)) writeJsonAtomic(file, messagesBySession.get(sid));
}
for (const src of touchedLedgers) {
  writeJsonAtomic(path.join(UD, ledgerFiles[src]), ledgerData[src]);
}
// 派生缓存必须失效：否则旧行会继续被命中。
try { fs.rmSync(rowCache, { force: true }); } catch { /* ignore */ }
console.log('已写回消息与台账，并删除 usage-row-cache.json。');
console.log('现在可以重新启动 CyberSlots。');
