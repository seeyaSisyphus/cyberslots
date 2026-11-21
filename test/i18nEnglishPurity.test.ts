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
 *     JSX 文本与 `{…}` 表达式子节点，以及 `title` / `placeholder` / `aria-label` / `alt` /
 *     `label` / `hint` / `description` / `confirmText` 等属性上的字符串或表达式。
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
import { sharedI18nEn } from '../src/shared/i18n/index';

type Dict = Record<string, string>;
const modules = import.meta.glob('../src/renderer/src/i18n/domains/*.ts', { eager: true }) as Record<
  string,
  { en?: Dict }
>;

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff60\u{20000}-\u{2a6df}\uf900-\ufaff]/u;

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
  'message',
  'content',
  'confirmLabel',
  'cancelLabel',
  'secondaryLabel',
  'body',
  'text',
  'subtitle',
  'caption',
  'note',
  'prompt',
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

type LangBranch = 'zh' | 'en';
interface ConditionBranches {
  whenTrue?: LangBranch;
  whenFalse?: LangBranch;
}

function otherLang(lang: LangBranch): LangBranch {
  return lang === 'zh' ? 'en' : 'zh';
}

function requiredBranch(a: LangBranch | undefined, b: LangBranch | undefined): LangBranch | undefined {
  return a && b && a !== b ? undefined : (a ?? b);
}

function possibleBranch(a: LangBranch | undefined, b: LangBranch | undefined): LangBranch | undefined {
  return a === b ? a : undefined;
}

/** 只求证「该分支是否必为中文」；不能证明时保持未知，绝不把英文分支豁免成中文。 */
function conditionBranches(node: ts.Node): ConditionBranches {
  let expr: ts.Expression = node as ts.Expression;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    expr = expr.expression;
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = conditionBranches(expr.operand);
    return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
  }
  if (ts.isIdentifier(expr)) {
    if (expr.text === 'zh' || expr.text === 'isZh') return { whenTrue: 'zh', whenFalse: 'en' };
    if (expr.text === 'isEn') return { whenTrue: 'en', whenFalse: 'zh' };
    return {};
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === 'startsWith') {
    const first = expr.arguments[0];
    if (first && ts.isStringLiteral(first) && (first.text === 'zh' || first.text === 'en')) {
      const lang = first.text as LangBranch;
      return { whenTrue: lang, whenFalse: otherLang(lang) };
    }
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
      const left = conditionBranches(expr.left);
      const right = conditionBranches(expr.right);
      return op === ts.SyntaxKind.AmpersandAmpersandToken
        ? {
            whenTrue: requiredBranch(left.whenTrue, right.whenTrue),
            whenFalse: possibleBranch(left.whenFalse, right.whenFalse),
          }
        : {
            whenTrue: possibleBranch(left.whenTrue, right.whenTrue),
            whenFalse: requiredBranch(left.whenFalse, right.whenFalse),
          };
    }
    const equality =
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken;
    if (!equality) return {};
    const positive = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    const booleanSide = [expr.left, expr.right].find((side) => side.kind === ts.SyntaxKind.TrueKeyword || side.kind === ts.SyntaxKind.FalseKeyword);
    if (booleanSide) {
      const other = booleanSide === expr.left ? expr.right : expr.left;
      const inner = conditionBranches(other);
      const same = (booleanSide.kind === ts.SyntaxKind.TrueKeyword) === positive;
      return same ? inner : { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
    }
    const literal = [expr.left, expr.right].find(
      (side): side is ts.StringLiteral => ts.isStringLiteral(side) && (side.text === 'zh' || side.text === 'en'),
    );
    if (!literal) return {};
    const lang = literal.text as LangBranch;
    return positive
      ? { whenTrue: lang, whenFalse: otherLang(lang) }
      : { whenTrue: otherLang(lang), whenFalse: lang };
  }
  return {};
}

function isReturnOnlyStatement(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  return ts.isBlock(stmt) && stmt.statements.length === 1 && isReturnOnlyStatement(stmt.statements[0]!);
}

/** 节点是否位于显式语言条件的中文分支内（含 `if (isZh) {…}` / else）。 */
function inZhBranch(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur?.parent) {
    const parent = cur.parent;
    if (ts.isConditionalExpression(parent)) {
      const branches = conditionBranches(parent.condition);
      if (parent.whenTrue === cur && branches.whenTrue === 'zh') return true;
      if (parent.whenFalse === cur && branches.whenFalse === 'zh') return true;
    }
    if (ts.isIfStatement(parent)) {
      const branches = conditionBranches(parent.expression);
      if (parent.thenStatement === cur && branches.whenTrue === 'zh') return true;
      if (parent.elseStatement === cur && branches.whenFalse === 'zh') return true;
    }
    if (ts.isBinaryExpression(parent) && parent.right === cur) {
      const left = conditionBranches(parent.left);
      if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && left.whenTrue === 'zh') return true;
      if (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken && left.whenFalse === 'zh') return true;
    }
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      const statements = parent.statements;
      const index = statements.findIndex((stmt) => stmt === cur);
      for (const previous of statements.slice(0, Math.max(0, index))) {
        if (!ts.isIfStatement(previous) || previous.elseStatement || !isReturnOnlyStatement(previous.thenStatement)) continue;
        if (conditionBranches(previous.expression).whenTrue === 'en') return true;
      }
    }
    cur = parent;
  }
  return false;
}

function visibleAttrName(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node;
  while (cur?.parent) {
    const parent = cur.parent;
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === cur) return null;
    if (ts.isCallExpression(parent)) {
      if (ts.isIdentifier(parent.expression) && parent.expression.text === 'showToast' && parent.arguments[0] === cur) {
        return 'showToast';
      }
      if (ts.isPropertyAccessExpression(parent.expression)) {
        const method = parent.expression.name.text;
        if (['includes', 'indexOf', 'startsWith', 'endsWith', 'has', 'hasOwnProperty', 'test'].includes(method)) return null;
      }
    }
    // `meta.title !== '新会话'` 是哨兵比较，不是给用户看的文案。
    if (
      ts.isBinaryExpression(parent) &&
      [
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.LessThanToken,
        ts.SyntaxKind.LessThanEqualsToken,
        ts.SyntaxKind.GreaterThanToken,
        ts.SyntaxKind.GreaterThanEqualsToken,
      ].includes(parent.operatorToken.kind)
    ) {
      return null;
    }
    // 命令式 DOM 写入（`chip.title = \`${path} · 点击预览文件\``）同样会渲染给用户。
    if (ts.isBinaryExpression(parent) && parent.right === cur && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = parent.left.getText();
      if (/\.(title|placeholder|ariaLabel|alt|label|textContent|innerText|innerHTML)$/.test(left)) return left.split('.').pop() ?? left;
    }
    if (ts.isJsxAttribute(parent)) {
      const name = parent.name.getText();
      return VISIBLE_ATTRS.has(name) ? name : null;
    }
    if (ts.isPropertyAssignment(parent)) {
      const name = parent.name.getText().replace(/^['"]|['"]$/g, '');
      return VISIBLE_ATTRS.has(name) ? name : null;
    }
    if ((ts.isJsxElement(parent) || ts.isJsxFragment(parent)) && ts.isJsxExpression(cur)) {
      return 'jsx-expression';
    }
    cur = parent;
  }
  return null;
}

export interface Hit {
  file: string;
  line: number;
  text: string;
  where: string;
}

export function scanSourceText(src: string, file = 'fixture.tsx'): Hit[] {
  if (!CJK.test(src)) return [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];

  const push = (node: ts.Node, text: string, where: string): void => {
    const trimmed = text.trim();
    if (!trimmed || !CJK.test(trimmed)) return;
    if (inZhBranch(node)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    hits.push({ file: relative(process.cwd(), file), line, text: trimmed.slice(0, 120), where });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      push(node, node.text, 'jsx-text');
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const attr = visibleAttrName(node);
      if (attr) push(node, node.text, attr === 'jsx-expression' ? attr : `attr:${attr}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function scanSource(file: string): Hit[] {
  return scanSourceText(readFileSync(file, 'utf8'), file);
}

function isLocalizedExpression(expr: ts.Expression): boolean {
  let current = expr;
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  if (ts.isCallExpression(current)) {
    if (ts.isIdentifier(current.expression) && current.expression.text === 'L') return true;
    if (ts.isPropertyAccessExpression(current.expression)) return isLocalizedExpression(current.expression.expression);
  }
  if (ts.isConditionalExpression(current)) {
    return isLocalizedExpression(current.whenTrue) && isLocalizedExpression(current.whenFalse);
  }
  return false;
}

/** 主进程用户可见出口：L(zh, en) 的英文参数、通知与对话框直接字面量。 */
export function scanMainSourceText(src: string, file = 'main-fixture.ts'): Hit[] {
  if (!CJK.test(src)) return [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: Hit[] = [];
  const push = (node: ts.Node, text: string, where: string): void => {
    if (!CJK.test(text)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    hits.push({ file: relative(process.cwd(), file), line, text: text.trim().slice(0, 120), where });
  };
  const visit = (node: ts.Node): void => {
    if (!ts.isCallExpression(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    if (ts.isIdentifier(node.expression) && node.expression.text === 'L') {
      const en = node.arguments[1];
      if (en && CJK.test(en.getText(sf))) push(en, en.getText(sf), 'main-L:en');
    }
    if (ts.isPropertyAccessExpression(node.expression) || ts.isIdentifier(node.expression)) {
      const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.text;
      const sinkMethods = new Set(['record', 'notify', 'showBubble', 'notifyWithSession', 'notifier', 'showMessageBox', 'showMessageBoxSync', 'showErrorBox', 'addPlanDocument']);
      const fields = sinkMethods.has(method) ? ['title', 'body', 'message', 'detail', 'buttons'] : [];
      const objects = node.arguments.filter(ts.isObjectLiteralExpression);
      for (const object of objects) {
        for (const prop of object.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const name = prop.name.getText().replace(/^['"]|['"]$/g, '');
          if (!fields.includes(name)) continue;
          const value = prop.initializer;
          if (isLocalizedExpression(value)) continue;
          if (!ts.isArrayLiteralExpression(value) && CJK.test(value.getText(sf))) push(value, value.getText(sf), `main-${method}:${name}`);
          if (ts.isArrayLiteralExpression(value)) {
            for (const element of value.elements) {
              if (CJK.test(element.getText(sf))) push(element, element.getText(sf), `main-${method}:${name}`);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function findCjkDictEntries(dict: Dict, prefix = ''): string[] {
  const bad: string[] = [];
  for (const [k, v] of Object.entries(dict)) {
    if (CJK.test(v)) bad.push(`${prefix}${k} => ${v.slice(0, 80)}`);
  }
  return bad;
}

describe('英文版纯净 —— 词典层', () => {
  it('共享基座 sharedI18nEn 零 CJK（含反例自检）', () => {
    expect(Object.keys(sharedI18nEn).length).toBeGreaterThan(200);
    expect(findCjkDictEntries(sharedI18nEn as Dict)).toEqual([]);
    expect(findCjkDictEntries({ ok: 'English only', bad: '包含中文' })).toEqual(['bad => 包含中文']);
  });

  it('手机端 en 词典零 CJK（非空 + 反例）', () => {
    expect(Object.keys(mobileEn).length).toBeGreaterThan(1500);
    expect(findCjkDictEntries(mobileEn as Dict)).toEqual([]);
    expect(findCjkDictEntries({ ok: 'English', bad: '中文' })).toHaveLength(1);
  });

  it('桌面 en 词典零 CJK（逐 domain，非空 + 反例）', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const [path, mod] of Object.entries(modules)) {
      const entries = Object.entries(mod.en ?? {});
      checked += entries.length;
      bad.push(...findCjkDictEntries(mod.en ?? {}, `${path}: `));
    }
    expect(checked).toBeGreaterThan(2000);
    expect(bad).toEqual([]);
    expect(findCjkDictEntries({ ok: 'English', bad: '中文' }, 'fixture: ')).toHaveLength(1);
  });
});

describe('英文版纯净 —— 源码层（用户可见位置不得硬编码中文）', () => {
  const rendererFiles = walk(join(process.cwd(), 'src/renderer/src'));
  const mobileFiles = walk(join(process.cwd(), 'mobile/src'));
  const sharedUiFiles = walk(join(process.cwd(), 'src/shared-ui'));
  const files = [...rendererFiles, ...mobileFiles, ...sharedUiFiles];

  it('扫描面按根非空（防路径改窄导致假绿）', () => {
    expect(rendererFiles.length).toBeGreaterThan(300);
    expect(mobileFiles.length).toBeGreaterThan(200);
    expect(sharedUiFiles.length).toBeGreaterThan(20);
  });

  it('JSX 文本与可见属性零硬编码中文', () => {
    const hits = files.flatMap(scanSource);
    const formatted = hits.map((h) => `${h.file}:${h.line} [${h.where}] ${h.text}`);
    expect(formatted).toEqual([]);
  });

  it('反例自检：表达式属性 / JSX 表达式子节点 / 否定语言分支必红，合法中文支放行', () => {
    expect(scanSourceText("export const x = <div title={'硬编码中文'} />;").map((h) => h.where)).toEqual([
      'attr:title',
    ]);
    expect(scanSourceText('export const x = <div>{\'硬编码中文\'}</div>;').map((h) => h.where)).toEqual([
      'jsx-expression',
    ]);
    expect(scanSourceText("showToast({ message: '硬编码中文' });").map((h) => h.where)).toEqual(['attr:message']);
    expect(scanSourceText("showToast('硬编码中文');").map((h) => h.where)).toEqual(['attr:showToast']);
    expect(scanSourceText("el.textContent = '硬编码中文';").map((h) => h.where)).toEqual(['attr:textContent']);
    expect(scanSourceText('export const x = <div title={`硬编码中文 ${name}`} />;')).toHaveLength(1);
    expect(scanSourceText("export const x = <div>{!isZh ? '硬编码中文' : 'English'}</div>;")).toHaveLength(1);
    expect(scanSourceText("export const x = <div>{!(lang === 'zh') ? '硬编码中文' : 'English'}</div>;")).toHaveLength(1);
    expect(scanSourceText("export const x = <div>{!isZh && <span>硬编码中文</span>}</div>;")).toHaveLength(1);
    expect(scanSourceText("export const x = <div>{isZh === false ? '硬编码中文' : 'English'}</div>;")).toHaveLength(1);
    expect(scanSourceText("function f() { if (!isZh) return <div>硬编码中文</div>; return null; }")).toHaveLength(1);

    const valid = [
      "export const x = <div title={isZh ? '中文' : 'English'} />;",
      "export const x = <div>{!isZh ? 'English' : '中文'}</div>;",
      "export const x = <div>{lang === 'en' ? 'English' : '中文'}</div>;",
      "export const x = <div>{lang !== 'en' ? '中文' : 'English'}</div>;",
      "export const x = <div>{zh ? `总归档: ${count}` : `Total: ${count}`}</div>;",
      "export const x = <div className={'中文不是可见文案'}>{meta.title !== '新会话' ? t('title') : null}</div>;",
      "export const x = <div>{isZh && <span>中文</span>}</div>;",
      "export const x = <div>{isZh === true ? '中文' : 'English'}</div>;",
      "export const x = <div>{locale.startsWith('zh') ? '中文' : 'English'}</div>;",
      "export const x = <div>{list.includes('中文') ? t('yes') : t('no')}</div>;",
      "export const x = <div>{obj['中文']}</div>;",
      "function f() { if (!isZh) return null; return <div>中文</div>; }",
    ];
    for (const src of valid) expect(scanSourceText(src), src).toEqual([]);
  });
});

describe('英文版纯净 —— 主进程与 HTML 用户可见出口', () => {
  it('主进程 L(zh, en) 英文参数与通知/对话框直接字面量零 CJK', () => {
    const files = walk(join(process.cwd(), 'src/main'));
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((file) => scanMainSourceText(readFileSync(file, 'utf8'), file));
    expect(hits.map((h) => `${h.file}:${h.line} [${h.where}] ${h.text}`)).toEqual([]);
  });

  it('主进程反例：英文参数 / 通知 / 对话框中文必红，合法中英分支放行', () => {
    expect(scanMainSourceText("L('中文', 'English');")).toEqual([]);
    expect(scanMainSourceText("L('中文', '中文');").map((h) => h.where)).toEqual(['main-L:en']);
    expect(scanMainSourceText("notificationCenter().record({ title: '中文', body: 'x' });").map((h) => h.where)).toEqual([
      'main-record:title',
    ]);
    expect(scanMainSourceText("dialog.showMessageBox({ message: '中文', buttons: ['确定'] });")).toHaveLength(2);
  });

  it('HTML 标题为中性品牌，双端 documentElement.lang 随语言切换', () => {
    expect(CJK.test(readFileSync(join(process.cwd(), 'src/renderer/index.html'), 'utf8'))).toBe(false);
    const app = readFileSync(join(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8');
    expect(app).toContain("document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'");
    expect(app).toContain("document.title = 'CyberSlots'");
    const mobileApp = readFileSync(join(process.cwd(), 'mobile/src/App.tsx'), 'utf8');
    expect(mobileApp).toContain("document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'");
    expect(mobileApp).toContain("document.title = 'CyberSlots Remote'");
  });

  it('SlotBot 气泡窗静态 HTML 与动态词典英文值零 CJK，主进程实时传语言', () => {
    const bubble = readFileSync(join(process.cwd(), 'resources/slotbot/bubble.html'), 'utf8');
    const visible = bubble
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '');
    expect(CJK.test(visible)).toBe(false);
    const enValues = [...bubble.matchAll(/en:\s*'([^']*)'/g)].map((m) => m[1]!);
    expect(enValues.length).toBeGreaterThan(5);
    expect(enValues.filter((value) => CJK.test(value))).toEqual([]);
    expect(bubble).toContain("document.documentElement.lang = LANG === 'en' ? 'en' : 'zh-CN'");

    const host = readFileSync(join(process.cwd(), 'src/main/pet/PetBubbleWindow.ts'), 'utf8');
    expect(host).toContain("query: { lang: this.settings.get().language }");
    expect(host).toContain("this.win.webContents.send('pet:bubble-language', next.language)");
  });
});

export function scanPopupEnglishDictionary(src: string): { checked: number; bad: string[] } {
  const sf = ts.createSourceFile('popup-main.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const bad: string[] = [];
  let checked = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'I18N' && node.initializer) {
      let obj: ts.Expression = node.initializer;
      while (ts.isAsExpression(obj) || ts.isSatisfiesExpression(obj) || ts.isParenthesizedExpression(obj)) {
        obj = obj.expression;
      }
      if (ts.isObjectLiteralExpression(obj)) {
        for (const prop of obj.properties) {
          if (ts.isPropertyAssignment(prop) && prop.name.getText().replace(/['"]/g, '') === 'en' && ts.isObjectLiteralExpression(prop.initializer)) {
            for (const entry of prop.initializer.properties) {
              if (!ts.isPropertyAssignment(entry)) {
                bad.push(`${entry.getText(sf).slice(0, 60)} => 非普通属性，禁止 shorthand / spread 绕过`);
                continue;
              }
              if (ts.isPropertyAssignment(entry)) {
                if (ts.isStringLiteral(entry.initializer) || ts.isNoSubstitutionTemplateLiteral(entry.initializer)) {
                  checked += 1;
                  if (CJK.test(entry.initializer.text)) bad.push(`${entry.name.getText()} => ${entry.initializer.text}`);
                } else {
                  bad.push(`${entry.name.getText()} => 非静态字面量，无法证明英文纯净`);
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { checked, bad };
}

/**
 * 内置浏览器弹出窗 chrome 页有自己的小词典（`src/renderer/src/popup/main.ts` 的 `I18N`），
 * 与渲染层 i18n 生命周期独立、不能 import（模块顶层直接操作 DOM）。这里按 AST 取
 * `I18N.en` 的字面量值做同一口径的纯净检查。
 */
describe('英文版纯净 —— 弹出窗内置词典', () => {
  it('popup 的 I18N.en 零 CJK（as const 解包 + 反例）', () => {
    const file = join(process.cwd(), 'src/renderer/src/popup/main.ts');
    const result = scanPopupEnglishDictionary(readFileSync(file, 'utf8'));
    expect(result.checked).toBeGreaterThan(30);
    expect(result.bad).toEqual([]);

    const fixture = scanPopupEnglishDictionary(
      "const I18N = { en: { ok: 'OK', bad: '中文' }, zh: { ok: '好' } } as const;",
    );
    expect(fixture.checked).toBe(2);
    expect(fixture.bad).toEqual(['bad => 中文']);
    const interpolated = scanPopupEnglishDictionary(
      'const I18N = { en: { ok: `中文 ${name}` }, zh: {} } as const;',
    );
    expect(interpolated.checked).toBe(0);
    expect(interpolated.bad).toEqual(['ok => 非静态字面量，无法证明英文纯净']);
    const shorthand = scanPopupEnglishDictionary('const back = "Back"; const I18N = { en: { back }, zh: {} } as const;');
    expect(shorthand.bad[0]).toContain('非普通属性');
    const spread = scanPopupEnglishDictionary('const base = { ok: "OK" }; const I18N = { en: { ...base }, zh: {} } as const;');
    expect(spread.bad[0]).toContain('非普通属性');
  });
});
