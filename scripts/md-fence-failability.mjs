#!/usr/bin/env node
/**
 * md-fence-failability — 「能红自检 / 门禁可失败性」的**可追溯复现脚本**。
 *
 * 为什么要有它：方案验收 6（能红自检）与验收 4 后半（裸 ReactMarkdown 精准报红）
 * 要求的是「**实际改坏一次、确认转红、再恢复**」的实证。一次性手工操作无法复核，
 * 故把两件事固化成可反复运行的脚本 —— 任何人在任何时间重跑都能得到同样结论。
 *
 * 用法：
 *   node scripts/md-fence-failability.mjs            # 跑全部两项
 *   node scripts/md-fence-failability.mjs --red      # 只跑「能红自检」（改坏新判据）
 *   node scripts/md-fence-failability.mjs --gate     # 只跑「门禁可失败性」（裸渲染）
 *
 * 铁律（写在最前，勿破）：
 *   · 只**临时**改写、必在 finally 里逐字节还原；还原失败即以非 0 退出并打印人工恢复指引；
 *   · 绝不 commit、绝不写 userData、绝不碰 .dev/scope.json；
 *   · 每一项都先断言「基线绿」→「改坏后红」→「还原后绿」，三段齐全才算通过。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const onlyRed = argv.includes('--red');
const onlyGate = argv.includes('--gate');
const runRed = onlyRed || (!onlyGate && !onlyRed);
const runGate = onlyGate || (!onlyGate && !onlyRed);

const sha = (s) => createHash('sha1').update(s, 'utf8').digest('hex').slice(0, 12);
const abs = (rel) => join(ROOT, rel);

/** 跑 vitest（只报结论；退出码即判据）。 */
function vitest(files) {
  try {
    execFileSync('npx', ['vitest', 'run', ...files, '--reporter=dot'], {
      cwd: ROOT, stdio: 'pipe', encoding: 'utf8', shell: true, maxBuffer: 1 << 28,
    });
    return { ok: true, out: '' };
  } catch (e) {
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

/** 跑 check-reuse（退出码即判据）。 */
function gate() {
  try {
    const out = execFileSync('node', ['scripts/check-reuse.mjs'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const results = [];
const failures = [];

/* ────────────────── ① 能红自检：改坏新判据 ────────────────── */

if (runRed) {
  const rel = 'src/shared/mdFence.ts';
  const original = readFileSync(abs(rel), 'utf8');
  const before = sha(original);
  const SUITE = [
    'src/shared/mdFence.normalize.test.ts',
    'src/renderer/src/components/MessageItem.incident.test.tsx',
    'mobile/src/components/MdBody.incident.test.tsx',
  ];
  let report = { name: '能红自检（改坏新判据 PROSE_MIN_HITS: 2 → 99）', ok: false, detail: '' };
  try {
    // 基线必须绿
    const base = vitest(SUITE);
    if (!base.ok) throw new Error('基线不是绿的 —— 先修好再谈能红自检');
    // 改坏
    const patched = original.replace(
      /export const PROSE_MIN_HITS = \d+;/,
      'export const PROSE_MIN_HITS = 99; // FAILABILITY-PROBE',
    );
    if (patched === original) throw new Error('未找到 PROSE_MIN_HITS 定义行，判据位置变了？');
    writeFileSync(abs(rel), patched, 'utf8');
    const red = vitest(SUITE);
    const redCount = (red.out.match(/×/g) || []).length;
    if (red.ok) throw new Error('改坏判据后用例仍全绿 —— 能红自检失败（用例没有真正覆盖新判据）');
    report.ok = true;
    report.detail = `基线绿 → 改坏后红（${redCount} 个用例转红）→ 还原为 2`;
    results.push(report);
  } catch (e) {
    report.detail = String(e.message || e);
    results.push(report);
    failures.push(report.name);
  } finally {
    // 无论成败都逐字节还原
    writeFileSync(abs(rel), original, 'utf8');
    const after = sha(readFileSync(abs(rel), 'utf8'));
    if (after !== before) {
      failures.push(`!! ${rel} 还原失败（期望 ${before} 实得 ${after}）—— 请手工 git checkout 该文件`);
    }
    const restored = vitest(SUITE);
    if (!restored.ok) failures.push('!! 还原后用例未转绿 —— 工作区可能已损坏，请手工 git checkout');
    report.detail += restored.ok ? ' → 还原后绿' : ' → 还原后仍红（异常）';
  }
}

/* ────────────────── ② 门禁可失败性：真实站点裸 ReactMarkdown ────────────────── */

if (runGate) {
  const rel = 'src/renderer/src/components/PlanDocPanel.tsx';
  const original = readFileSync(abs(rel), 'utf8');
  const before = sha(original);
  const ANCHOR = '<MdRender text={text} className="md-body" a={MdLink} />';
  let report = { name: '门禁可失败性（真实站点植入裸 <ReactMarkdown）', ok: false, detail: '' };
  try {
    const base = gate();
    if (!base.ok) throw new Error('基线门禁不是绿的 —— 先修好再谈可失败性');
    if (!original.includes(ANCHOR)) throw new Error('未找到植入锚点（PlanDocPanel 结构变了？）');
    writeFileSync(abs(rel), original.replace(ANCHOR, `<ReactMarkdown>{text}</ReactMarkdown>\n          ${ANCHOR}`), 'utf8');

    const red = gate();
    if (red.ok) throw new Error('植入裸 ReactMarkdown 后门禁仍绿 —— R4 规则失效');
    // 必须精准报红「文件:行」，而不是只给个非 0
    const m = /PlanDocPanel\.tsx:(\d+): R4 裸 <ReactMarkdown/.exec(red.out);
    if (!m) throw new Error(`门禁报红但未精准给出 文件:行：\n${red.out.split('\n').slice(0, 6).join('\n')}`);
    report.ok = true;
    report.detail = `基线绿 → 植入后报红 PlanDocPanel.tsx:${m[1]}（退出码非 0）→ 还原`;
    results.push(report);
  } catch (e) {
    report.detail = String(e.message || e);
    results.push(report);
    failures.push(report.name);
  } finally {
    writeFileSync(abs(rel), original, 'utf8');
    const after = sha(readFileSync(abs(rel), 'utf8'));
    if (after !== before) failures.push(`!! ${rel} 还原失败 —— 请手工 git checkout 该文件`);
    if (!gate().ok) failures.push('!! 还原后门禁未转绿 —— 工作区可能已损坏');
    report.detail += gate().ok ? ' → 还原后绿' : ' → 还原后仍红（异常）';
  }
}

/* ────────────────── 输出 ────────────────── */

console.log('md-fence-failability — 可失败性实证（可反复重跑）\n');
for (const r of results) console.log(`  ${r.ok ? '✅' : '❌'} ${r.name}\n      ${r.detail}`);
if (failures.length) {
  console.error('\n存在失败项，且可能残留改写：');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('\n全部通过：两项自检均已「实际改坏 → 确认转红 → 逐字节还原」并复验回绿。');
