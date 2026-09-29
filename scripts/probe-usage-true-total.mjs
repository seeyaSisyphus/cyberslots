/**
 * 探针：用量统计的**真实值**与 App 现口径的偏差拆解（只读，不写任何文件）。
 *
 * 两个已知偏差源：
 *   ① claude 历史行的**进程累计快照**口径（见 `claude/cumulativeUsageRepair`）；
 *   ② fork / 换引擎复制历史行导致的**跨会话重复计数**（用户裁决 2026-09-24：
 *      「fork 会话，原会话的 token 消耗不计入新对话，不然会重复」）。
 *
 * 本探针把全部来源（活会话消息行 + 回退/检查点/删除/直连台账）汇成一条流，
 * 按 App 既有口径（同会话同 turnId 去重）与「同一批 API 调用全局指纹去重」
 * 分别求和，输出逐日与各窗口对照。
 *
 * 用法：node scripts/probe-usage-true-total.mjs [截止日 YYYY-MM-DD]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const UD = join(process.env.APPDATA, 'CyberSlots');
const MSG = join(UD, 'messages');
const endArg = process.argv[2];
const fmt = (n) => Math.round(n).toLocaleString('en-US');

const { build } = await import('esbuild');
const out = await build({
  entryPoints: ['src/main/engine/claude/cumulativeUsageRepair.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
  external: ['@shared/types'],
  alias: { '@shared': join(process.cwd(), 'src/shared') },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
const read = (f) => {
  try {
    const v = JSON.parse(readFileSync(join(UD, f), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const sessions = read('sessions.json');
const live = new Set(sessions.map((s) => s.id));
const createdAtOf = new Map(sessions.map((s) => [s.id, s.createdAt]));
/** 与 App 同一判据（`@shared/usageSummary.isInheritedTurnEnd`）：fork/换引擎继承行
 *  已由 `extractUsageRows` 过滤，探针必须同口径，否则「App 现口径」是陈旧值。 */
const inherited = (sid, ts) => {
  const c = createdAtOf.get(sid);
  return c !== undefined && Number.isFinite(c) && ts < c;
};

const appRows = [];
/** 存活会话**自有**行指纹（与 App 的 `liveRowFp` 同判据）。 */
const liveFp = new Set();
/** 内容身份闸（与 App 的 `seenContent` 同判据）：同一批调用的副本只计一次。 */
const seenContent = new Set();
const rowFp = (r) => `${r.ts}|${r.turnId ?? ''}|${r.input}|${r.output}|${r.cached}`;
const isDup = (v) => (seenContent.has(rowFp(v)) ? true : (seenContent.add(rowFp(v)), false));
const trueRows = [];
const claimedTurn = new Set();
const seenFp = new Set();
const push = (sid, ts, turnId, i, o, c) => {
  const v = i + o;
  appRows.push({ ts, v });
  if (turnId !== undefined) {
    const tk = `${sid}:turn:${turnId}`;
    if (claimedTurn.has(tk)) return;
    claimedTurn.add(tk);
  }
  // 指纹 = 落盘毫秒 + 回合号 + 三桶：两条独立回合撞同一毫秒的概率可忽略，
  // 故指纹相同即「同一次 API 调用的副本」（fork 复制 / 删除台账沉淀）。
  const fp = `${ts}|${turnId}|${i}|${o}|${c}`;
  if (seenFp.has(fp)) return;
  seenFp.add(fp);
  trueRows.push({ ts, v });
};

for (const f of readdirSync(MSG).filter((x) => x.endsWith('.json') && !x.includes('.journal') && !x.includes('.undo-bak'))) {
  const sid = f.slice(0, -5);
  if (!live.has(sid)) continue;
  let msgs;
  try {
    msgs = JSON.parse(readFileSync(join(MSG, f), 'utf8'));
  } catch {
    continue;
  }
  if (!Array.isArray(msgs)) continue;
  for (const m of mod.repairCumulativeClaudeUsage(msgs, createdAtOf.get(sid))) {
    if (m?.kind !== 'turn_end' || !m.usage || m.usage.approx) continue;
    if (inherited(sid, m.createdAt)) continue; // 继承行不入账（与 App 同判据）
    const c = m.usage.cachedInputTokens ?? 0;
    const r = m.usage.inputTokens ?? 0;
    const v = { ts: m.createdAt, turnId: m.turnId, input: c > r ? r + c : r, output: m.usage.outputTokens ?? 0, cached: c };
    liveFp.add(rowFp(v));
    seenContent.add(rowFp(v));
    push(sid, v.ts, v.turnId, v.input, v.output, v.cached);
  }
}
for (const [label, arr] of [
  ['rb', read('usage-rollback-ledger.json')],
  ['del', read('usage-ledger.json')],
  ['ck', read('usage-checkpoint-ledger.json')],
]) {
  for (const e of arr) {
    // 已删会话的沉淀：App 在删除路径传 `deletedMeta.createdAt` 过滤继承行；
    // 会话已删则取不到 createdAt（退回旧口径，如实声明）。
    const delCreatedAt = createdAtOf.get(e.sessionId);
    const rows0 = (e.rows ?? []).filter((r) => !(delCreatedAt !== undefined && r.ts < delCreatedAt));
    const chain =
      label === 'del'
        ? rows0.filter((r) => r.byModel?.length && r.turnId !== undefined).map((r) => mod.cumulativeRowView(r.turnId, r.input, r.output, r.byModel))
        : [];
    for (const r of mod.diffLedgerRows(rows0, chain)) {
      const v = { ts: r.ts, turnId: r.turnId, input: r.input ?? 0, output: r.output ?? 0, cached: r.cached ?? 0 };
      if (isDup(v)) continue; // 副本对账（与 App 同判据）
      push(e.sessionId, v.ts, v.turnId, v.input, v.output, v.cached);
    }
  }
}
for (const e of read('usage-direct-ledger.json')) for (const r of e.rows ?? []) push(e.sessionId, r.ts, r.turnId, r.input ?? 0, r.output ?? 0, r.cached ?? 0);

const dayKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const byDay = (rows) => {
  const m = new Map();
  for (const r of rows) m.set(dayKey(r.ts), (m.get(dayKey(r.ts)) ?? 0) + r.v);
  return m;
};
const appDay = byDay(appRows);
const trueDay = byDay(trueRows);
const end = endArg ? new Date(...endArg.split('-').map((v, i) => (i === 1 ? Number(v) - 1 : Number(v))), 23, 59, 59, 999).getTime() : Date.now();
const windowSum = (map, days) => {
  let s = 0;
  for (let k = 0; k < days; k++) s += map.get(dayKey(end - k * 86_400_000)) ?? 0;
  return s;
};

console.log(`\n══ 用量统计：App 现口径 vs 真实值（截至 ${dayKey(end)}）══\n`);
console.log('  窗口        App 现口径            真实值          重复率');
for (const [label, days] of [['今日', 1], ['近7天', 7], ['近14天', 14], ['近30天', 30]]) {
  const a = windowSum(appDay, days);
  const b = windowSum(trueDay, days);
  console.log(`  ${label.padEnd(8)} ${fmt(a).padStart(18)} ${fmt(b).padStart(18)} ${a > 0 ? (((a - b) / a) * 100).toFixed(0) + '%' : '—'}`);
}
const allA = appRows.reduce((x, r) => x + r.v, 0);
const allB = trueRows.reduce((x, r) => x + r.v, 0);
console.log(`  ${'全部'.padEnd(8)} ${fmt(allA).padStart(18)} ${fmt(allB).padStart(18)} ${(((allA - allB) / allA) * 100).toFixed(0)}%`);
console.log('\n逐日（近 16 天）');
console.log('  日期         App 现口径            真实值          重复率');
for (let k = 0; k < 16; k++) {
  const key = dayKey(end - k * 86_400_000);
  const a = appDay.get(key) ?? 0;
  const b = trueDay.get(key) ?? 0;
  if (a === 0 && b === 0) continue;
  console.log(`  ${key}  ${fmt(a).padStart(18)} ${fmt(b).padStart(18)} ${a > 0 ? (((a - b) / a) * 100).toFixed(0) + '%' : '—'}`);
}
