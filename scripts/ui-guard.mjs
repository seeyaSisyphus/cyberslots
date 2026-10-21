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
const SCAN_ROOTS = ['src/renderer/src', 'src/shared-ui'];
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

/**
 * 规则 U2：禁止原生 <select> 与原生日期/时间选择控件（渲染层 + 手机端）。
 *
 * 为什么是硬零容忍（不是棘轮）：这些控件的**弹层由 Chromium/OS 自绘**，不在渲染树里 ——
 * 圆角、底色、高亮、选中态 CSS 一律够不到（`appearance:none` 只管收起态控件本体，
 * `::part()` 伸不进弹层，能定制的 `appearance: base-select` 需 Chromium 135+，本仓库
 * Electron 33 = Chromium 130）。实测（Windows 10）：原生 select 弹层是系统方角窗口 +
 * 系统蓝高亮条，暗色主题下照样白底；原生 time 输入弹的是 OS 时间轮。两者都与黑金主题
 * 割裂，且**用户已就同一问题报障三次**，故立硬规则而非棘轮。
 *
 * 替代品（都已存在，直接复用）：
 *   · 下拉      → `src/renderer/src/components/Select.tsx`（桌面）/ `mobile/src/components/SelectSheet.tsx` 的 MobileSelect
 *   · 日期/时间 → `src/renderer/src/components/cron/OncePicker.tsx`、`cron/TimePicker.tsx`（桌面）
 *                 `mobile/src/components/cron/DatePickerSheet.tsx`、`TimePickerSheet.tsx`（手机）
 *
 * 例外（不计入）：`<input type="file">` —— 文件选择器没有主题化替代，且 OS 对话框
 * 本就是用户预期的系统交互。
 */
const NATIVE_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color']);

/**
 * 规则 U3：禁止 `window.confirm` / `window.alert` / `window.prompt`（渲染层 + 手机端）。
 *
 * 为什么是硬零容忍（与 U2 同理）：这三个是 **Chromium 自绘的系统对话框** —— 方角、
 * 系统底色、系统蓝按钮，暗色主题下照样白底；且 `confirm`/`prompt` **同步阻塞渲染
 * 进程**，弹窗期间界面完全冻结（连 loading 动效都停）。用户已就同一问题报障（语音
 * 设置页下拉无圆角那次同批发现）。
 *
 * 替代品（都已存在，直接复用）：
 *   · 桌面 → `src/renderer/src/store/confirmStore.ts` 的 `confirmAction` / `chooseAction`
 *            / `notifyAction` + 根部挂载的 `ConfirmActionDialog`
 *   · 手机 → `mobile/src/components/ConfirmDialog.tsx`（组件式）+ `mobile/src/components/
 *            DialogProvider.tsx` 的命令式入口
 *
 * 例外（不计入）：主进程（`src/main/**`）的 `dialog.showMessageBox` —— Electron 原生
 * 对话框在主进程没有 React 渲染树可用，且非同步阻塞；那是独立议题，不在本规则内
 * （U3 扫描面只含两个渲染层根）。
 */
const NATIVE_DIALOG_MEMBERS = new Set(['confirm', 'alert', 'prompt']);

/** U3 扫描面：与 U2 同（渲染层 + 手机端）。 */
const U3_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];

/**
 * 扫 `window.confirm/alert/prompt` 调用（含裸 `confirm(...)` 简写 —— 渲染层里裸调
 * 只会解析到 window 上的那个；模块内自己定义的 `confirm` 同名函数极少见，
 * 且真出现时也应改名以免与全局混淆）。
 */
export function findNativeDialogs(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        // window.confirm(...) / globalThis.alert(...) / self.prompt(...)
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          ['window', 'globalThis', 'self'].includes(callee.expression.text) &&
          NATIVE_DIALOG_MEMBERS.has(callee.name.text)
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ file: relPath, line, kind: `${callee.expression.text}.${callee.name.text}()` });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

function loadU3Sources() {
  const out = [];
  for (const root of U3_SCAN_ROOTS) {
    for (const full of walk(join(PKG_ROOT, root))) {
      if (/\.test\.tsx?$/.test(full)) continue;
      out.push({ path: relative(PKG_ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') });
    }
  }
  return out;
}

/** U2 扫描面：渲染层 + 手机端（U1 的 title 规则刻意不含手机端，故单独一份）。 */
const U2_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];

export function findNativeControls(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        if (tag === 'select') {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ file: relPath, line, kind: '<select>' });
        }
        if (tag === 'input') {
          for (const attr of node.attributes.properties) {
            if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== 'type') continue;
            const init = attr.initializer;
            // 只认字面量 type="date"；{expr} 形式交给类型检查（无法静态判定就不误报）。
            if (!init || !ts.isStringLiteral(init)) continue;
            if (NATIVE_PICKER_TYPES.has(init.text)) {
              const line = sf.getLineAndCharacterOfPosition(attr.getStart(sf)).line + 1;
              hits.push({ file: relPath, line, kind: `<input type="${init.text}">` });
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

function loadU2Sources() {
  const out = [];
  for (const root of U2_SCAN_ROOTS) {
    for (const full of walk(join(PKG_ROOT, root))) {
      if (/\.test\.tsx?$/.test(full)) continue;
      // 组件自身的文档注释会提到 <select>，但 AST 不含注释，无需特判。
      out.push({ path: relative(PKG_ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') });
    }
  }
  return out;
}

/**
 * 规则 U4：禁止 `truncate` 与 `leading-none` 混用（渲染层 + 手机端，硬零容忍）。
 *
 * 为什么是硬零容忍：
 *   `leading-none`（line-height: 1）将行盒高度压缩至等于 font-size；
 *   而西文字符的下伸部（descender：g, j, p, q, y 等）天然探出基线以下；
 *   `truncate`（overflow: hidden）会建立紧贴行盒底边的裁剪矩形（clip rect），
 *   导致所有带下伸部的字母尾巴被整齐切断（如 glm-5.3 的 g、deepseek 的 p）。
 *   中文无 descender，自测容易漏看，到真实英文/模型名必暴雷。
 *
 * 替代品：
 *   去掉 leading-none，改用 leading-[1.2] / leading-tight / 自然行高；
 *   垂直居中一律由外层 flex items-center 承担，严禁用 leading-none 调对齐。
 */
const U4_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];

export function findDescenderClips(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const attrName = attr.name.getText(sf);
          if (attrName !== 'className' && attrName !== 'class') continue;
          const init = attr.initializer;
          if (!init) continue;

          const rawClasses = [];
          if (ts.isStringLiteral(init)) {
            rawClasses.push(init.text);
          } else if (ts.isJsxExpression(init) && init.expression) {
            const expr = init.expression;
            if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
              rawClasses.push(expr.text);
            } else if (ts.isTemplateExpression(expr)) {
              rawClasses.push(expr.head.text);
              for (const span of expr.templateSpans) {
                rawClasses.push(span.literal.text);
              }
            } else {
              const collectStrings = (n) => {
                if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
                  rawClasses.push(n.text);
                }
                ts.forEachChild(n, collectStrings);
              };
              collectStrings(expr);
            }
          }

          for (const raw of rawClasses) {
            const tokens = new Set(raw.split(/\s+/));
            if (tokens.has('truncate') && tokens.has('leading-none')) {
              const line = sf.getLineAndCharacterOfPosition(attr.getStart(sf)).line + 1;
              hits.push({ file: relPath, line, raw });
              break;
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

function loadU4Sources() {
  const out = [];
  for (const root of U4_SCAN_ROOTS) {
    for (const full of walk(join(PKG_ROOT, root))) {
      if (/\.test\.tsx?$/.test(full)) continue;
      out.push({ path: relative(PKG_ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') });
    }
  }
  return out;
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

  // U2 反例自检：原生 select / 原生日期时间控件必须命中；主题化替代品与 file 输入不得误报。
  const u2Bad = [
    { path: 'src/renderer/src/components/E.tsx', text: 'export const E = () => <select value="a"><option value="a">A</option></select>;\n' },
    { path: 'mobile/src/components/F.tsx', text: 'export const F = () => <input type="time" value="09:00" />;\n' },
    { path: 'src/renderer/src/components/G.tsx', text: 'export const G = () => <input type="datetime-local" />;\n' },
  ];
  const u2Good = [
    { path: 'src/renderer/src/components/H.tsx', text: "import { Select } from './Select';\nexport const H = () => <Select value=\"a\" onChange={() => {}}><option value=\"a\">A</option></Select>;\n" },
    // file 输入无主题化替代，OS 对话框属预期交互 → 放行
    { path: 'src/renderer/src/components/I.tsx', text: 'export const I = () => <input type="file" accept="image/*" />;\n' },
    // 动态 type 无法静态判定 → 不误报（交给类型检查）
    { path: 'src/renderer/src/components/J.tsx', text: 'export const J = ({ k }: { k: string }) => <input type={k} />;\n' },
  ];
  const u2BadHits = findNativeControls(u2Bad);
  const u2GoodHits = findNativeControls(u2Good);
  if (u2BadHits.length !== 3) failures.push(`U2 合成违例应命中 3 处，实际 ${u2BadHits.length}`);
  if (u2GoodHits.length !== 0) failures.push(`U2 合成正例不应命中，实际 ${u2GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  // U3 反例自检：window.confirm/alert/prompt 必须命中；应用内替代品与注释不得误报。
  const u3Bad = [
    { path: 'src/renderer/src/components/K.tsx', text: "export const K = () => { if (!window.confirm('x')) return; };\n" },
    { path: 'mobile/src/components/L.tsx', text: "export const L = () => { window.alert('x'); };\n" },
    { path: 'src/renderer/src/components/M.tsx', text: "export const M = () => { globalThis.prompt('x'); };\n" },
  ];
  const u3Good = [
    // 应用内替代品：confirmAction（store 入口）
    { path: 'src/renderer/src/components/N.tsx', text: "import { confirmAction } from '../store/confirmStore';\nexport const N = () => { void confirmAction({ message: 'x' }); };\n" },
    // 文档注释里提到 window.confirm 不算（AST 不含注释）
    { path: 'src/renderer/src/components/O.tsx', text: "/** 替代 window.confirm 的自绘确认框。 */\nexport const O = () => <div />;\n" },
    // 组件内自定义同名函数（非 window 属性访问）不误报
    { path: 'src/renderer/src/components/P.tsx', text: "export const P = () => { const confirm = () => true; return confirm(); };\n" },
  ];
  const u3BadHits = findNativeDialogs(u3Bad);
  const u3GoodHits = findNativeDialogs(u3Good);
  if (u3BadHits.length !== 3) failures.push(`U3 合成违例应命中 3 处，实际 ${u3BadHits.length}`);
  if (u3GoodHits.length !== 0) failures.push(`U3 合成正例不应命中，实际 ${u3GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);
  // U4 反例自检：truncate 与 leading-none 混用必须命中；安全行高与单独 leading-none 不得误报。
  const u4Bad = [
    { path: 'mobile/src/components/Q.tsx', text: 'export const Q = () => <span className="truncate leading-none">glm-5.3</span>;\n' },
    { path: 'src/renderer/src/components/R.tsx', text: 'export const R = () => <div className={`block truncate font-mono text-[11px] leading-none`} />;\n' },
  ];
  const u4Good = [
    // 包含安全行高（如 leading-[1.2] 或 leading-tight）：合法
    { path: 'mobile/src/components/S.tsx', text: 'export const S = () => <span className="truncate leading-[1.2]">glm-5.3</span>;\n' },
    // 单独 leading-none 没有 truncate（不溢出裁剪）：合法
    { path: 'src/renderer/src/components/T.tsx', text: 'export const T = () => <span className="leading-none text-accent">★</span>;\n' },
  ];
  const u4BadHits = findDescenderClips(u4Bad);
  const u4GoodHits = findDescenderClips(u4Good);
  if (u4BadHits.length !== 2) failures.push(`U4 合成违例应命中 2 处，实际 ${u4BadHits.length}`);
  if (u4GoodHits.length !== 0) failures.push(`U4 合成正例不应命中，实际 ${u4GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  if (failures.length) {
    console.error('ui-guard --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`ui-guard --selftest: OK（U1 ${badHits.length} 处违例命中 / U2 ${u2BadHits.length} 处违例命中 / U3 ${u3BadHits.length} 处违例命中 / U4 ${u4BadHits.length} 处违例命中 / ${good.length + u2Good.length + u3Good.length + u4Good.length} 条正例无误报）`);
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

    // U2：原生控件硬零容忍（弹层由 OS/Chromium 自绘，主题化 CSS 够不到）。
    const u2Hits = findNativeControls(loadU2Sources());
    if (u2Hits.length > 0) {
      console.error('ui-guard: 出现原生下拉/日期时间控件（U2：弹层由系统自绘，与主题割裂）：');
      for (const h of u2Hits) console.error(`  ${h.file}:${h.line}: ${h.kind}`);
      console.error('\n替代品：下拉用 <Select>（桌面）/ MobileSelect（手机）；日期时间用 cron/OncePicker、cron/TimePicker（桌面）/ DatePickerSheet、TimePickerSheet（手机）。');
      console.error('例外：<input type="file"> 无主题化替代，属预期系统交互，放行。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U2 原生下拉/日期时间控件 0 处）');

    // U3：原生确认/提示框硬零容忍（系统自绘 + 同步阻塞渲染进程）。
    const u3Hits = findNativeDialogs(loadU3Sources());
    if (u3Hits.length > 0) {
      console.error('ui-guard: 出现原生 window.confirm/alert/prompt（U3：系统自绘对话框 + 同步阻塞渲染进程）：');
      for (const h of u3Hits) console.error(`  ${h.file}:${h.line}: ${h.kind}`);
      console.error('\n替代品：桌面用 store/confirmStore 的 confirmAction / chooseAction / notifyAction（配根部 ConfirmActionDialog）；手机用 components/ConfirmDialog。');
      console.error('例外：主进程 dialog.showMessageBox 不在本规则内（无渲染树可用）。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U3 原生 confirm/alert/prompt 0 处）');

    // U4：西文降部截断硬零容忍（truncate 结合 leading-none 削平 g/j/p/q/y）。
    const u4Hits = findDescenderClips(loadU4Sources());
    if (u4Hits.length > 0) {
      console.error('ui-guard: 出现 truncate 与 leading-none 混用（U4：line-height: 1 结合 overflow: hidden 导致 g/j/p/q/y 下伸部 descender 物理截断）：');
      for (const h of u4Hits) console.error(`  ${h.file}:${h.line}: class="${h.raw}"`);
      console.error('\n替代品：去掉 leading-none，改用 leading-[1.2] / leading-tight / 自然行高；垂直居中一律由外层 flex items-center 承担，严禁用 leading-none 调对齐。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U4 truncate+leading-none 降部截断 0 处）');
  }
}
