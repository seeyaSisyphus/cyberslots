/**
 * 英文版纯净门禁 —— 英文界面里不允许出现中文。
 *
 * 用户口径（2026-11-18）：「中文版里可以有英文，中文版不改；英文版里不能有中文」。
 * 本门禁守两层：
 *
 *  1. **词典层**：桌面 `i18n/domains/*.ts` 的 `en` 对象、手机端 `mobile/src/i18n/en.ts`
 *     的每个值都不许含 CJK。语言选择器里的「简体中文」也算 —— 英文界面应显示
 *     `Chinese (Simplified)`，中文界面仍显示「简体中文」（zh 词典不受影响）。
 *  2. **源码层**：桌面渲染层与手机端组件里，**用户可见**的位置不许硬编码中文 ——
 *     JSX 文本节点，以及 `title` / `placeholder` / `aria-label` / `alt` / `label` /
 *     `hint` / `description` / `confirmText` 等属性上的字符串。
 *
 * 例外只有一类：`lang === 'zh' ? '中文' : 'English'` 这种**显式语言分支**里的中文
 * （中文版专用分支，英文版永远走另一支）。注释、日志、发给 AI 的提示词、正则、
 * className / data-testid / localStorage key 不算用户可见文案，门禁不看。
 *
 * 之所以要机器守：这类漏网文案在中文界面里永远看不出来，只有英文用户会撞见；
 * 而它又不会报错、不会崩，靠人眼巡检必然复发（本轮实测手机端标题菜单 7 条、
 * 全仓 500+ 条硬编码中文即由此漏出）。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { en as mobileEn } from '../mobile/src/i18n/en';

type Dict = Record<string, string>;
const modules = import.meta.glob('../src/renderer/src/i18n/domains/*.ts', { eager: true }) as Record<
  string,
  { en?: Dict }
>;

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff60]/;

/** 用户可见的 JSX 属性名（其余属性如 className / data-* 不看）。 */
const VISIBLE_ATTRS = new Set([
  'title',
  'placeholder',
  'aria-label',
  'aria-description',
  'alt',
  'label',
  'hint',
  'description',
  'confirmText',
  'emptyText',
  'tooltip',
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'i18n', 'test-utils', 'log', '__snapshots__']);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

/** 条件表达式 / if 条件是否在判「中文分支」。 */
function isZhCondition(node: ts.Node, sf: ts.SourceFile): boolean {
  return /===\s*['"]zh['"]|!==\s*['"]en['"]|\bisZh\b/.test(node.getText(sf));
}

/** 条件是否在判「非英文」分支（`lang === 'en' ? … : '中文'` 的 else 支就是中文支）。 */
function isEnCondition(node: ts.Node, sf: ts.SourceFile): boolean {
  return /===\s*['"]en['"]|!==\s*['"]zh['"]/.test(node.getText(sf));
}

/** 节点是否位于 `lang === 'zh' ? … : …` 的中文分支内（含 `if (isZh) {…}`）。 */
function inZhBranch(node: ts.Node, sf: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node;
  while (cur?.parent) {
    const parent = cur.parent;
    if (ts.isConditionalExpression(parent) && parent.whenTrue === cur && isZhCondition(parent.condition, sf)) {
      return true;
    }
    if (ts.isIfStatement(parent) && parent.thenStatement === cur && isZhCondition(parent.expression, sf)) {
      return true;
    }
    // `lang === 'en' ? 'English' : '中文'` —— 中文在 else 支，同样只服务中文版。
    if (ts.isConditionalExpression(parent) && parent.whenFalse === cur && isEnCondition(parent.condition, sf)) {
      return true;
    }
    cur = parent;
  }
  return false;
}

function visibleAttrName(node: ts.StringLiteralLike): string | null {
  let cur: ts.Node | undefined = node;
  while (cur?.parent) {
    const parent = cur.parent;
    // 命令式 DOM 写入（`chip.title = \`${path} · 点击预览文件\``）同样会渲染给用户。
    if (ts.isBinaryExpression(parent) && parent.right === cur && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = parent.left.getText();
      if (/\.(title|placeholder|ariaLabel|alt|label)$/.test(left)) return left.split('.').pop() ?? left;
    }
    if (ts.isJsxAttribute(parent)) {
      const name = parent.name.getText();
      return VISIBLE_ATTRS.has(name) ? name : null;
    }
    if (ts.isPropertyAssignment(parent)) {
      const name = parent.name.getText().replace(/^['"]|['"]$/g, '');
      return VISIBLE_ATTRS.has(name) ? name : null;
    }
    if (ts.isJsxExpression(parent) || ts.isJsxElement(parent) || ts.isJsxFragment(parent)) return null;
    cur = parent;
  }
  return null;
}

interface Hit {
  file: string;
  line: number;
  text: string;
  where: string;
}

function scanSource(file: string): Hit[] {
  const src = readFileSync(file, 'utf8');
  if (!CJK.test(src)) return [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];

  const push = (node: ts.Node, text: string, where: string): void => {
    const trimmed = text.trim();
    if (!trimmed || !CJK.test(trimmed)) return;
    if (inZhBranch(node, sf)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    hits.push({ file: relative(process.cwd(), file), line, text: trimmed.slice(0, 120), where });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      push(node, node.text, 'jsx-text');
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const attr = visibleAttrName(node);
      if (attr) push(node, node.text, `attr:${attr}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('英文版纯净 —— 词典层', () => {
  it('手机端 en 词典零 CJK', () => {
    const bad = Object.entries(mobileEn as Dict).filter(([, v]) => CJK.test(v));
    expect(bad).toEqual([]);
  });

  it('桌面 en 词典零 CJK（逐 domain）', () => {
    const bad: string[] = [];
    for (const [path, mod] of Object.entries(modules)) {
      for (const [key, value] of Object.entries(mod.en ?? {})) {
        if (CJK.test(value)) bad.push(`${path}: ${key} => ${value.slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('英文版纯净 —— 源码层（用户可见位置不得硬编码中文）', () => {
  const files = [...walk(join(process.cwd(), 'src/renderer/src')), ...walk(join(process.cwd(), 'mobile/src'))];

  it('扫描面非空（防路径写错导致假绿）', () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it('JSX 文本与可见属性零硬编码中文', () => {
    const hits = files.flatMap(scanSource);
    const formatted = hits.map((h) => `${h.file}:${h.line} [${h.where}] ${h.text}`);
    expect(formatted).toEqual([]);
  });
});

/**
 * 内置浏览器弹出窗 chrome 页有自己的小词典（`src/renderer/src/popup/main.ts` 的 `I18N`），
 * 与渲染层 i18n 生命周期独立、不能 import（模块顶层直接操作 DOM）。这里按 AST 取
 * `I18N.en` 的字面量值做同一口径的纯净检查。
 */
describe('英文版纯净 —— 弹出窗内置词典', () => {
  it('popup 的 I18N.en 零 CJK', () => {
    const file = join(process.cwd(), 'src/renderer/src/popup/main.ts');
    const src = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const bad: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.name.getText() === 'I18N' && node.initializer) {
        let obj = node.initializer;
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText().replace(/['"]/g, '') === 'en' && ts.isObjectLiteralExpression(prop.initializer)) {
              for (const entry of prop.initializer.properties) {
                if (ts.isPropertyAssignment(entry) && (ts.isStringLiteral(entry.initializer) || ts.isNoSubstitutionTemplateLiteral(entry.initializer))) {
                  if (CJK.test(entry.initializer.text)) bad.push(`${entry.name.getText()} => ${entry.initializer.text}`);
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(bad).toEqual([]);
  });
});
