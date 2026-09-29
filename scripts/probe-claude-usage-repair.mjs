/**
 * 探针：claude **历史累计口径用量行**的修复校验（只读，不写任何文件）。
 *
 * 背景：`result.modelUsage` 是进程累计快照，修复前的适配器把它当逐回合值落进
 * `turn_end.usage`（见 `src/main/engine/claude/cumulativeUsageRepair`）。本探针用
 * 真实 userData 数据打印修复前后的两个用户可见面（消息行 / 台账行），并跑
 * **独立不变量**：单次 API 调用的上行 = 当次请求上下文 ≤ 模型窗口。
 *
 * 用法：node scripts/probe-claude-usage-repair.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const UD = join(process.env.APPDATA, 'CyberSlots');
const MSG = join(UD, 'messages');
const WINDOW = 1_048_576;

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
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const read = (f) => {
  try {
    const v = JSON.parse(readFileSync(join(UD, f), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const ledgers = [read('usage-rollback-ledger.json'), read('usage-checkpoint-ledger.json'), read('usage-ledger.json')];

let msgBefore = 0;
let msgAfter = 0;
let ledgerBefore = 0;
let ledgerAfter = 0;
let peakBefore = 0;
let peakAfter = 0;
let violBefore = 0;
let violAfter = 0;

for (const f of readdirSync(MSG).filter((x) => x.endsWith('.json') && !x.includes('.journal') && !x.includes('.undo-bak'))) {
  const sid = f.slice(0, -5);
  let msgs;
  try {
    msgs = JSON.parse(readFileSync(join(MSG, f), 'utf8'));
  } catch {
    continue;
  }
  if (!Array.isArray(msgs)) continue;
  const cum = msgs.filter((m) => m?.kind === 'turn_end' && m.engine === 'claude' && m.usage?.byModel?.length);
  if (!cum.length) continue;
  const fixed = mod.repairCumulativeClaudeUsage(msgs);
  const rowsOf = (arr) => arr.filter((m) => m?.kind === 'turn_end' && m.engine === 'claude' && m.usage?.byModel?.length);
  const sum = (arr) => arr.reduce((a, m) => a + (m.usage?.inputTokens ?? 0), 0);
  const perCall = (m) => (m.usage?.inputTokens ?? 0) / Math.max(1, m.usage?.apiCalls ?? 1);
  msgBefore += sum(cum);
  msgAfter += sum(rowsOf(fixed));
  for (const m of cum) {
    peakBefore = Math.max(peakBefore, perCall(m));
    if (perCall(m) > WINDOW * 2) violBefore++;
  }
  for (const m of rowsOf(fixed)) {
    peakAfter = Math.max(peakAfter, perCall(m));
    if (perCall(m) > WINDOW * 2) violAfter++;
  }
  // 台账行（跨台账同 turnId 只计一次，与 usageStats 的 accumUnique 同口径）
  const turnIds = new Set(msgs.filter((m) => m?.kind === 'turn_end').map((m) => m.turnId));
  const claimed = new Set();
  const live = [];
  for (const arr of ledgers) {
    for (const e of arr) {
      if (e.engine !== 'claude' || e.sessionId !== sid) continue;
      for (const r of e.rows ?? []) {
        if (!r.byModel?.length || turnIds.has(r.turnId) || claimed.has(r.turnId)) continue;
        claimed.add(r.turnId);
        live.push(r);
      }
    }
  }
  if (!live.length) continue;
  const baselines = mod.baselineSnapshots(fixed);
  const chain = [...baselines];
  for (const r of live) if (r.turnId !== undefined) chain.push(mod.cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
  const repaired = mod.diffLedgerRows(live, chain);
  ledgerBefore += live.reduce((a, r) => a + r.input, 0);
  ledgerAfter += repaired.reduce((a, r) => a + r.input, 0);
}

console.log('消息行（turn_end 求和）   :', fmt(msgBefore).padStart(16), '→', fmt(msgAfter).padStart(16));
console.log('台账行（未覆盖的检查点/回退）:', fmt(ledgerBefore).padStart(16), '→', fmt(ledgerAfter).padStart(16));
console.log('用户可见合计              :', fmt(msgBefore + ledgerBefore).padStart(16), '→', fmt(msgAfter + ledgerAfter).padStart(16));
console.log('');
console.log(`单次调用上行峰值           : ${fmt(peakBefore)} → ${fmt(peakAfter)}  (窗口 ${fmt(WINDOW)}，容差 2×)`);
console.log(`超窗行数（不变量违例）      : ${violBefore} → ${violAfter}`);
console.log(violAfter === 0 ? '\n✓ 全部落回窗口内' : `\n! 仍有 ${violAfter} 行超窗（引擎侧或旧口径残留，逐行排查见 git log）`);
