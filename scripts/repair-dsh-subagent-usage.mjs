#!/usr/bin/env node
/**
 * 一次性修复 DSH 子代理用量漏计（2026-10-18）；普通子代理 + 未落账 workflow 成员组。
 *
 * 背景：DSH 子代理运行在独立子会话，父会话 `assistant/message.usage` 不包含
 * 子代理消耗。旧版 DshAdapter 只在子代理卡上显示 `session/projections(childId)`
 * 的 `tokenUsage`，没有把它计入 `turnUsage` / `backgroundUsage`，于是用量统计
 * 整笔漏掉普通子代理。
 *
 * 本脚本：
 *   1. 从 sessions.json + 日志找到每个 CyberSlots 会话对应的 DSH 父会话；
 *   2. 解析父会话的 `subagent/catalog` / `tool-workflow/agent-start`，找出子会话；
 *   3. 逐子会话按本地日、按模型汇总 `assistant/message.usage`；
 *   4. 与应用侧 turn_end + 三本台账对账；优先补“普通子代理”累计量；
 *      若缺口还能精确匹配某个完整 workflow run 组（run 中途崩溃、enrichWorkflowUsage
 *      没来得及落账），则补该组；无法精确匹配的缺口一律跳过待人工复核；
 *   5. 以无 turnId 的 checkpoint 台账行写入（usageStats 已认可的背景冲账形态）。
 *
 * 安全：
 *   - 默认 dry-run，只打印将写入的行；
 *   - `--apply` 才写；写前备份 usage-checkpoint-ledger.json；
 *   - 行内容确定性可重跑：同一行已存在则跳过；
 *   - 不修改 messages/*.json，不回填不相关引擎。
 *
 * 用法：
 *   node scripts/repair-dsh-subagent-usage.mjs                 # dry-run
 *   node scripts/repair-dsh-subagent-usage.mjs --apply         # 写盘
 *   node scripts/repair-dsh-subagent-usage.mjs --apply
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = process.env.HOME || os.homedir();
const USER_DATA = process.env.CYBER_SLOTS_USER_DATA || path.join(HOME, '.config', 'CyberSlots');
const DSH_SESSIONS_ROOT = path.join(HOME, '.dsh', 'sessions');
const LEDGER_FILE = path.join(USER_DATA, 'usage-checkpoint-ledger.json');
const MESSAGES_DIR = path.join(USER_DATA, 'messages');
const SESSIONS_FILE = path.join(USER_DATA, 'sessions.json');
const LOGS_DIR = path.join(USER_DATA, 'logs');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const DAY = argValue('--day');
if (DAY) die('--day 暂不支持：本脚本按会话级累计缺口对账，全量运行幂等，请直接 --apply。');
const TOLERANCE = 1024;
const VERBOSE = argv.includes('--verbose');
const DUMP_ROWS = argv.includes('--dump-rows');

function argValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function die(msg) {
  console.error(`错误：${msg}`);
  process.exit(1);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayStart(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function fmt(n) {
  return Math.round(n).toLocaleString('en-US');
}

function walkFiles(dir, out = [], depth = 0) {
  if (depth > 8) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out, depth + 1);
    else out.push(p);
  }
  return out;
}

/** DSH 会话 id → session.v4.jsonl.zstd 路径。 */
const dshFileById = new Map();
for (const wd of fs.readdirSync(DSH_SESSIONS_ROOT)) {
  const wdPath = path.join(DSH_SESSIONS_ROOT, wd);
  let children;
  try {
    children = fs.readdirSync(wdPath, { withFileTypes: true });
  } catch {
    continue;
  }
  for (const ent of children) {
    if (!ent.isDirectory()) continue;
    const file = path.join(wdPath, ent.name, 'session.v4.jsonl.zstd');
    if (fs.existsSync(file)) dshFileById.set(ent.name, file);
  }
}

/** app session → (engine → engineSessionIds)。 */
const engineIdsByApp = new Map();
function addEngineId(appId, engine, engineSessionId) {
  if (!appId || !engine || !engineSessionId) return;
  const key = `${appId}|${engine}`;
  if (!engineIdsByApp.has(key)) engineIdsByApp.set(key, new Set());
  engineIdsByApp.get(key).add(engineSessionId);
}
const sessions = readJson(SESSIONS_FILE, []);
if (!Array.isArray(sessions)) die('sessions.json 不是数组');
for (const s of sessions) addEngineId(s.id, s.engine, s.engineSessionId);
for (const logName of fs.existsSync(LOGS_DIR) ? fs.readdirSync(LOGS_DIR) : []) {
  if (!/^main-.*\.jsonl$/.test(logName)) continue;
  const file = path.join(LOGS_DIR, logName);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const d = obj.data || {};
    addEngineId(d.sessionId, d.engine, d.engineSessionId);
  }
}

const parsedSessionCache = new Map();
function parseDshSession(sessionId) {
  if (parsedSessionCache.has(sessionId)) return parsedSessionCache.get(sessionId);
  const file = dshFileById.get(sessionId);
  if (!file) {
    parsedSessionCache.set(sessionId, null);
    return null;
  }
  let text;
  try {
    text = execFileSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  } catch (err) {
    console.warn(`警告：解压失败 ${file}: ${err.message}`);
    parsedSessionCache.set(sessionId, null);
    return null;
  }
  const result = {
    sessionId,
    file,
    own: { input: 0, output: 0, cached: 0, calls: 0 },
    children: new Set(),
    workflowChildren: new Set(),
    workflowRunByChild: new Map(),
    workflowRuns: new Map(),
    usageByDay: new Map(),
    firstTime: Infinity,
    lastTime: -Infinity,
  };
  const seenAssistant = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const time = typeof ev.time === 'number' ? ev.time : typeof ev.seq === 'number' ? undefined : undefined;
    if (typeof ev.time === 'number') {
      result.firstTime = Math.min(result.firstTime, ev.time);
      result.lastTime = Math.max(result.lastTime, ev.time);
    }
    if (ev.type === 'assistant/message') {
      const u = ev.data?.usage;
      if (!u) continue;
      const mid = ev.data?.message?.id || ev.seq;
      if (mid !== undefined && seenAssistant.has(mid)) continue;
      if (mid !== undefined) seenAssistant.add(mid);
      const model = modelOfMessage(ev.data?.message) || 'unknown';
      const input = (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0);
      const cached = u.cacheReadTokens || 0;
      const output = u.outputTokens || 0;
      if (!input && !cached && !output) continue;
      result.own.input += input;
      result.own.output += output;
      result.own.cached += cached;
      result.own.calls += 1;
      const day = localDay(ev.time || Date.now());
      const bucket = result.usageByDay.get(day) || { input: 0, output: 0, cached: 0, calls: 0, lastTime: 0, byModel: new Map() };
      bucket.input += input;
      bucket.output += output;
      bucket.cached += cached;
      bucket.calls += 1;
      bucket.lastTime = Math.max(bucket.lastTime, ev.time || Date.now());
      const seg = bucket.byModel.get(model) || { input: 0, output: 0, cached: 0, calls: 0 };
      seg.input += input;
      seg.output += output;
      seg.cached += cached;
      seg.calls += 1;
      bucket.byModel.set(model, seg);
      result.usageByDay.set(day, bucket);
      continue;
    }
    if (ev.type === 'subagent/catalog') {
      const childId = ev.data?.childId;
      if (childId) result.children.add(childId);
      continue;
    }
    if (ev.type === 'tool-workflow/run-start') {
      const runId = ev.data?.runId;
      if (runId) result.workflowRuns.set(runId, { runId, name: ev.data?.name, time: ev.time, members: [] });
      continue;
    }
    if (ev.type === 'tool-workflow/agent-start') {
      const childId = ev.data?.childId;
      const runId = ev.data?.runId;
      if (childId) {
        result.children.add(childId);
        result.workflowChildren.add(childId);
        if (runId) {
          result.workflowRunByChild.set(childId, runId);
          const run = result.workflowRuns.get(runId) || { runId, name: undefined, time: ev.time, members: [] };
          if (!run.members.includes(childId)) run.members.push(childId);
          result.workflowRuns.set(runId, run);
        }
      }
    }
  }
  parsedSessionCache.set(sessionId, result);
  return result;
}

function modelOfMessage(message) {
  const source = message?.source;
  if (source && typeof source === 'object') {
    const provider = typeof source.provider === 'string' ? source.provider : '';
    const model = typeof source.model === 'string' ? source.model : '';
    if (provider && model) return `${provider}/${model}`;
    if (model) return model;
  }
  return undefined;
}

/** parent + 所有子会话（递归）的自身消耗。 */
function nativeTotal(parentId, seen = new Set()) {
  if (seen.has(parentId)) return { total: 0, own: 0, children: [] };
  seen.add(parentId);
  const parsed = parseDshSession(parentId);
  if (!parsed) return { total: 0, own: 0, children: [] };
  let total = parsed.own.input + parsed.own.output;
  const own = total;
  const children = [];
  for (const childId of parsed.children) {
    const isWorkflow = parsed.workflowChildren.has(childId);
    const child = nativeTotal(childId, seen);
    total += child.total;
    children.push({ childId, workflow: isWorkflow, total: child.total });
  }
  return { total, own, children };
}

/** 父会话下所有**非 workflow 成员**子代理（含其后代）的自耗。
 *  用独立 seen，绝不复用 nativeTotal 的见访集合（否则先算 plain 会把
 *  nativeTotal 的递归全部挡掉，native 总量退回父会话自身）。 */
function plainTotalFrom(parentId, seen = new Set()) {
  const parsed = parseDshSession(parentId);
  if (!parsed) return 0;
  let total = 0;
  for (const childId of parsed.children) {
    if (parsed.workflowChildren.has(childId)) continue;
    if (seen.has(childId)) continue;
    seen.add(childId);
    const child = parseDshSession(childId);
    if (!child) continue;
    total += child.own.input + child.own.output;
    // 普通子代理里再派生的子代理也未被旧路径计入；递归补齐。
    total += plainTotalFrom(childId, seen);
  }
  return total;
}

// 应用侧行：messages + 三本台账。只取 engine===dsh。
function appTotalForSession(appId) {
  let input = 0;
  let output = 0;
  const msgFile = path.join(MESSAGES_DIR, `${appId}.json`);
  const msgs = readJson(msgFile, []);
  const appSession = sessions.find((s) => s.id === appId);
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (m.kind !== 'turn_end' || !m.usage || m.usage.approx) continue;
      const eng = m.engine || appSession?.engine;
      if (eng !== 'dsh') continue;
      input += m.usage.inputTokens || 0;
      output += m.usage.outputTokens || 0;
    }
  }
  for (const ledgerName of ['usage-checkpoint-ledger.json', 'usage-rollback-ledger.json', 'usage-ledger.json']) {
    const entries = readJson(path.join(USER_DATA, ledgerName), []);
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry.sessionId !== appId) continue;
      for (const row of entry.rows || []) {
        const eng = row.engine || entry.engine;
        if (eng !== 'dsh') continue;
        input += row.input || 0;
        output += row.output || 0;
      }
    }
  }
  return { input, output, total: input + output };
}

function rowIdentity(row) {
  return `${row.ts}|${row.input}|${row.output}|${row.cached}|${row.model}|${row.calls}`;
}

const ledger = readJson(LEDGER_FILE, []);
if (!Array.isArray(ledger)) die('usage-checkpoint-ledger.json 不是数组');
const existingRows = new Set();
for (const entry of ledger) {
  for (const row of entry.rows || []) existingRows.add(`${entry.sessionId}|${rowIdentity(row)}`);
}

const repairRowsBySession = new Map();
const report = [];
const usedTs = new Set();
for (const s of sessions) {
  if (s.engine !== 'dsh') continue;
  const ids = [...(engineIdsByApp.get(`${s.id}|dsh`) || new Set([s.engineSessionId].filter(Boolean)))];
  if (!ids.length) continue;
  // 运行中的会话有在途 usage：此刻的“缺失”很可能下一秒就会由正式 turn_end 落盘，
  // 绝不能补；本次只修已 closed 的历史会话。
  if (s.status !== 'closed') {
    if (VERBOSE) console.error(`[skip] ${s.id} ${s.title}: status=${s.status}`);
    continue;
  }

  const native = {
    total: 0,
    plain: 0,
    parentOwn: 0,
    parents: [],
  };
  // 两个见访集：总量去重与普通子代理补账互不干扰。
  const seenTotal = new Set();
  const seenPlain = new Set();
  for (const id of ids) {
    if (seenTotal.has(id)) continue;
    const parsed = parseDshSession(id);
    if (!parsed) continue;
    native.total += nativeTotal(id, seenTotal).total;
    native.plain += plainTotalFrom(id, seenPlain);
    native.parentOwn += parsed.own.input + parsed.own.output;
    native.parents.push(id);
  }
  if (!native.parents.length) {
    if (VERBOSE) console.error(`[skip] ${s.id} ${s.title}: 未找到可解析的 DSH 父会话 ${ids.join(',')}`);
    continue;
  }
  const app = appTotalForSession(s.id);
  const missing = native.total - app.total;
  if (VERBOSE) {
    console.error(`[calc] ${s.id} ${s.title}: app=${fmt(app.total)} native=${fmt(native.total)} parentOwn=${fmt(native.parentOwn)} plain=${fmt(native.plain)} missing=${fmt(missing)} parents=${native.parents.join(',')}`);
  }
  if (missing <= TOLERANCE) continue;

  // 收集所有子代理的日/模型桶，并按“普通子代理 / 单个 workflow run”分组。
  // 旧代码里 workflow 成员本应由 enrichWorkflowUsage 入账；但真机存在 run 中途
  // 崩溃导致整组成员用量未落台账（f78dd6c9 的 ctxmenu-review-v2 = 5,504,581）。
  // 这里仅在“缺失量精确等于某组子会话用量”时才补该组，绝不按差额拍脑袋加数。
  const plainRows = [];
  const plainSeen = new Set();
  const workflowGroups = new Map();
  for (const parentId of native.parents) {
    const parsed = parseDshSession(parentId);
    if (!parsed) continue;
    for (const childId of parsed.children) {
      const runId = parsed.workflowRunByChild.get(childId);
      if (!runId) {
        collectPlainRows(childId, plainSeen, plainRows, s);
        continue;
      }
      let group = workflowGroups.get(runId);
      if (!group) {
        const run = parsed.workflowRuns.get(runId);
        group = { key: runId, name: run?.name || runId, rows: [], total: 0, seen: new Set() };
        workflowGroups.set(runId, group);
      }
      const before = group.rows.length;
      collectPlainRows(childId, group.seen, group.rows, s);
      group.total += group.rows.slice(before).reduce((a, r) => a + r.input + r.output, 0);
    }
  }
  const plainTotal = plainRows.reduce((a, r) => a + r.input + r.output, 0);
  const allWorkflowGroups = [...workflowGroups.values()].filter((g) => g.total > TOLERANCE);

  let emit = [];
  let selectedGroups = [];
  if (plainTotal > TOLERANCE && missing <= plainTotal + TOLERANCE) {
    // 常见形态：缺失量正好等于普通子代理总量（可能略少，说明已手工补过一部分）。
    let remaining = missing;
    for (const r of plainRows.sort((a, b) => a.ts - b.ts)) {
      if (remaining <= TOLERANCE) break;
      if (r.input + r.output <= remaining + TOLERANCE) {
        emit.push(r);
        remaining -= r.input + r.output;
      } else {
        emit.push(scaleRow(r, remaining / (r.input + r.output)));
        remaining = 0;
      }
    }
  } else if (missing > TOLERANCE) {
    // 普通子代理不足时，尝试用完整 workflow run 组精确补差（单组/两组/三组）。
    let remaining = missing - Math.min(plainTotal, missing);
    if (plainTotal > TOLERANCE) {
      // 已包含普通那部分时，先全部收下，再从 workflow 组里找剩余。
      emit.push(...plainRows);
    }
    selectedGroups = findGroupSubset(allWorkflowGroups, remaining) || [];
    if (!selectedGroups.length && Math.abs((plainTotal || 0) + allWorkflowGroups.reduce((a, g) => a + g.total, 0) - missing) > TOLERANCE) {
      report.push({
        sessionId: s.id,
        title: s.title,
        app: app.total,
        native: native.total,
        missing,
        plain: plainTotal,
        groups: allWorkflowGroups.map((g) => ({ name: g.name, total: g.total })),
        action: 'skip-needs-review',
      });
      continue;
    }
    for (const group of selectedGroups) emit.push(...group.rows);
  }

  // 只保留目标日期（若指定）；否则保留全部日期。
  const filtered = DAY ? emit.filter((r) => localDay(r.ts) === DAY) : emit;
  // 重新核对选中行总量与缺失量；任何偏差都不写盘（宁可留下待复核）。
  const emitTotal = filtered.reduce((a, r) => a + r.input + r.output, 0);
  if (missing > TOLERANCE && Math.abs(emitTotal - missing) > Math.max(TOLERANCE, missing * 0.001)) {
    report.push({
      sessionId: s.id,
      title: s.title,
      app: app.total,
      native: native.total,
      missing,
      plain: plainTotal,
      selected: selectedGroups.map((g) => ({ name: g.name, total: g.total })),
      emitTotal,
      action: 'skip-needs-review',
    });
    continue;
  }
  const added = [];
  for (const row of filtered.sort((a, b) => a.ts - b.ts)) {
    const idKey = `${s.id}|${rowIdentity(row)}`;
    if (existingRows.has(idKey)) continue;
    let ts = row.ts;
    while (usedTs.has(ts)) ts += 1;
    usedTs.add(ts);
    existingRows.add(`${s.id}|${rowIdentity({ ...row, ts })}`);
    added.push({ ...row, ts });
  }
  if (added.length) repairRowsBySession.set(s.id, { engine: 'dsh', sessionId: s.id, rows: added });
  report.push({
    sessionId: s.id,
    title: s.title,
    app: app.total,
    native: native.total,
    parentOwn: native.parentOwn,
    missing,
    plain: plainTotal,
    selected: selectedGroups.map((g) => ({ name: g.name, total: g.total })),
    toAdd: added.reduce((a, r) => a + r.input + r.output, 0),
    rows: added.length,
    action: added.length ? 'repair' : 'already-repaired',
  });
}

function scaleRow(row, ratio) {
  return {
    ...row,
    input: Math.max(0, Math.round(row.input * ratio)),
    output: Math.max(0, Math.round(row.output * ratio)),
    cached: Math.max(0, Math.round(row.cached * ratio)),
    byModel: (row.byModel || []).map((m) => ({
      ...m,
      inputTokens: Math.max(0, Math.round(m.inputTokens * ratio)),
      outputTokens: Math.max(0, Math.round(m.outputTokens * ratio)),
      cachedInputTokens: Math.max(0, Math.round((m.cachedInputTokens || 0) * ratio)),
    })),
  };
}

/** 在 workflow 组里找总用量恰好等于 target 的组合（单组/两组/三组/小规模 DFS）。 */
function findGroupSubset(groups, target) {
  if (target <= TOLERANCE) return [];
  const sorted = [...groups].sort((a, b) => b.total - a.total);
  for (const g of sorted) if (Math.abs(g.total - target) <= TOLERANCE) return [g];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (Math.abs(sorted[i].total + sorted[j].total - target) <= TOLERANCE) return [sorted[i], sorted[j]];
    }
  }
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      for (let k = j + 1; k < sorted.length; k++) {
        if (Math.abs(sorted[i].total + sorted[j].total + sorted[k].total - target) <= TOLERANCE) {
          return [sorted[i], sorted[j], sorted[k]];
        }
      }
    }
  }
  // 组数超出三组时才走回溯；节点上限防病态组合爆炸。
  const suffix = new Array(sorted.length + 1).fill(0);
  for (let i = sorted.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + sorted[i].total;
  const chosen = [];
  let nodes = 0;
  const dfs = (idx, remain) => {
    if (Math.abs(remain) <= TOLERANCE) return true;
    if (idx >= sorted.length || remain < -TOLERANCE || nodes++ > 20000) return false;
    if (suffix[idx] < remain - TOLERANCE) return false;
    chosen.push(sorted[idx]);
    if (dfs(idx + 1, remain - sorted[idx].total)) return true;
    chosen.pop();
    return dfs(idx + 1, remain);
  };
  return dfs(0, target) ? [...chosen] : null;
}

function collectPlainRows(childId, seenChildren, out, appSession) {
  if (seenChildren.has(childId)) return;
  seenChildren.add(childId);
  const parsed = parseDshSession(childId);
  if (!parsed) return;
  for (const [day, bucket] of parsed.usageByDay) {
    const byModel = [...bucket.byModel.entries()]
      .map(([model, v]) => ({
        model,
        inputTokens: v.input,
        outputTokens: v.output,
        ...(v.cached ? { cachedInputTokens: v.cached } : {}),
        ...(v.calls ? { calls: v.calls } : {}),
      }))
      .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
    const main = byModel.reduce((best, m) => (m.inputTokens + m.outputTokens > (best?.inputTokens || 0) + (best?.outputTokens || 0) ? m : best), undefined);
    out.push({
      ts: Math.min(bucket.lastTime || dayStart(day) + 12 * 3600_000, dayStart(day) + 24 * 3600_000 - 1),
      calls: bucket.calls,
      input: bucket.input,
      output: bucket.output,
      cached: bucket.cached,
      questions: 0,
      model: main?.model || appSession.modelId || '',
      display: main?.model || appSession.modelId || '',
      engine: 'dsh',
      ...(byModel.length ? { byModel } : {}),
    });
  }
  for (const child of parsed.children) collectPlainRows(child, seenChildren, out, appSession);
}

report.sort((a, b) => b.missing - a.missing);
console.log(`DSH 普通子代理用量修复 ${APPLY ? 'APPLY' : 'DRY-RUN'}${DAY ? ` · day=${DAY}` : ''}`);
console.log(`userData: ${USER_DATA}`);
console.log('');
let totalMissing = 0;
let totalAdd = 0;
for (const r of report) {
  totalMissing += Math.max(0, r.missing || 0);
  totalAdd += r.toAdd || 0;
  console.log(
    [
      r.action.padEnd(16),
      r.sessionId,
      `app=${fmt(r.app)}`,
      `native=${fmt(r.native)}`,
      `missing=${fmt(r.missing)}`,
      `plain=${fmt(r.plain || 0)}`,
      `add=${fmt(r.toAdd || 0)}`,
      `rows=${r.rows || 0}`,
      r.title ? `· ${r.title}` : '',
    ].join(' '),
  );
}
console.log('');
console.log(`合计缺口 ${fmt(totalMissing)}；计划补 ${fmt(totalAdd)}；会话 ${report.filter((r) => r.action === 'repair').length} 个。`);
if (DUMP_ROWS) {
  for (const [sessionId, value] of repairRowsBySession) {
    console.log(`\n--- ${sessionId} ---`);
    for (const row of value.rows) console.log(JSON.stringify(row));
  }
}
if (!APPLY) {
  console.log('dry-run 结束；加 --apply 写盘。');
  process.exit(0);
}

if (repairRowsBySession.size === 0) {
  console.log('没有需要写入的行。');
  process.exit(0);
}

const backup = `${LEDGER_FILE}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
if (fs.existsSync(LEDGER_FILE)) {
  fs.copyFileSync(LEDGER_FILE, backup);
  console.log(`已备份：${backup}`);
}
for (const [sessionId, value] of repairRowsBySession) {
  const idx = ledger.findIndex((e) => e.sessionId === sessionId);
  if (idx >= 0) {
    ledger[idx].rows = [...(ledger[idx].rows || []), ...value.rows].sort((a, b) => a.ts - b.ts);
    ledger[idx].engine = ledger[idx].engine || 'dsh';
  } else {
    ledger.push(value);
  }
}
fs.writeFileSync(LEDGER_FILE, JSON.stringify(ledger));
console.log(`已写入：${LEDGER_FILE}`);
console.log('注意：运行中的 CyberSlots 会在下一次打开用量页时重新读台账；如果它随后又写台账，请重启后复查。');
