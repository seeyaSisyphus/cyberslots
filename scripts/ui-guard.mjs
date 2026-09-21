#!/usr/bin/env node
/**
 * ui-guard — 界面约定的静态守卫（与 hooks-guard / check-reuse 同模式：TS AST 扫描、
 * `文件:行` 报错、exit 1、`--selftest`）。挂在既有 `npm run typecheck:web` 链路上。
 *
 * 规则 U1（禁止原生 title 属性，AGENTS.md「Tooltip 规范」）：
 *   悬浮提示一律用 `src/renderer/src/components/Tip.tsx` 的 `<Tip content={…}>`；
 *   原生 `title` 在 Electron 里是系统白底提示，与主题（含暗色肤）不搭、延迟与位置
 *   不可控，触控/无 hover 场景还不显示。
 *
 *   **例外**：`<iframe title>`（iframe 的 title 是无障碍名称，屏幕阅读器依赖它，
 *   不是悬浮提示）与 `<input title>`（原生表单控件的可访问名称）不计入。
 *
 * 棘轮（ratchet）策略：仓库现存历史存量较大（首次扫描 143 处 / 42 文件，含 88 个
 * 图标按钮、49 个 span/div 内联提示），一次性全清会伤及布局（Tip 会加一层包裹节点）。
 * 因此本规则**只拦新增**：实测数量不得超过 BASELINE；迁移掉一批就把 BASELINE 调小，
 * 调小后不许再调大（正向收敛）。这样「存量不动、增量必拦」，等迁移梯队推进到零为止。
 *
 * **扫描范围只含桌面渲染层**（`src/renderer/src`）：`Tip` 是桌面专属组件，手机端
 * 是另一套触控语境（无 hover，原生 title 基本不显示），那边的 `title=` 属独立议题，
 * **不在本规则内**。日后若给手机端立规则，请把 `mobile/src` 加进 SCAN_ROOTS 并**另立
 * 基线** —— 直接共用这里的 62 会让两边口径互相掩盖。
 *
 * **已知盲区（取舍，非漏报）**：只识别 JSX 字面属性 `title=`；`<button {...props}>`
 * 这类展开属性夹带的 title（AST 上是 JsxSpreadAttribute）不计入。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');
const SCAN_ROOTS = ['src/renderer/src'];
const FILE_RE = /\.tsx$/;
/** 不计入的标签：title 承担无障碍名称而非悬浮提示。 */
const A11Y_TITLE_TAGS = new Set(['iframe', 'input', 'textarea', 'select']);

/**
 * 棘轮历史（**只增行，不改旧数**）。基线取最后一行的值 —— 这样「调大基线」在
 * 代码上就等价于「必须新增一行带日期的理由」，改数字不留记录是不可能的。
 * 旧行不许改：它记录的是当时实测，是判断本次调整是否合理的依据。
 *
 *  · 2026-09-20  143 处  首测（**当时口径未排除** iframe/input 的 6 处；同口径排除后为 137）
 *  · 2026-09-20   62 处  迁移梯队清掉 75 处后现测（span 36 / button 13 / div 13）
 */
const RATCHET_HISTORY = [
  { date: '2026-09-20', value: 143, note: '首测（口径未排除 iframe/input 6 处）' },
  { date: '2026-09-20', value: 62, note: '迁移梯队清掉 75 处后现测' },
];
/** 存量基线（棘轮）：当前实测值。**只允许往下调** —— 迁移掉一处就减一，禁止调大。 */
const BASELINE = RATCHET_HISTORY[RATCHET_HISTORY.length - 1].value;

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'out') continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, acc);
    else if (FILE_RE.test(name)) acc.push(full);
  }
  return acc;
}

/** 扫描原生 title 站点（相对仓库根 posix 路径 + 行号 + 标签）。 */
export function findNativeTitles(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        if (/^[a-z]/.test(tag) && !A11Y_TITLE_TAGS.has(tag)) {
          for (const attr of node.attributes.properties) {
            if (ts.isJsxAttribute(attr) && attr.name.getText(sf) === 'title') {
              const line = sf.getLineAndCharacterOfPosition(attr.getStart(sf)).line + 1;
              hits.push({ file: relPath, line, tag });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

function loadSources() {
  const out = [];
  for (const root of SCAN_ROOTS) {
    for (const full of walk(join(PKG_ROOT, root))) {
      if (/\.test\.tsx$/.test(full)) continue;
      out.push({ path: relative(PKG_ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') });
    }
  }
  return out;
}

function selftest() {
  const bad = [
    { path: 'src/renderer/src/components/A.tsx', text: 'export const A = () => <button title="x" />;\n' },
    { path: 'src/renderer/src/components/B.tsx', text: 'export const B = () => <span title={t(\'x\')}>y</span>;\n' },
  ];
  const good = [
    // Tip 包裹的图标按钮：合法写法
    { path: 'src/renderer/src/components/C.tsx', text: "import { Tip } from './Tip';\nexport const C = () => <Tip content=\"x\"><button /></Tip>;\n" },
    // iframe / input 的 title 是无障碍名称，不计入
    { path: 'src/renderer/src/components/D.tsx', text: 'export const D = () => <><iframe title="preview" /><input title="name" /></>;\n' },
  ];
  const failures = [];
  const badHits = findNativeTitles(bad);
  const goodHits = findNativeTitles(good);
  if (badHits.length !== 2) failures.push(`合成违例应命中 2 处，实际 ${badHits.length}`);
  if (goodHits.length !== 0) failures.push(`合成正例不应命中，实际 ${goodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);
  if (failures.length) {
    console.error('ui-guard --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`ui-guard --selftest: OK（${badHits.length} 处违例命中 / ${good.length} 条正例无误报）`);
}

const isMain = process.argv[1] && process.argv[1].endsWith('ui-guard.mjs');
if (isMain) {
  if (process.argv.includes('--selftest')) {
    selftest();
  } else if (process.argv.includes('--list')) {
    // 迁移梯队用：列出全部剩余站点（按文件聚合），便于分批清理与更新基线。
    const hits = findNativeTitles(loadSources());
    const byFile = new Map();
    for (const h of hits) byFile.set(h.file, (byFile.get(h.file) ?? 0) + 1);
    console.log(`ui-guard --list：剩余原生 title ${hits.length} 处 / ${byFile.size} 个文件（基线 ${BASELINE}）`);
    for (const [file, n] of [...byFile.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(3)}×  ${file}`);
    }
  } else {
    const hits = findNativeTitles(loadSources());
    const byTag = {};
    for (const h of hits) byTag[h.tag] = (byTag[h.tag] ?? 0) + 1;
    const summary = Object.entries(byTag).map(([t, n]) => `${t} ${n}`).join(' / ') || '无';
    if (hits.length > BASELINE) {
      console.error(`ui-guard: 原生 title 新增了（U1：悬浮提示一律用 <Tip>，见 AGENTS.md「Tooltip 规范」）：`);
      for (const h of hits) console.error(`  ${h.file}:${h.line}: <${h.tag} title=…>`);
      console.error(`\n当前 ${hits.length} 处 > 基线 ${BASELINE} 处。改为 <Tip content={…}> 包裹，或（iframe/input 等无障碍名称场景）改用其它属性。`);
      process.exit(1);
    }
    console.log(`ui-guard: OK（原生 title ${hits.length} 处 ≤ 棘轮基线 ${BASELINE}；分布 ${summary}）`);
  }
}
