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

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
 * 规则 U4：`line-clamp-*`（多行截断）必须安全行高 + 底部缓冲（硬零容忍）。
 *
 * 为什么只盯 line-clamp：
 *   `.truncate` 的纵向裁剪已由**机制层**根治 —— 双端 `styles/index.css` 末尾把
 *   `.truncate` 覆写为 `overflow-x: clip; overflow-y: visible`（CSS Overflow 3 的
 *   轴向解耦：`clip` 不创建滚动容器，X 可裁、Y 可放行），横向照常出省略号，
 *   纵向不再建立贴底裁剪矩形，g/j/p/q/y 的降部自然落进行内边距。该机制的
 *   存在性由规则 **U5** 守护（删掉/放错位置立即红），故单行 truncate 不再逐点
 *   限制行高 —— 强拉 leading-normal 会顶开已校准的行节奏（契约 381/467）。
 *
 *   但 `line-clamp-N` 走的是 `-webkit-box` + `overflow: hidden`，CSS 覆盖管不到：
 *   行盒底边仍会切平降部。判据按物理裁剪条件取值 ——
 *   行高比（line-height / font-size）< 1.5 **且** 元素自身没有底部内边距
 *   （pb-* / py-*，它会把裁剪矩形一起下移）时判违规。
 *
 * 另见 U6：`truncate` 与显式 `overflow-*` 同元素混用会与上述覆写互相覆盖（意图不明），
 * 一并拦截。
 */
const U4_SCAN_ROOTS = ['src/renderer/src', 'mobile/src', 'src/shared-ui'];

/**
 * 检测 JSX 开始标签的 style 属性是否包含指定属性名（如 WebkitLineClamp / maxHeight）。
 */
function hasInlineStyleProp(sf, node, propNames) {
  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== 'style') continue;
    const init = attr.initializer;
    if (!init || !ts.isJsxExpression(init) || !init.expression) continue;
    let found = false;
    const check = (n) => {
      if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
        const key = n.name.getText(sf).replace(/^['"]|['"]$/g, '');
        if (propNames.includes(key)) found = true;
      }
      ts.forEachChild(n, check);
    };
    check(init.expression);
    if (found) return true;
  }
  return false;
}

/**
 * 解析 class 串中的最后一个字号 token（避免前置 text-ink-soft 等颜色类遮蔽）：
 * 返回 { fontSizePx, bundledLeadingPx }；命名字号携带 Tailwind 默认行高（如 text-xs = 12/16）。
 */
function parseFontSize(raw) {
  const sizeMap = {
    xs: [12, 16],
    sm: [14, 20],
    base: [16, 24],
    lg: [18, 28],
    xl: [20, 28],
    ui: [13, 20],
    body: [15, 25.5],
  };
  let fontSizePx = null;
  let bundledLeadingPx = null;
  const re = /(?:^|\s)text-(?:\[(?<px>\d+(?:\.\d+)?)px\]|(?<named>xs|sm|base|lg|xl|ui|body))(?=\s|$)/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    if (m.groups?.px) {
      fontSizePx = parseFloat(m.groups.px);
      bundledLeadingPx = null;
    } else if (m.groups?.named && sizeMap[m.groups.named]) {
      [fontSizePx, bundledLeadingPx] = sizeMap[m.groups.named];
    }
  }
  return { fontSizePx, bundledLeadingPx };
}

/**
 * 解析 class 串中的最后一个 leading-* token：
 * 支持命名前缀（none/tight/snug/normal/relaxed/loose）、数字刻度（leading-3..10 = n*4px）、
 * 任意像素值（leading-[16px]）与无单位比例值（leading-[1.2]）。
 */
function parseLeading(raw) {
  const namedRatioMap = { none: 1, tight: 1.25, snug: 1.375, normal: 1.5, relaxed: 1.625, loose: 2 };
  let ratio = null;
  let px = null;
  const re = /(?:^|\s)leading-(?:\[(?<arb>\d+(?:\.\d+)?)(?<unit>px)?\]|(?<num>3|4|5|6|7|8|9|10)|(?<named>none|tight|snug|normal|relaxed|loose))(?=\s|$)/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    if (m.groups?.named) {
      ratio = namedRatioMap[m.groups.named];
      px = null;
    } else if (m.groups?.num) {
      px = parseInt(m.groups.num, 10) * 4;
      ratio = null;
    } else if (m.groups?.arb) {
      const val = parseFloat(m.groups.arb);
      if (m.groups.unit === 'px') {
        px = val;
        ratio = null;
      } else {
        ratio = val;
        px = null;
      }
    }
  }
  return { ratio, px };
}

/**
 * 判断元素是否带有效底部内边距缓冲（p-* / py-* / pb-*，且未被后置生效的 pb-0 清零）。
 */
function hasEffectiveBottomPad(raw) {
  if (/(?:^|\s)pb-(?:0|\[0(?:px|rem|em)?\])(?=\s|$)/.test(raw)) return false;
  return /(?:^|\s)(?:p|py|pb)-(?:px|0\.5|[1-9]\d*(?:\.\d+)?|\[[1-9][\d.]*(?:px|rem|em)\])(?=\s|$)/.test(raw);
}

export function findDescenderClips(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node, parentRaw = '') => {
      let nextParentRaw = parentRaw;
      const openEl = ts.isJsxElement(node)
        ? node.openingElement
        : ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)
          ? node
          : null;

      if (openEl && (node === openEl || ts.isJsxElement(node))) {
        // 避免 JsxElement 与其内部 JsxOpeningElement 重复判定：只在 JsxOpeningElement / JsxSelfClosingElement 处判定
        if (ts.isJsxElement(node)) {
          const ownRaw = classStringsOf(sf, node.openingElement).join(' ').trim();
          nextParentRaw = ownRaw || parentRaw;
          for (const child of node.children) visit(child, nextParentRaw);
          visit(node.openingElement, parentRaw);
          return;
        }

        const raw = classStringsOf(sf, openEl).join(' ').trim();
        const inlineClamp = hasInlineStyleProp(sf, openEl, ['WebkitLineClamp']);
        const hasClamp = /\bline-clamp-\d+\b/.test(raw) || inlineClamp;

        // U4：只拦多行截断（line-clamp-* 或内联 WebkitLineClamp）——
        // 单行 truncate 的纵向裁剪已由 U5 守护的 CSS 轴向解耦物理解除。
        if (hasClamp && !hasEffectiveBottomPad(raw)) {
          const ownSize = parseFontSize(raw);
          const parentSize = parseFontSize(parentRaw);
          const fontSizePx = ownSize.fontSizePx ?? parentSize.fontSizePx;
          const bundledLeadingPx = ownSize.fontSizePx !== null ? ownSize.bundledLeadingPx : parentSize.bundledLeadingPx;

          const ownLead = parseLeading(raw);
          const parentLead = parseLeading(parentRaw);
          const lead = ownLead.ratio !== null || ownLead.px !== null ? ownLead : parentLead;

          let effectiveRatio = null;
          if (lead.ratio !== null) {
            effectiveRatio = lead.ratio;
          } else if (lead.px !== null && fontSizePx) {
            effectiveRatio = lead.px / fontSizePx;
          } else if (bundledLeadingPx !== null && fontSizePx) {
            effectiveRatio = bundledLeadingPx / fontSizePx;
          }

          if (effectiveRatio !== null && effectiveRatio < 1.5) {
            const line = sf.getLineAndCharacterOfPosition(openEl.getStart(sf)).line + 1;
            hits.push({
              file: relPath,
              line,
              raw: inlineClamp && !/\bline-clamp-\d+\b/.test(raw) ? `${raw} [style.WebkitLineClamp]`.trim() : raw,
              reason: 'U4a-line-clamp-tight',
            });
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, nextParentRaw));
    };
    visit(sf, '');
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

/** 收集 JSX 元素上 className / class 的全部字符串片段（含模板表达式与三元/逻辑表达式内的字面量）。 */
function classStringsOf(sf, node) {
  const out = [];
  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText(sf);
    if (name !== 'className' && name !== 'class') continue;
    const init = attr.initializer;
    if (!init) continue;
    if (ts.isStringLiteral(init)) {
      out.push(init.text);
    } else if (ts.isJsxExpression(init) && init.expression) {
      const collect = (n) => {
        if (
          ts.isStringLiteral(n) ||
          ts.isNoSubstitutionTemplateLiteral(n) ||
          ts.isTemplateHead(n) ||
          ts.isTemplateMiddle(n) ||
          ts.isTemplateTail(n)
        ) {
          out.push(n.text);
        }
        ts.forEachChild(n, collect);
      };
      collect(init.expression);
    }
  }
  return out;
}

/**
 * U6：同一元素上 `truncate` 与显式 `overflow-*` 混用。
 *
 * 轴向解耦把 `.truncate` 的 overflow 声明改写成 x=clip / y=visible —— 与显式
 * `overflow-hidden` 争的是同一组属性，谁后置谁生效。结果要么「只想横向省略」
 * 的元素纵向漏出，要么「想裁剪子内容」的元素失去纵向裁剪，两种意图都被静默改写。
 * 一律要求拆到不同元素（横向省略在内层、裁剪子内容在外层）。
 */
export function findTruncateOverflowConflicts(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const raws = classStringsOf(sf, node);
        const tokens = new Set(raws.join(' ').split(/\s+/).filter(Boolean));
        const hasOverflow = [...tokens].some((t) => /^overflow(-[xy])?-(auto|scroll|hidden|clip)$/.test(t));
        if (tokens.has('truncate') && hasOverflow) {
          hits.push({
            file: relPath,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            raw: raws.join(' ').trim(),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

/** 双端样式入口（相对仓库根，posix 分隔）。 */
const TRUNCATE_DECOUPLE_FILES = ['src/renderer/src/styles/index.css', 'mobile/src/styles/index.css'];

/**
 * U5：`.truncate` 轴向解耦机制的存在性守卫（契约 270 的物理根修复）。
 *
 * 判据（三条同时要求，缺一即违规）：
 *  ① 覆写块必须位于 `@tailwind utilities` **之后**（否则会被核心工具类反向覆盖）；
 *  ② `overflow-x: clip`：横向仍裁切并出省略号（`clip` 不创建滚动容器）；
 *  ③ `overflow-y: visible`：纵向不建立裁剪矩形，降部（g/j/p/q/y）完整；
 *  ④ `min-width: 0`：`clip` 不会像 `hidden` 那样自动给 flex 子项隐式 min-width:0，
 *     不写会让长文本拒绝收缩、撑破父容器。
 *
 * @param readCss 注入式读取（自检用），缺省读真实文件。
 */
export function checkTruncateAxisDecoupled(readCss = (rel) => readFileSync(join(PKG_ROOT, rel), 'utf8')) {
  const problems = [];
  for (const rel of TRUNCATE_DECOUPLE_FILES) {
    let css;
    try {
      css = readCss(rel);
    } catch {
      problems.push(`${rel}: 读不到样式入口`);
      continue;
    }
    // 先剥离块注释，避免注释里提及 `@tailwind utilities` 或 `.truncate { ... }` 干扰定位与提取
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const dirRe = /@tailwind\s+utilities\s*;/g;
    let utilitiesEnd = -1;
    for (let m = dirRe.exec(clean); m !== null; m = dirRe.exec(clean)) {
      utilitiesEnd = m.index + m[0].length;
    }
    if (utilitiesEnd < 0) {
      problems.push(`${rel}: 缺少 @tailwind utilities; 指令`);
      continue;
    }
    const afterUtilities = clean.slice(utilitiesEnd);
    if (/@layer\s+[^{]+\{[\s\S]*?(?:^|[\r\n{\s])\.truncate\s*\{/.test(afterUtilities)) {
      problems.push(`${rel}: .truncate 覆写块不得放入 @layer 内（会被核心工具类反向覆盖）`);
      continue;
    }
    const noLayers = afterUtilities.replace(/@layer\s+[^{]+\{[^}]*\}/g, '');
    let block = null;
    const re = /(?:^|[\r\n}])\s*\.truncate\s*\{([^}]*)\}/g;
    for (let m = re.exec(noLayers); m !== null; m = re.exec(noLayers)) {
      block = m[1];
    }
    if (block === null) {
      problems.push(`${rel}: @tailwind utilities 之后缺少顶层 .truncate 覆写块`);
      continue;
    }
    if (!/overflow-x\s*:\s*clip\b/.test(block)) problems.push(`${rel}: .truncate 缺 overflow-x: clip`);
    if (!/overflow-y\s*:\s*visible\b/.test(block)) problems.push(`${rel}: .truncate 缺 overflow-y: visible`);
    if (!/min-width\s*:\s*0\b/.test(block)) problems.push(`${rel}: .truncate 缺 min-width: 0（flex 子项收缩）`);
    if (/white-space\s*:\s*nowrap\b/.test(block)) {
      problems.push(`${rel}: .truncate 不得重声明 white-space: nowrap（会因源序反压 whitespace-pre）`);
    }
  }
  return problems;
}

/**
 * U7：限高 grid 未显式声明行轨道（契约 377）。
 *
 * `display:grid` 容器同时带受限高度（`max-h-*` 或 `style={{ maxHeight }}`）与纵向溢出时，
 * Chromium 会把**隐式行轨道**压到恰好塞进容器（不产生滚动），把 `py-*` 内边距吃光、
 * 直接切平 g/j/p/q/y。显式 `auto-rows-max` 让行轨道保持内容高度即可。
 */
export function findSquashedGridTracks(sources) {
  const hits = [];
  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tokens = new Set(classStringsOf(sf, node).join(' ').split(/\s+/).filter(Boolean));
        const hasGrid = tokens.has('grid') || tokens.has('inline-grid');
        const hasMaxH = [...tokens].some((t) => /^max-h-/.test(t)) || hasInlineStyleProp(sf, node, ['maxHeight']);
        const hasOverflow = [...tokens].some((t) => /^overflow(-y)?-(auto|scroll|hidden|clip)$/.test(t));
        const hasRows = [...tokens].some((t) => t === 'auto-rows-max' || /^grid-rows-(?!none\b)/.test(t));
        if (hasGrid && hasMaxH && hasOverflow && !hasRows) {
          hits.push({ file: relPath, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

/**
 * U8：桌面端模态与浮层遮罩守卫（契约 289，硬零容忍）。
 *
 * 为什么立硬门禁：历史上已发生 5 次「新增或改造弹窗时手写 bg-black/30~60，导致浅色模式
 * 下整个窗口或中间会话列被蒙上一层水泥灰/泥浆黑块」。机制层已由 LayerSurface 按生效
 * 作用域自动注入默认遮罩（window -> modal-backdrop，column -> bg-transparent），本规则
 * 在 AST 与 CSS 两端焊死防线：
 *  · U8a：桌面浮层原语（OverlaySurface / ColumnOverlay / LayerSurface / DialogFrame /
 *    PopoverSurface）及全屏/全容器遮罩节点（同时含 inset-0 与 fixed/absolute）严禁出现
 *    `bg-black/*` 硬编码深色遮罩。
 *  · U8b：会话列局部浮层（ColumnOverlay 或 mode="column" 的 OverlaySurface / LayerSurface）
 *    严禁挂载 `modal-backdrop`（必须保持 bg-transparent 零蒙层，防三栏局部毛玻璃补丁割裂）。
 *  · U8c：`src/renderer/src/styles/index.css` 的 `.modal-backdrop` 必须保持浅色低浓度
 *    （alpha <= 0.15 + backdrop-filter: blur）与暗色分支（[data-mode='dark'] alpha >= 0.35）。
 */
const OVERLAY_PRIMITIVE_TAGS = new Set([
  'OverlaySurface',
  'ColumnOverlay',
  'LayerSurface',
  'DialogFrame',
  'PopoverSurface',
]);
const FROZEN_U8_FILES = new Set();

function attrStringsOf(sf, node, attrNames) {
  const out = [];
  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText(sf);
    if (!attrNames.has(name)) continue;
    const init = attr.initializer;
    if (!init) continue;
    if (ts.isStringLiteral(init)) {
      out.push(init.text);
    } else if (ts.isJsxExpression(init) && init.expression) {
      const collect = (n) => {
        if (
          ts.isStringLiteral(n) ||
          ts.isNoSubstitutionTemplateLiteral(n) ||
          ts.isTemplateHead(n) ||
          ts.isTemplateMiddle(n) ||
          ts.isTemplateTail(n)
        ) {
          out.push(n.text);
        }
        ts.forEachChild(n, collect);
      };
      collect(init.expression);
    }
  }
  return out;
}

function hasStaticAttrValue(sf, node, attrName, expected) {
  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== attrName) continue;
    const init = attr.initializer;
    if (!init) continue;
    if (ts.isStringLiteral(init) && init.text === expected) return true;
    if (ts.isJsxExpression(init) && init.expression && ts.isStringLiteral(init.expression) && init.expression.text === expected) {
      return true;
    }
  }
  return false;
}

export function findHardcodedModalBackdrops(sources) {
  const hits = [];
  const classAttrs = new Set(['className', 'class', 'backdropClassName']);
  for (const { path: relPath, text } of sources) {
    if (FROZEN_U8_FILES.has(relPath)) continue;
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const raws = attrStringsOf(sf, node, classAttrs);
        const tokens = new Set(raws.join(' ').split(/\s+/).filter(Boolean));
        const isPrimitive = OVERLAY_PRIMITIVE_TAGS.has(tag);
        const isFullBleed = tokens.has('inset-0') && (tokens.has('fixed') || tokens.has('absolute'));
        const isColumnScoped =
          tag === 'ColumnOverlay' ||
          ((tag === 'OverlaySurface' || tag === 'LayerSurface') && hasStaticAttrValue(sf, node, 'mode', 'column'));

        if ((isPrimitive || isFullBleed) && [...tokens].some((t) => /^bg-black\//.test(t))) {
          hits.push({
            file: relPath,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            raw: raws.join(' ').trim(),
            reason: 'U8a-bg-black-backdrop',
          });
        } else if (isColumnScoped && tokens.has('modal-backdrop')) {
          hits.push({
            file: relPath,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            raw: raws.join(' ').trim(),
            reason: 'U8b-column-modal-backdrop',
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

const DESKTOP_STYLE_ENTRY = 'src/renderer/src/styles/index.css';

export function checkModalBackdropCss(readCss = (rel) => readFileSync(join(PKG_ROOT, rel), 'utf8')) {
  const problems = [];
  let css;
  try {
    css = readCss(DESKTOP_STYLE_ENTRY);
  } catch {
    return [`${DESKTOP_STYLE_ENTRY}: 读不到样式入口`];
  }
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const lightMatch = /(?:^|[\r\n}])\s*\.modal-backdrop\s*\{([^}]*)\}/.exec(clean);
  if (!lightMatch) {
    problems.push(`${DESKTOP_STYLE_ENTRY}: 缺少顶层 .modal-backdrop 规则块`);
  } else {
    const body = lightMatch[1];
    const rgba = /background-color\s*:\s*rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*([0-9.]+)\s*\)/.exec(body);
    if (!rgba) {
      problems.push(`${DESKTOP_STYLE_ENTRY}: .modal-backdrop 缺少 rgba(0, 0, 0, <alpha>) 背景定义`);
    } else {
      const alpha = Number(rgba[1]);
      if (!(alpha > 0 && alpha <= 0.15)) {
        problems.push(`${DESKTOP_STYLE_ENTRY}: .modal-backdrop 浅色 alpha=${alpha} 超出 0.15 上限（会导致水泥灰污浊感）`);
      }
    }
    if (!/backdrop-filter\s*:\s*blur\(/.test(body)) {
      problems.push(`${DESKTOP_STYLE_ENTRY}: .modal-backdrop 缺少 backdrop-filter: blur(...)`);
    }
  }
  const darkMatch = /\[data-mode=['"]dark['"]\]\s+\.modal-backdrop\s*\{([^}]*)\}/.exec(clean);
  if (!darkMatch) {
    problems.push(`${DESKTOP_STYLE_ENTRY}: 缺少 [data-mode='dark'] .modal-backdrop 暗色规则块`);
  } else {
    const rgba = /background-color\s*:\s*rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*([0-9.]+)\s*\)/.exec(darkMatch[1]);
    const alpha = rgba ? Number(rgba[1]) : NaN;
    if (!(alpha >= 0.35 && alpha <= 0.7)) {
      problems.push(`${DESKTOP_STYLE_ENTRY}: [data-mode='dark'] .modal-backdrop alpha=${rgba?.[1] ?? 'missing'} 应在 [0.35, 0.7] 区间`);
    }
  }
  return problems;
}

/**
 * 规则 U9：Rail 的「临时隐藏」动作只能长成 EyeOff；`X` 只属于弹窗/抽屉关闭。
 *
 * 背景（用户报障截图）：文件变更行条的隐藏按钮画成了 `X`，tooltip 却写「隐藏这条
 * 变更栏」—— 同一图形在不同行条上还混着 EyeOff 与文本「隐藏」，用户无法从图形
 * 判断点下去是「暂时收起、可自愈重现」还是「关闭并销毁当前视图」。
 *
 * 判据（三条，全部静态可判）：
 *   ① `lucide` 的 `X` 不得带隐藏语义：`aria-label` / `title` / `label` 命中
 *      「隐藏 / 收起 / hide / dismiss / snooze」，或 `onClick` / `onPointerDown`
 *      的处理表达式命中同一词表（如 `dismissChanges(...)`），即红。
 *   ② 业务行条不得直接 `import { EyeOff } from 'lucide-react'` —— 必须走唯一
 *      原语 `RailHideIcon` / `RailDismissButton`，否则图标尺寸与可访问名会再次
 *      各写一份（扫描面只为叶子 Rail 文件；容器里可能还有与 Rail 无关的 EyeOff）。
 *   ③ 带隐藏语义的按钮元素必须是 `RailDismissButton`；基础件（移动端左滑胶囊）
 *      允许自带 `<button>`，但子树内必须含 `RailHideIcon`。
 *
 * 扫描面刻意**显式登记**（文件名含 Rail/Pill 不能自动推导：OpenInRail 等是别的
 * 组件）。新增行条时必须同步登记，否则它不在守卫面内。
 *
 * 已知盲区（取舍，非漏报）：只认 JSX 字面属性；把处理函数先赋给
 * `const close = () => dismissChanges(...)` 再 `onClick={close}` 的写法无法静态
 * 追踪（命中路径仍有 ③ 兜底：按钮本身带隐藏语义时仍要求原语）。
 */
const U9_LEAF_FILES = [
  // 桌面行条（输入框上方 TopRails）
  'src/renderer/src/components/ChangesBar.tsx',
  'src/renderer/src/components/PlanWidget.tsx',
  'src/renderer/src/components/ShadowGitRail.tsx',
  'src/renderer/src/components/SwarmRail.tsx',
  'src/renderer/src/components/TowerRail.tsx',
  'src/renderer/src/components/ContextOverflowRail.tsx',
  'src/renderer/src/components/BackgroundRail.tsx',
  'src/renderer/src/components/WorkflowRail.tsx',
  'src/renderer/src/components/CronRail.tsx',
  'src/renderer/src/components/WorktreeMergeBar.tsx',
  'src/renderer/src/components/race/RaceStatusPill.tsx',
  // 移动端行条
  'mobile/src/components/SwipeRail.tsx',
  'mobile/src/components/ChangesStatusPill.tsx',
  'mobile/src/components/PlanWidget.tsx',
  'mobile/src/components/ShadowGitPill.tsx',
  'mobile/src/components/SwarmPill.tsx',
  'mobile/src/components/TowerPill.tsx',
  'mobile/src/components/ContextOverflowPill.tsx',
  'mobile/src/components/BackgroundRailPill.tsx',
  'mobile/src/components/WorkflowRailPill.tsx',
  'mobile/src/components/CronRail.tsx',
  'mobile/src/components/LiveScreenPill.tsx',
  'mobile/src/components/GoalStatusPill.tsx',
  'mobile/src/components/RaceStatusPill.tsx',
  'mobile/src/components/WorktreeMergePill.tsx',
  'mobile/src/components/QueueRailPill.tsx',
];
const U9_CONTAINER_FILES = [
  // 桌面 TopRails 的装配点（QueuePanel / GoalBar 仍内联在 Composer.tsx）
  'src/renderer/src/components/Composer.tsx',
  // 移动端 rails 容器（worktree 合流 / 队列等仍在页面内联）
  'mobile/src/pages/SessionPage.tsx',
];
const U9_SEMANTIC_ATTRS = new Set(['aria-label', 'title', 'label']);
const U9_HANDLER_ATTRS = new Set(['onClick', 'onPointerDown']);
/** 可能承载「隐藏动作」的按钮型标签：`X`/`EyeOff` 图标本身不是按钮，交给 ①/②。 */
const U9_BUTTONISH_TAGS = new Set(['button', 'IconButton', 'IconBtn']);
const U9_DISMISS_TEXT_RE = /隐藏|收起|hide|dismiss|snooze/i;
const U9_DISMISS_HANDLER_RE = /隐藏|收起|hide|dismiss|snooze/i;

/** 从 lucide-react 的命名导入里收集某个图标的本地名（支持 `X as Close`）。 */
function u9LucideLocals(sf, importedName) {
  const locals = new Set();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (stmt.moduleSpecifier.getText(sf).replace(/['"]/g, '') !== 'lucide-react') continue;
    const named = stmt.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const spec of named.elements) {
      const imported = spec.propertyName?.text ?? spec.name.text;
      if (imported === importedName) locals.add(spec.name.text);
    }
  }
  return locals;
}

/** 处理器表达式去掉注释再判词：`// 先收起本弹层` 不是隐藏动作（Composer 曾误报）。 */
function u9StripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n\r]*/g, '');
}

/** 该 JSX 开标签是否声明了「隐藏动作」语义。 */
function u9IsDismissElement(opening, sf) {
  for (const attr of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText(sf);
    if (!U9_SEMANTIC_ATTRS.has(name) && !U9_HANDLER_ATTRS.has(name)) continue;
    const init = attr.initializer;
    if (!init) continue;
    const raw = init.getText(sf);
    const re = U9_HANDLER_ATTRS.has(name) ? U9_DISMISS_HANDLER_RE : U9_DISMISS_TEXT_RE;
    if (re.test(U9_HANDLER_ATTRS.has(name) ? u9StripComments(raw) : raw)) return true;
  }
  return false;
}

/** 子树（含自身）是否出现某个 JSX 标签。 */
function u9ContainsTag(node, sf, tag) {
  let found = false;
  const scan = (cur) => {
    if (found) return;
    if (ts.isJsxElement(cur) || ts.isJsxSelfClosingElement(cur)) {
      const opening = ts.isJsxElement(cur) ? cur.openingElement : cur;
      if (opening.tagName.getText(sf) === tag) {
        found = true;
        return;
      }
    }
    ts.forEachChild(cur, scan);
  };
  scan(node);
  return found;
}

/** 扫描登记面 → U9 违规（x-dismiss / raw-eyeoff / not-primitive）。 */
export function findRailDismissIconViolations(sources) {
  const hits = [];
  for (const source of sources) {
    const sf = ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const xLocals = u9LucideLocals(sf, 'X');
    const eyeLocals = source.kind === 'leaf' ? u9LucideLocals(sf, 'EyeOff') : new Set();
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const dismiss = u9IsDismissElement(node, sf);
        if (xLocals.has(tag) && dismiss) {
          hits.push({ file: source.path, line, kind: 'x-dismiss', tag });
        }
        if (eyeLocals.has(tag)) {
          hits.push({ file: source.path, line, kind: 'raw-eyeoff', tag });
        }
        if (dismiss && tag !== 'RailDismissButton' && U9_BUTTONISH_TAGS.has(tag)) {
          const element = ts.isJsxOpeningElement(node) ? node.parent : null;
          const hasHideIcon = element ? u9ContainsTag(element, sf, 'RailHideIcon') : false;
          if (!hasHideIcon) hits.push({ file: source.path, line, kind: 'not-primitive', tag });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

/** 读取 U9 声明面；缺失文件必须报红（改名/删除后不得静默缩水，契约 205 ③）。 */
export function loadRailDismissSources() {
  const sources = [];
  const missing = [];
  for (const [kind, files] of [
    ['leaf', U9_LEAF_FILES],
    ['container', U9_CONTAINER_FILES],
  ]) {
    for (const rel of files) {
      const full = join(PKG_ROOT, rel);
      if (!existsSync(full)) {
        missing.push(rel);
        continue;
      }
      sources.push({ path: rel, kind, text: readFileSync(full, 'utf8') });
    }
  }
  return { sources, missing };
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
  // U4 反例自检：覆盖紧凑命名行高、像素行高、数字刻度 leading-4、颜色在前、模板跨片段、
  // 父元素继承窄行高、内联 WebkitLineClamp、以及 pb-0 覆盖 py-3 八种违例形态；
  // 安全行高 / 自带 py-* 缓冲 / 单行 truncate（机制层已根治）不得误报。
  const u4Bad = [
    { path: 'mobile/src/components/Q1.tsx', text: 'export const Q1 = () => <span className="line-clamp-2 text-[12px] leading-snug">glm-5.3</span>;\n' },
    { path: 'src/renderer/src/components/Q2.tsx', text: 'export const Q2 = () => <div className={`line-clamp-2 text-[11.5px] leading-[16px]`} />;\n' },
    { path: 'src/renderer/src/components/Q3.tsx', text: 'export const Q3 = () => <span className="line-clamp-2 text-ink-soft text-[11.5px] leading-4">x</span>;\n' },
    { path: 'src/renderer/src/components/Q4.tsx', text: 'export const Q4 = ({ open }: { open: boolean }) => <div className={`text-[12px] leading-tight ${open ? "block" : "line-clamp-2"}`} />;\n' },
    { path: 'src/renderer/src/components/Q5.tsx', text: 'export const Q5 = () => <button className="text-[12px] leading-snug"><span className="line-clamp-2">x</span></button>;\n' },
    { path: 'src/renderer/src/components/Q6.tsx', text: 'export const Q6 = () => <div className="text-[12px] leading-snug" style={{ display: "-webkit-box", WebkitLineClamp: 2, overflow: "hidden" }}>x</div>;\n' },
    { path: 'src/renderer/src/components/Q7.tsx', text: 'export const Q7 = () => <span className="line-clamp-2 text-xs">x</span>;\n' },
    { path: 'src/renderer/src/components/Q8.tsx', text: 'export const Q8 = () => <p className="line-clamp-2 py-3 pb-0 text-[12px] leading-tight">x</p>;\n' },
  ];
  const u4Good = [
    // line-clamp + 安全行高比 1.5：合法
    { path: 'mobile/src/components/S.tsx', text: 'export const S = () => <span className="line-clamp-2 text-[12px] leading-normal">glm-5.3</span>;\n' },
    // line-clamp + 紧凑行高但自带 py-* / p-* / pb-[2px] 底部内边距（裁剪矩形下移）：合法
    { path: 'src/renderer/src/components/S2.tsx', text: 'export const S2 = () => <p className="line-clamp-2 px-4 py-3 text-[12.5px] leading-[18px]">x</p>;\n' },
    { path: 'src/renderer/src/components/S3.tsx', text: 'export const S3 = () => <p className="line-clamp-2 pb-[2px] text-[12px] leading-tight">x</p>;\n' },
    // 单行 truncate 的纵向裁剪由 .truncate 轴向解耦解除，不再限制行高
    { path: 'mobile/src/components/T.tsx', text: 'export const T = () => <span className="truncate text-[12px] leading-tight">googleapis</span>;\n' },
    // 单独 leading-none 没有截断（不溢出裁剪）：合法
    { path: 'src/renderer/src/components/U.tsx', text: 'export const U = () => <span className="leading-none text-accent">★</span>;\n' },
  ];
  const u4BadHits = findDescenderClips(u4Bad);
  const u4GoodHits = findDescenderClips(u4Good);
  if (u4BadHits.length !== 8) failures.push(`U4 合成违例应命中 8 处，实际 ${u4BadHits.length}`);
  if (u4GoodHits.length !== 0) failures.push(`U4 合成正例不应命中，实际 ${u4GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  // U5 反例自检：逐出口验证（契约 203/205 ①）—— 缺块 / 在 utilities 之前 / 注释伪装 /
  // 放入 @layer / 缺 overflow-x / 缺 overflow-y / 缺 min-width / 重声明 white-space: nowrap 八种形态都必须红。
  const cssGood = '@tailwind utilities;\n/* 注释提及 @tailwind utilities 与 .truncate { overflow: hidden } 不得干扰 */\n.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; }\n';
  const u5Good = checkTruncateAxisDecoupled(() => cssGood);
  if (u5Good.length !== 0) failures.push(`U5 合成正例不应命中，实际 ${u5Good.join(' / ')}`);
  for (const [label, css] of [
    ['完全缺覆写块', '/* 只有主题变量，没有覆写块 */\n@tailwind utilities;\n'],
    ['覆写块在 utilities 之前', '.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; }\n@tailwind utilities;\n'],
    ['注释内伪造覆写块', '@tailwind utilities;\n/* .truncate { min-width: 0; overflow-x: clip; overflow-y: visible; } */\n'],
    ['放入 @layer utilities 内', '@tailwind utilities;\n@layer utilities { .truncate { min-width: 0; overflow-x: clip; overflow-y: visible; } }\n'],
    ['仅缺 overflow-x: clip', '@tailwind utilities;\n.truncate { min-width: 0; overflow-y: visible; }\n'],
    ['仅缺 overflow-y: visible', '@tailwind utilities;\n.truncate { min-width: 0; overflow-x: clip; overflow-y: hidden; }\n'],
    ['仅缺 min-width: 0', '@tailwind utilities;\n.truncate { overflow-x: clip; overflow-y: visible; }\n'],
    ['重声明 white-space: nowrap', '@tailwind utilities;\n.truncate { min-width: 0; overflow-x: clip; overflow-y: visible; white-space: nowrap; }\n'],
  ]) {
    const n = checkTruncateAxisDecoupled(() => css).length;
    if (n === 0) failures.push(`U5 反例未命中：${label}`);
  }

  // U6 反例自检：同元素 truncate + overflow-* 必须命中；拆到两层必须放行。
  const u6Bad = [
    { path: 'src/renderer/src/components/V.tsx', text: 'export const V = () => <span className="truncate overflow-hidden">x</span>;\n' },
  ];
  const u6Good = [
    { path: 'src/renderer/src/components/W.tsx', text: 'export const W = () => <div className="overflow-hidden"><span className="truncate">x</span></div>;\n' },
  ];
  const u6BadHits = findTruncateOverflowConflicts(u6Bad);
  const u6GoodHits = findTruncateOverflowConflicts(u6Good);
  if (u6BadHits.length !== 1) failures.push(`U6 合成违例应命中 1 处，实际 ${u6BadHits.length}`);
  if (u6GoodHits.length !== 0) failures.push(`U6 合成正例不应命中，实际 ${u6GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  // U7 反例自检：限高 grid（max-h-* 或 style.maxHeight，含 mobile/src）+ 纵向溢出但缺 auto-rows-max 必须命中。
  const u7Bad = [
    { path: 'src/renderer/src/components/X1.tsx', text: 'export const X1 = () => <div className="grid grid-cols-4 max-h-[148px] overflow-y-auto gap-2" />;\n' },
    { path: 'mobile/src/components/X2.tsx', text: 'export const X2 = () => <div className="grid grid-cols-4 overflow-y-auto gap-1.5" style={{ maxHeight: 148 }} />;\n' },
  ];
  const u7Good = [
    { path: 'src/renderer/src/components/Y1.tsx', text: 'export const Y1 = () => <div className="grid auto-rows-max grid-cols-4 max-h-[148px] overflow-y-auto gap-2" />;\n' },
    { path: 'src/renderer/src/components/Y2.tsx', text: 'export const Y2 = () => <div className="grid auto-rows-max grid-cols-4 overflow-y-auto gap-1.5" style={{ maxHeight: 148 }} />;\n' },
    // 限高在祖先、网格自身按内容撑高 → 不受挤压，放行
    { path: 'src/renderer/src/components/Z.tsx', text: 'export const Z = () => <div className="grid grid-cols-4 gap-2" />;\n' },
  ];
  const u7BadHits = findSquashedGridTracks(u7Bad);
  const u7GoodHits = findSquashedGridTracks(u7Good);
  if (u7BadHits.length !== 2) failures.push(`U7 合成违例应命中 2 处，实际 ${u7BadHits.length}`);
  if (u7GoodHits.length !== 0) failures.push(`U7 合成正例不应命中，实际 ${u7GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  // U8 反例自检：浮层原语与 fixed/absolute inset-0 遮罩严禁 bg-black/*，column 浮层严禁 modal-backdrop；
  // 非遮罩局部元素（缩略图底衬 / 角标圆钮）与合法 modal-backdrop / bg-transparent 放行。
  const u8Bad = [
    { path: 'src/renderer/src/components/M1.tsx', text: 'export const M1 = () => <OverlaySurface mode="window" className="flex items-center justify-center bg-black/50 backdrop-blur-sm" />;\n' },
    { path: 'src/renderer/src/components/M2.tsx', text: 'export const M2 = ({ s }: { s: string }) => <ColumnOverlay className={`flex bg-black/40 ${s}`} />;\n' },
    { path: 'src/renderer/src/components/M3.tsx', text: 'export const M3 = () => <DialogFrame open onClose={() => {}} backdropClassName="bg-black/30"><div /></DialogFrame>;\n' },
    { path: 'src/renderer/src/components/M4.tsx', text: 'export const M4 = () => <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" />;\n' },
    { path: 'src/renderer/src/components/M5.tsx', text: 'export const M5 = () => <div className="absolute inset-0 z-20 flex bg-black/30" />;\n' },
    { path: 'src/renderer/src/components/M6.tsx', text: 'export const M6 = () => <ColumnOverlay className="flex items-center justify-center modal-backdrop" />;\n' },
    { path: 'src/renderer/src/components/M7.tsx', text: 'export const M7 = () => <OverlaySurface mode="column" className="flex modal-backdrop" />;\n' },
  ];
  const u8Good = [
    { path: 'src/renderer/src/components/N1.tsx', text: 'export const N1 = () => <OverlaySurface mode="window" className="flex items-center justify-center modal-backdrop" />;\n' },
    { path: 'src/renderer/src/components/N2.tsx', text: 'export const N2 = () => <ColumnOverlay className="flex items-center justify-center bg-transparent" />;\n' },
    { path: 'src/renderer/src/components/N3.tsx', text: 'export const N3 = () => <div className="fixed inset-0 z-50 flex items-center justify-center modal-backdrop" />;\n' },
    // 非遮罩元素（无 inset-0 的缩略图黑底、角标按钮）不得误报
    { path: 'src/renderer/src/components/N4.tsx', text: 'export const N4 = () => <div className="flex aspect-video items-center justify-center bg-black/20"><button className="absolute right-0.5 top-0.5 bg-black/60" /></div>;\n' },
  ];
  const u8BadHits = findHardcodedModalBackdrops(u8Bad);
  const u8GoodHits = findHardcodedModalBackdrops(u8Good);
  if (u8BadHits.length !== 7) failures.push(`U8 合成违例应命中 7 处，实际 ${u8BadHits.length}`);
  if (u8GoodHits.length !== 0) failures.push(`U8 合成正例不应命中，实际 ${u8GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  const backdropCssGood = '.modal-backdrop { background-color: rgba(0, 0, 0, 0.10); backdrop-filter: blur(4px); }\n[data-mode=\'dark\'] .modal-backdrop { background-color: rgba(0, 0, 0, 0.45); }\n';
  if (checkModalBackdropCss(() => backdropCssGood).length !== 0) {
    failures.push('U8c CSS 正例不应命中');
  }
  for (const [label, css] of [
    ['缺 .modal-backdrop', '[data-mode=\'dark\'] .modal-backdrop { background-color: rgba(0, 0, 0, 0.45); }'],
    ['浅色 alpha 过高 (0.40)', '.modal-backdrop { background-color: rgba(0, 0, 0, 0.40); backdrop-filter: blur(4px); }\n[data-mode=\'dark\'] .modal-backdrop { background-color: rgba(0, 0, 0, 0.45); }'],
    ['缺 backdrop-filter', '.modal-backdrop { background-color: rgba(0, 0, 0, 0.10); }\n[data-mode=\'dark\'] .modal-backdrop { background-color: rgba(0, 0, 0, 0.45); }'],
    ['缺暗色规则块', '.modal-backdrop { background-color: rgba(0, 0, 0, 0.10); backdrop-filter: blur(4px); }'],
  ]) {
    if (checkModalBackdropCss(() => css).length === 0) {
      failures.push(`U8c CSS 反例未命中：${label}`);
    }
  }

  // U9 反例自检：隐藏动作用 X / 直接 import EyeOff / 自绘隐藏按钮（无原语）必须命中；
  // 弹窗关闭用的 X、RailDismissButton、含 RailHideIcon 的左滑胶囊不得误报。
  const u9Bad = [
    {
      path: 'src/renderer/src/components/BadRailX.tsx',
      kind: 'leaf',
      text: "import { X } from 'lucide-react';\nexport const A = () => <button aria-label=\"隐藏这条行条\" onClick={() => {}}><X size={12} /></button>;\n",
    },
    {
      path: 'src/renderer/src/components/BadXSemantic.tsx',
      kind: 'leaf',
      text: "import { X } from 'lucide-react';\nexport const B = () => <X size={12} title=\"隐藏\" />;\n",
    },
    {
      path: 'src/renderer/src/components/BadEyeOff.tsx',
      kind: 'leaf',
      text: "import { EyeOff } from 'lucide-react';\nexport const C = () => <EyeOff size={12} />;\n",
    },
    {
      path: 'src/renderer/src/components/BadIconButton.tsx',
      kind: 'leaf',
      text: "export const D = () => <IconButton label={t('ctxOverflowDismissHint')}><span /></IconButton>;\n",
    },
  ];
  const u9Good = [
    {
      path: 'src/renderer/src/components/GoodDialogX.tsx',
      kind: 'leaf',
      text: "import { X } from 'lucide-react';\nexport const E = () => <button aria-label={t('close')}><X size={12} /></button>;\n",
    },
    {
      path: 'src/renderer/src/components/GoodDismiss.tsx',
      kind: 'leaf',
      text: "export const F = () => <RailDismissButton label={t('changesDismissHint')} onClick={() => {}} />;\n",
    },
    {
      path: 'mobile/src/components/GoodSwipePill.tsx',
      kind: 'leaf',
      text: "import { RailHideIcon } from './RailDismissButton';\nexport const G = () => <button aria-label={t('railHide')}><RailHideIcon /><span>{t('railHide')}</span></button>;\n",
    },
  ];
  const u9BadHits = findRailDismissIconViolations(u9Bad);
  const u9GoodHits = findRailDismissIconViolations(u9Good);
  if (u9BadHits.length !== 4) failures.push(`U9 合成违例应命中 4 处，实际 ${u9BadHits.length}`);
  if (u9GoodHits.length !== 0) failures.push(`U9 合成正例不应命中，实际 ${u9GoodHits.map((h) => `${h.file}:${h.line}`).join(', ')}`);

  if (failures.length) {
    console.error('ui-guard --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`ui-guard --selftest: OK（U1 ${badHits.length} / U2 ${u2BadHits.length} / U3 ${u3BadHits.length} / U4 ${u4BadHits.length} / U6 ${u6BadHits.length} / U7 ${u7BadHits.length} / U8 ${u8BadHits.length} / U9 ${u9BadHits.length} 处违例命中；U5 8 形态 + U8c 4 形态反例命中；${good.length + u2Good.length + u3Good.length + u4Good.length + u6Good.length + u7Good.length + u8Good.length + u9Good.length} 条正例无误报）`);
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

    // U4：line-clamp（多行截断）降部安全（契约 270）—— 单行 truncate 已由 U5 机制层根治。
    const u4Hits = findDescenderClips(loadU4Sources());
    if (u4Hits.length > 0) {
      console.error('ui-guard: 出现 line-clamp 过窄行高且无底部缓冲（U4：-webkit-line-clamp 的 overflow: hidden 仍会切平 g/j/p/q/y）：');
      for (const h of u4Hits) console.error(`  ${h.file}:${h.line}: class="${h.raw}"`);
      console.error('\n改法：line-clamp 元素行高比需 ≥1.5（leading-normal），或自带 py-*/pb-* 底部内边距把裁剪矩形下移；详见契约 270。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U4 line-clamp 降部裁剪 0 处）');

    // U5：.truncate 轴向解耦机制必须存在于双端样式入口（契约 270 的物理根修复）。
    // 单行 truncate 不再逐点限制行高，靠的就是这条机制 —— 它一旦丢失，
    // 全仓 600+ 处 truncate 会同时回归降部截断，故必须由门禁锚住。
    const u5 = checkTruncateAxisDecoupled();
    if (u5.length > 0) {
      console.error('ui-guard: .truncate 轴向解耦缺失/失效（U5：单行 truncate 会重建贴底裁剪矩形，全仓降部截断回归）：');
      for (const m of u5) console.error(`  ${m}`);
      console.error('\n改法：两份 styles/index.css 的 @tailwind utilities 之后保留：\n  .truncate { min-width: 0; overflow-x: clip; overflow-y: visible; }');
      process.exit(1);
    }
    console.log('ui-guard: OK（U5 .truncate 轴向解耦双端在位）');

    // U6：truncate 与显式 overflow-* 同元素混用 → 与轴向解耦互相覆盖，裁剪意图不明。
    const u6Hits = findTruncateOverflowConflicts(loadU4Sources());
    if (u6Hits.length > 0) {
      console.error('ui-guard: truncate 与 overflow-* 同元素混用（U6：轴向解耦被静默覆盖，裁剪意图不明）：');
      for (const h of u6Hits) console.error(`  ${h.file}:${h.line}: class="${h.raw}"`);
      console.error('\n改法：横向省略只用 truncate；需要裁剪子内容时给**外层**元素加 overflow-hidden，不要与 truncate 写在同一元素上。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U6 truncate+overflow-* 冲突 0 处）');

    // U7：限高 grid 必须显式行轨道（契约 377）。
    const u7Hits = findSquashedGridTracks(loadU4Sources());
    if (u7Hits.length > 0) {
      console.error('ui-guard: 发现限高 grid 缺 auto-rows-max（U7：容器挤压隐式行轨道导致胶囊/卡片下边距消失、g/y 降部裁切）：');
      for (const h of u7Hits) console.error(`  ${h.file}:${h.line}`);
      console.error('\n改法：给 grid 补上 `auto-rows-max`（`grid-auto-rows: max-content`），让行轨道保持内容高度，溢出交给容器内部滚动。\n见：契约 377、「新建会话落地页 PROJECTS 网格限高压缩行轨道根治」提交 eb13375c。');
      process.exit(1);
    }
    console.log('ui-guard: OK（U7 限高 grid 轨道压缩 0 处）');

    // U8：桌面端模态与浮层遮罩守卫（契约 289：禁 bg-black/* 水泥灰硬编码、column 禁 modal-backdrop、CSS 真源完好）。
    const u8Hits = findHardcodedModalBackdrops(loadSources());
    const u8Css = checkModalBackdropCss();
    if (u8Hits.length > 0 || u8Css.length > 0) {
      console.error('ui-guard: 发现桌面端违规弹窗遮罩或 .modal-backdrop 真源损坏（U8 / 契约 289）：');
      for (const h of u8Hits) {
        const hint =
          h.reason === 'U8b-column-modal-backdrop'
            ? '会话列局部浮层（ColumnOverlay / mode="column"）必须保持 bg-transparent 零蒙层，禁止挂 modal-backdrop'
            : '禁止硬编码 bg-black/*（浅色模式下呈水泥灰脏块）；全屏模态改用 modal-backdrop，会话列浮层改用 bg-transparent（或省略由 LayerSurface 自动注入）';
        console.error(`  ${h.file}:${h.line} [${h.reason}]: class="${h.raw}" -> ${hint}`);
      }
      for (const m of u8Css) console.error(`  ${m}`);
      process.exit(1);
    }
    console.log('ui-guard: OK（U8 桌面模态遮罩 bg-black/* 0 处 & .modal-backdrop 真源在位）');

    // U9：Rail 临时隐藏动作只能 EyeOff（X 只属于弹窗/抽屉关闭）。
    const u9 = loadRailDismissSources();
    if (u9.missing.length > 0) {
      console.error('ui-guard: U9 Rail 扫描面的声明文件不存在（改名/删除后必须同步登记，禁止静默缩水）：');
      for (const rel of u9.missing) console.error(`  ${rel}`);
      process.exit(1);
    }
    const u9Hits = findRailDismissIconViolations(u9.sources);
    if (u9Hits.length > 0) {
      console.error('ui-guard: Rail 隐藏动作图标不合规（U9：临时隐藏只能是 EyeOff，X 只用于弹窗/抽屉关闭）：');
      for (const h of u9Hits) {
        const hint =
          h.kind === 'x-dismiss'
            ? '`X` 带隐藏语义 —— 临时隐藏改用 RailDismissButton（EyeOff）；X 只用于真正的弹窗关闭'
            : h.kind === 'raw-eyeoff'
              ? '业务行条直接 import 了 lucide 的 EyeOff —— 改用 RailHideIcon / RailDismissButton（唯一真源）'
              : '隐藏按钮不是 RailDismissButton 且不含 RailHideIcon —— 改为共享原语，禁止自绘';
        console.error(`  ${h.file}:${h.line} [${h.kind}] <${h.tag}>: ${hint}`);
      }
      console.error('\n原语：src/shared-ui/components/RailDismissButton.tsx（桌面/手机同名薄 re-export）。');
      process.exit(1);
    }
    console.log(`ui-guard: OK（U9 Rail 隐藏动作 EyeOff 唯一，扫描 ${u9.sources.length} 个行条文件）`);
  }
}

