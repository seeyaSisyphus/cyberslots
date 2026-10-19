#!/usr/bin/env node
/**
 * 追加修复：把上一版 Claude 日级比例缩放，改成**逐回合、逐模型**对账。
 *
 * 背景：第一版 repair-claude-usage-cumulative.mjs 只保证「会话+自然日」的 token
 * 总量等于 transcript 真值，做法是把该日所有 Claude 行按同一 factor 缩放。
 * 这会修正总量，却保留错误的**回合分布**：一次 resume 首帧累计 12.9 亿的行，
 * 缩放后仍占该日绝大部分；同一天正常回合被压成小值，t/s 与逐回合卡片都会失真。
 * 而且各模型虚增倍数不同，单一 factor 也不能修复按模型明细。
 *
 * 本脚本用 transcript 的逐 assistant 调用记录做真值（含 requestedModel），按
 * 记录时间落入「第一条结束时间 >= 该调用」的应用行，重算每行的 token、calls、
 * byModel，最后逐会话/日校验总量与真值完全一致。
 *
 * 只处理第一版 PLANS.json 记录的 23 个 session/day，避免改动新产生的数据。
 *
 * 用法：
 *   node scripts/repair-claude-usage-perturn.mjs            # dry-run
 *   node scripts/repair-claude-usage-perturn.mjs --apply    # 写盘
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const UD = process.env.CS_UD || path.join(HOME, '.config', 'CyberSlots');
const CLAUDE_PROJECTS = process.env.CS_CLAUDE_PROJECTS || path.join(HOME, '.claude', 'projects');
const APPLY = process.argv.includes('--apply');
const PLAN_BACKUP =
  process.argv.find((x) => x.startsWith('--plans='))?.slice('--plans='.length) ||
  path.join(UD, 'usage-repair-backups', '2026-10-18T12-28-00-874Z', 'PLANS.json');

const LEDGERS = ['usage-rollback-ledger.json', 'usage-ledger.json', 'usage-checkpoint-ledger.json'];
const dayKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fmt = (n) => Math.round(n).toLocaleString('en-US');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-perturn-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

const plans = readJson(PLAN_BACKUP, []);
if (!Array.isArray(plans) || plans.length === 0) {
  console.error(`无法读取第一版修复计划：${PLAN_BACKUP}`);
  process.exit(1);
}
const sessions = readJson(path.join(UD, 'sessions.json'), []);
const bySession = new Map(sessions.map((s) => [s.id, s]));

// app session → 历史 Claude engineSessionId（sessions.json + logs）
const engineIdsByApp = new Map();
function addId(sid, esid) {
  if (!sid || !esid) return;
  if (!engineIdsByApp.has(sid)) engineIdsByApp.set(sid, new Set());
  engineIdsByApp.get(sid).add(esid);
}
for (const s of sessions) addId(s.id, s.engineSessionId);
for (const name of fs.existsSync(path.join(UD, 'logs')) ? fs.readdirSync(path.join(UD, 'logs')) : []) {
  if (!/^main-.*\.jsonl$/.test(name)) continue;
  for (const line of fs.readFileSync(path.join(UD, 'logs', name), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    addId(o.data?.sessionId, o.data?.engineSessionId);
  }
}

// transcript：engineSessionId → assistant 调用（同一 message.id 取 usage 最大）
const transcriptByEngine = new Map();
const seenFiles = new Set();
function parseTranscriptFile(esid, file) {
  if (seenFiles.has(file)) return;
  seenFiles.add(file);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'assistant') continue;
    const ts = Date.parse(o.timestamp);
    const usage = o.message?.usage;
    if (!Number.isFinite(ts) || !usage) continue;
    const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    const cached = usage.cache_read_input_tokens || 0;
    const output = usage.output_tokens || 0;
    if (input + output <= 0) continue;
    const rec = {
      id: o.message?.id || o.uuid || `${file}:${o.timestamp}`,
      ts,
      model: o.requestedModel || o.message?.model || '',
      input,
      cached,
      output,
    };
    if (!transcriptByEngine.has(esid)) transcriptByEngine.set(esid, []);
    transcriptByEngine.get(esid).push(rec);
  }
}
function walkProject(dir, root) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkProject(p, root);
    else if (ent.name.endsWith('.jsonl')) {
      const rel = path.relative(root, p);
      const first = rel.split(path.sep)[0];
      const esid = rel.includes(path.sep) ? first : ent.name.slice(0, -6);
      parseTranscriptFile(esid, p);
    }
  }
}
for (const proj of fs.readdirSync(CLAUDE_PROJECTS)) {
  const root = path.join(CLAUDE_PROJECTS, proj);
  try { if (fs.statSync(root).isDirectory()) walkProject(root, root); } catch { /* ignore */ }
}

/** 取某 app session 的 transcript 真值记录（跨 engine id 按 message.id 取最大）。 */
function truthRecords(sid, day) {
  const best = new Map();
  for (const esid of engineIdsByApp.get(sid) || []) {
    for (const rec of transcriptByEngine.get(esid) || []) {
      if (dayKey(rec.ts) !== day) continue;
      const score = rec.input + rec.output;
      const prev = best.get(rec.id);
      if (!prev || score > prev.input + prev.output) best.set(rec.id, rec);
    }
  }
  return [...best.values()].sort((a, b) => a.ts - b.ts);
}

// 当前应用行（消息 turn_end + 三本台账）。
const messageCache = new Map();
function messagesOf(sid) {
  if (!messageCache.has(sid)) {
    messageCache.set(sid, readJson(path.join(UD, 'messages', `${sid}.json`), []));
  }
  return messageCache.get(sid);
}
const ledgerCache = new Map();
function ledgerOf(file) {
  if (!ledgerCache.has(file)) ledgerCache.set(file, readJson(path.join(UD, file), []));
  return ledgerCache.get(file);
}
function targetRows(sid, day) {
  const rows = [];
  const msgs = messagesOf(sid);
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (m.kind !== 'turn_end' || !m.usage || m.usage.approx) continue;
      if ((m.engine || bySession.get(sid)?.engine) !== 'claude') continue;
      if (dayKey(m.createdAt) !== day) continue;
      rows.push({
        kind: 'message',
        ts: m.createdAt,
        turnId: m.turnId,
        obj: m,
        before: {
          input: m.usage.inputTokens || 0,
          output: m.usage.outputTokens || 0,
          cached: m.usage.cachedInputTokens || 0,
          calls: m.usage.apiCalls || 0,
        },
      });
    }
  }
  for (const file of LEDGERS) {
    const entries = ledgerOf(file);
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry.sessionId !== sid) continue;
      for (const row of entry.rows || []) {
        if ((row.engine || entry.engine) !== 'claude') continue;
        if (dayKey(row.ts) !== day) continue;
        const before = { input: row.input || 0, output: row.output || 0, cached: row.cached || 0, calls: row.calls || 0 };
        // calls-only 台账行（Claude workflow 成员请求数池）不是 token 账源：
        // 它没有 transcript 对应用量，不能被当成 token 目标行，否则会把后面的
        // 真实回合用量吸到这条只有 calls 的行上。
        if (before.input + before.output === 0) continue;
        rows.push({ kind: 'ledger', file, ts: row.ts, turnId: row.turnId, obj: row, before });
      }
    }
  }
  rows.sort((a, b) => a.ts - b.ts || (a.turnId ?? 0) - (b.turnId ?? 0));
  return rows;
}

const changes = [];
for (const plan of plans) {
  const records = truthRecords(plan.sid, plan.day);
  let rows = targetRows(plan.sid, plan.day);
  if (!rows.length) {
    console.error(`跳过无应用行：${plan.sid} ${plan.day}`);
    continue;
  }
  // transcript 里晚于最后一条应用 token 行的调用 = 该会话没有落 turn_end/台账的
  // 尾段（进程被杀/应用退出等）。不能把它硬塞进上一回合（会污染逐回合 t/s），
  // 追加一条无 turnId 的 checkpoint 台账行承接这段真实消耗。
  const lastTokenRowTs = rows[rows.length - 1].ts;
  const lateRawRecords = records.filter((r) => r.ts > lastTokenRowTs);
  if (lateRawRecords.length) {
    const ts = Math.max(lateRawRecords[lateRawRecords.length - 1].ts, lastTokenRowTs + 1);
    const synthetic = {
      kind: 'ledger',
      file: 'usage-checkpoint-ledger.json',
      synthetic: true,
      ts,
      turnId: undefined,
      obj: {
        ts,
        calls: 0,
        input: 0,
        output: 0,
        cached: 0,
        questions: 0,
        model: '',
        display: '',
        engine: 'claude',
        usageRepaired: true,
      },
      before: { input: 0, output: 0, cached: 0, calls: 0 },
    };
    rows = [...rows, synthetic].sort((a, b) => a.ts - b.ts);
  }
  const assigned = rows.map(() => ({ input: 0, output: 0, cached: 0, calls: 0, byModel: new Map() }));
  let cursor = 0;
  for (const rec of records) {
    while (cursor < rows.length - 1 && rec.ts > rows[cursor].ts) cursor++;
    const a = assigned[cursor];
    a.input += rec.input;
    a.output += rec.output;
    a.cached += rec.cached;
    a.calls += 1;
    const model = rec.model || '';
    const b = a.byModel.get(model) || { input: 0, output: 0, cached: 0, calls: 0 };
    b.input += rec.input;
    b.output += rec.output;
    b.cached += rec.cached;
    b.calls += 1;
    a.byModel.set(model, b);
  }
  const truthTotal = records.reduce((s, r) => s + r.input + r.output, 0);
  const assignedTotal = assigned.reduce((s, r) => s + r.input + r.output, 0);
  const firstRowTs = rows[0]?.ts ?? 0;
  const lastRowTs = rows[rows.length - 1]?.ts ?? 0;
  const earlyRecords = records.filter((r) => r.ts < firstRowTs).length;
  const lateRecords = records.filter((r) => r.ts > lastRowTs).length;
  const syntheticRows = rows.filter((r) => r.synthetic).length;
  if (assignedTotal !== truthTotal) {
    console.error(`跳过时序校验失败：${plan.sid} ${plan.day} assigned=${assignedTotal} truth=${truthTotal}`);
    continue;
  }
  // 只保留确实要改的行；calls-only 台账行（无 token、有 calls）不在 transcript 内，保持原样。
  const rowChanges = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const a = assigned[i];
    const byModel = [...a.byModel.entries()]
      .filter(([, v]) => v.input + v.output + v.cached > 0)
      .map(([model, v]) => ({
        model,
        inputTokens: v.input,
        outputTokens: v.output,
        ...(v.cached > 0 ? { cachedInputTokens: v.cached } : {}),
        ...(v.calls > 0 ? { calls: v.calls } : {}),
      }))
      .sort((x, y) => (x.model < y.model ? -1 : x.model > y.model ? 1 : 0));
    const next = { input: a.input, output: a.output, cached: a.cached, calls: a.calls };
    // calls-only 行：token 为零但原行带真实请求数，且 transcript 没有对应 token 记录
    // （Claude 的 workflow calls 池就是这种形态）——保留 calls，不凭空清零。
    if (row.kind === 'ledger' && next.input + next.output === 0 && row.before.input + row.before.output === 0) {
      next.calls = row.before.calls;
    }
    const changedFields = [];
    if (next.input !== row.before.input) changedFields.push('input');
    if (next.output !== row.before.output) changedFields.push('output');
    if (next.cached !== row.before.cached) changedFields.push('cached');
    if (next.calls !== row.before.calls) changedFields.push('calls');
    const currentByModel = row.kind === 'message' ? row.obj.usage?.byModel : row.obj.byModel;
    if (JSON.stringify(byModel) !== JSON.stringify(currentByModel || [])) changedFields.push('byModel');
    if (changedFields.length) rowChanges.push({ row, next, byModel, changedFields });
  }
  const nextTotal = assigned.reduce((s, r) => s + r.input + r.output, 0);
  if (nextTotal !== truthTotal) {
    console.error(`跳过写前校验失败：${plan.sid} ${plan.day}`);
    continue;
  }
  changes.push({ plan, records: records.length, truthTotal, rows: rows.length, rowChanges, earlyRecords, lateRecords, syntheticRows });
}

console.log(`逐回合修复 ${APPLY ? 'APPLY' : 'DRY-RUN'} · 计划 ${changes.length}/${plans.length}`);
for (const c of changes) {
  console.log(`${c.plan.day} ${c.plan.sid} ${bySession.get(c.plan.sid)?.title || ''} truth=${fmt(c.truthTotal)} records=${c.records} rows=${c.rows} early=${c.earlyRecords} late=${c.lateRecords} synthetic=${c.syntheticRows}`);
  for (const rc of c.rowChanges) {
    console.log(
      `  ${new Date(rc.row.ts).toISOString()} turn=${rc.row.turnId ?? '-'} ` +
      `${fmt(rc.row.before.input)}/${fmt(rc.row.before.output)} → ${fmt(rc.next.input)}/${fmt(rc.next.output)} ` +
      `calls=${rc.row.before.calls}→${rc.next.calls} models=${rc.byModel.map((m) => m.model).join(',') || '-'} fields=${rc.changedFields.join(',')}`,
    );
  }
}

if (!APPLY) {
  console.log('\ndry-run 结束；确认后加 --apply 写盘。');
  process.exit(0);
}
if (!changes.length) {
  console.log('无需修改。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(UD, 'usage-repair-backups', `perturn-${stamp}`);
fs.mkdirSync(backupDir, { recursive: true });
const touchedMessages = new Set(changes.map((c) => c.plan.sid));
const touchedLedgers = new Set(changes.flatMap((c) => c.rowChanges.filter((r) => r.row.kind === 'ledger').map((r) => r.row.file)));
for (const sid of touchedMessages) {
  const src = path.join(UD, 'messages', `${sid}.json`);
  if (fs.existsSync(src)) {
    const dst = path.join(backupDir, 'messages', `${sid}.json`);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}
for (const file of touchedLedgers) {
  const src = path.join(UD, file);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, file));
}
fs.writeFileSync(path.join(backupDir, 'CHANGES.json'), JSON.stringify(
  changes.map((c) => ({ sessionId: c.plan.sid, day: c.plan.day, truthTotal: c.truthTotal, rowChanges: c.rowChanges.length })),
  null,
  2,
));
console.log(`备份：${backupDir}`);

for (const c of changes) {
  for (const { row, next, byModel } of c.rowChanges) {
    if (row.kind === 'message') {
      const u = row.obj.usage;
      u.inputTokens = next.input;
      u.outputTokens = next.output;
      if (next.cached > 0) u.cachedInputTokens = next.cached; else delete u.cachedInputTokens;
      if (next.input + next.output > 0) u.totalTokens = next.input + next.output; else delete u.totalTokens;
      if (next.calls > 0) u.apiCalls = next.calls; else delete u.apiCalls;
      if (byModel.length) u.byModel = byModel; else delete u.byModel;
      // 关键：这是逐回合增量，读侧累计修复必须跳过。同时清掉旧累计留档，
      // 否则台账行差分会把已废弃的累计快照当基线。
      row.obj.usageRepaired = true;
      delete row.obj.usageCumulative;
    } else {
      const u = row.obj;
      u.input = next.input;
      u.output = next.output;
      u.cached = next.cached;
      if (next.calls > 0) u.calls = next.calls; else if (next.input + next.output === 0) u.calls = row.before.calls; else u.calls = 0;
      if (byModel.length) u.byModel = byModel; else delete u.byModel;
      if (byModel.length) {
        const top = [...byModel].sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))[0];
        if (top) { u.model = top.model; u.display = top.model; }
      }
      u.usageRepaired = true;
    }
    if (row.synthetic) {
      const entries = ledgerOf('usage-checkpoint-ledger.json');
      let entry = entries.find((e) => e.sessionId === c.plan.sid);
      if (!entry) { entry = { sessionId: c.plan.sid, engine: 'claude', rows: [] }; entries.push(entry); }
      if (!entry.rows.some((r) => r.ts === row.obj.ts && r.input === row.obj.input && r.output === row.obj.output)) entry.rows.push(row.obj);
      entry.rows.sort((a, b) => a.ts - b.ts);
      touchedLedgers.add('usage-checkpoint-ledger.json');
    }
  }
}
for (const sid of touchedMessages) writeJsonAtomic(path.join(UD, 'messages', `${sid}.json`), messagesOf(sid));
for (const file of touchedLedgers) writeJsonAtomic(path.join(UD, file), ledgerOf(file));
console.log('已写回逐回合修复结果。');
