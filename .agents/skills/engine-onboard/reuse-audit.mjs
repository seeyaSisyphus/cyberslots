#!/usr/bin/env node
/**
 * reuse-audit — 引擎侧的**复用审计**：把「还有哪些可以提取」从主观变成可枚举。
 *
 * 做法：扫 `src/main/engine/<dir>/` 下每个适配器目录，抽出**顶层符号名**
 * （`function x` / `const|let|var x` / `class X`，含导出与局部顶层声明），统计
 * 「同一个名字在 ≥N 个适配器目录里各定义一次」的符号 —— 这些就是共享件的候选。
 *
 * 注意它抓的是**同名同形**的重复；`const X = 2000` 这类**常量**也算（R1 名单抓不住
 * 常量，这正是本脚本要补的视角）。同名但语义不同（各引擎自己的工具词表）也会被列出，
 * 由人按 SKILL.md 的「差异三分类」判定：协议知识（参数化）/ 真缺陷（修）/ 刻意分叉（登记）。
 *
 * 用法：
 *   node .agents/skills/engine-onboard/reuse-audit.mjs              # 默认阈值 3
 *   node .agents/skills/engine-onboard/reuse-audit.mjs --min 2      # 更激进
 *   node .agents/skills/engine-onboard/reuse-audit.mjs --dir claude # 只看某家与谁重
 *
 * 2026-09-21 用它得到的结果（当时阈值 3）：
 *   PROBE_FAIL_TTL ×5 / num ×5 / str ×4 / mapToolKind ×4 / classifyError ×4 /
 *   SUBAGENT_TRANSCRIPT_ARG_MAX ×4 / _OUTPUT_MAX ×4 / probeVersion(Async) ×4 / …
 *   据此收敛了「CLI 版本探测」（→ `cliVersionProbe` 共享件）与「转录上限」
 *   （→ `@shared/subagentTranscript` 常量）；`mapToolKind` / `classifyError`
 *   经判定**按设计不提取**（引擎词表与错误载荷各家不同，属协议知识）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENGINE_DIR = join(ROOT, 'src', 'main', 'engine');

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const MIN = Number(argOf('--min') ?? 3);
const ONLY = argOf('--dir');

/** 顶层声明抽取：function/class 名 + 变量声明的每个名字。刻意不做完整 AST ——
 *  这脚本要的是「同名多次出现」的线索，宁可多列不可漏（含注释里的行内声明不会被收）。 */
function topLevelSymbols(text) {
  const out = new Set();
  for (const m of text.matchAll(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)) out.add(m[1]);
  for (const m of text.matchAll(/^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm)) out.add(m[1]);
  for (const m of text.matchAll(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) out.add(m[1]);
  return out;
}

function adapterDirs() {
  return readdirSync(ENGINE_DIR).filter((n) => {
    try {
      return statSync(join(ENGINE_DIR, n)).isDirectory();
    } catch {
      return false;
    }
  });
}

/** symbol → Set<目录/文件>（测试文件不参与：用例里的本地桩无害）。 */
const bySymbol = new Map();
for (const dir of adapterDirs()) {
  const base = join(ENGINE_DIR, dir);
  for (const f of readdirSync(base)) {
    if (!f.endsWith('.ts') || f.includes('.test.')) continue;
    const rel = relative(ROOT, join(base, f)).replace(/\\/g, '/');
    const text = readFileSync(join(base, f), 'utf8');
    for (const sym of topLevelSymbols(text)) {
      if (!bySymbol.has(sym)) bySymbol.set(sym, new Set());
      bySymbol.get(sym).add(rel);
    }
  }
}

const rows = [...bySymbol]
  .filter(([, files]) => files.size >= MIN)
  // `--dir X`：只看**涉及 X 的重复**（X 与谁撞了），不是「只扫 X」（那样任何符号都凑不够数）
  .filter(([, files]) => !ONLY || [...files].some((f) => f.startsWith(`src/main/engine/${ONLY}/`)))
  .map(([sym, files]) => ({ sym, files: [...files].sort() }))
  .sort((a, b) => b.files.length - a.files.length || (a.sym < b.sym ? -1 : 1));

console.log(`\n复用审计：同一顶层符号在 ≥${MIN} 个适配器文件里各定义一次${ONLY ? `（只看涉及 ${ONLY} 的）` : ''}\n`);
if (rows.length === 0) {
  console.log('（无）—— 没有达到阈值的同名重复定义。\n');
} else {
  for (const r of rows) {
    console.log(`${String(r.files.length).padStart(2)}× ${r.sym}`);
    for (const f of r.files) console.log(`     ${f}`);
  }
  console.log(
    `\n共 ${rows.length} 个候选。逐个按 SKILL.md「差异三分类」处置：\n` +
      '  · 协议知识（各家词汇/载荷不同）→ 参数化注入，留在适配器；\n' +
      '  · 真缺陷（同一件事写对又写错）→ 收敛到共享件 + 补测试 + 门禁看住；\n' +
      '  · 刻意分叉 → 登记理由（矩阵 waived 或代码注释）。\n' +
      '\n注意两类**合法**命中（不是重复实现，别顺手删）：\n' +
      '  ① 一行转调共享件的**薄包装**（迁移后保留原名以稳住调用点，如 probeVersionAsync）；\n' +
      '  ② 共享件的**实例/句柄**同名（如各家的 cliProbe = createCliVersionProbe({...})）。\n' +
      '判据：命中处是否只是接线（import + 一行转调）—— 是则留，否则才动。\n',
  );
}
