/**
 * rails.conformance — 输入框上方行条栈的**架构不变量**（契约 80 / 443 / 492）。
 *
 * 背景：行条的同一批事实曾被平行维护多份 ——
 *   · 可见性枚举（容器空壳守卫）一份、`separator={!!a || !!b || ...}` 前缀 OR 链十份、
 *     渲染顺序一份；插一条行条要同步改 O(n) 处，漏一处就是「幽灵空壳」或「双重粗线」；
 *   · 行条行壳（34px / px-3 / 按压反馈 / 20px 图标槽 / 微箭头）在每个 pill 里各抄一遍，
 *     于是「去掉点击背景色」要扫 11 个文件（2026-10 实测）。
 *
 * 本文件把收口结果钉成判据（纯源码判据 + 反例自检，契约 203「测试必须能红」）：
 *   1. 行条行壳唯一实现 = `mobile/src/components/RailRow.tsx`（含按压反馈口径）；
 *   2. 行条文件不得再内联单向顶线字面量（唯一来源 `RAIL_TOP_LINE`）；
 *   3. 每个移动端行条主行都必须真实渲染 <RailHeaderRow>，且不得把 ChevronRight 塞进 RailIconSlot；
 *   4. 两端各只有一份行条栈注册表（`railSlots` + `<RailStack>`），且不再手写 separator OR 链；
 *   5. 顺序 = 数组下标（契约 80 的期望序列在此显式冻结）；
 *   6. `RailStack` 是 shared-ui 唯一实现，两端只是薄包装器。
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  DESKTOP_TOP_RAIL_ORDER,
  MOBILE_TOP_RAIL_ORDER,
  TOP_RAIL_SPECS,
  TOP_RAIL_TIERS,
  type TopRailSpec,
} from '../../src/shared/topRailsRegistry';
import { DESKTOP_RAIL_ALIGNMENT } from '../../src/renderer/src/test-utils/railAlignment';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 移动端行条全部落位文件（行壳 / 顶线 / 分隔线判据的作用面）。 */
const MOBILE_RAIL_FILES = [
  'mobile/src/components/BackgroundRailPill.tsx',
  'mobile/src/components/ChangesStatusPill.tsx',
  'mobile/src/components/ContextOverflowPill.tsx',
  'mobile/src/components/CronRail.tsx',
  'mobile/src/components/GoalStatusPill.tsx',
  'mobile/src/components/InterruptedResumePill.tsx',
  'mobile/src/components/LiveScreenPill.tsx',
  'mobile/src/components/PlanWidget.tsx',
  'mobile/src/components/QueueRailPill.tsx',
  'mobile/src/components/RaceStatusPill.tsx',
  'mobile/src/components/SessionLinkLoopPill.tsx',
  'mobile/src/components/ShadowGitPill.tsx',
  'mobile/src/components/SwipeRail.tsx',
  'mobile/src/components/SwarmPill.tsx',
  'mobile/src/components/TowerPill.tsx',
  'mobile/src/components/WorkflowRailPill.tsx',
  'mobile/src/components/WorktreeMergePill.tsx',
  'mobile/src/pages/SessionPage.tsx',
] as const;

/** 必须走行条壳的「行条组件」本身（SessionPage / SwipeRail 是容器，不在列）。 */
const MOBILE_RAIL_COMPONENTS = MOBILE_RAIL_FILES.filter(
  (f) => !f.endsWith('/SessionPage.tsx') && !f.endsWith('/SwipeRail.tsx'),
);

/** 挂载在专页抽屉底部的嵌入式行条（不属于 SessionPage top rail 槽位，但共用 ./RailRow 壳原语与一致契约）。 */
const MOBILE_EMBEDDED_RAIL_FILES = ['mobile/src/components/RaceSteerRail.tsx'] as const;

const ROW_SHELL = 'mobile/src/components/RailRow.tsx';
const ROW_HEIGHT = 'min-h-[34px]';
const TOP_LINE_LITERAL = '1px solid color-mix(in srgb, var(--line) 40%, transparent)';
const RAIL_ROW_IMPORT = /from '\.\/RailRow'/;

/**
 * 剥掉注释再判：本文件守护的这些口径**在注释里被反复说明**（「严禁 active:bg-*」之类），
 * 不剥会被自己的文档打成违规 —— 判据必须只看真实代码位置。
 */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

// ---------------------------------------------------------------- 纯判据（可反例自检）

interface HeaderRowInfo {
  node: ts.JsxOpeningLikeElement;
  attrs: Map<string, ts.JsxAttribute>;
}

function headerRowsOf(sf: ts.SourceFile): HeaderRowInfo[] {
  const rows: HeaderRowInfo[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningLikeElement(node) && node.tagName.getText(sf) === 'RailHeaderRow') {
      const attrs = new Map<string, ts.JsxAttribute>();
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop)) attrs.set(prop.name.text, prop);
      }
      rows.push({ node, attrs });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return rows;
}

function tsxSource(file: string, src: string): ts.SourceFile {
  return ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function hasJsxTag(
  node: ts.Node,
  sf: ts.SourceFile,
  tagName: string,
  bindings?: ReadonlyMap<string, readonly ts.Expression[]>,
  seen = new Set<string>(),
): boolean {
  if (ts.isJsxOpeningLikeElement(node) && node.tagName.getText(sf) === tagName) return true;
  if (ts.isIdentifier(node) && bindings) {
    const initializers = bindings.get(node.text);
    if (!initializers || seen.has(node.text)) return false;
    seen.add(node.text);
    return initializers.some((initializer) => hasJsxTag(initializer, sf, tagName, bindings, new Set(seen)));
  }
  return ts.forEachChild(node, (child) => hasJsxTag(child, sf, tagName, bindings, seen)) ?? false;
}

function uniqueJsxBindings(sf: ts.SourceFile): Map<string, ts.Expression[]> {
  const values = new Map<string, ts.Expression[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = values.get(node.name.text) ?? [];
      list.push(node.initializer);
      values.set(node.name.text, list);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return values;
}

function attrHasRealValue(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr?.initializer) return false;
  if (ts.isStringLiteral(attr.initializer)) return true;
  if (ts.isJsxExpression(attr.initializer)) {
    let expr = attr.initializer.expression;
    while (expr && (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr))) {
      expr = expr.expression;
    }
    if (!expr || expr.kind === ts.SyntaxKind.UndefinedKeyword || expr.kind === ts.SyntaxKind.NullKeyword) return false;
    if (ts.isIdentifier(expr) && expr.text === 'undefined') return false;
    if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.VoidToken && expr.operand.kind === ts.SyntaxKind.NumericLiteral) return false;
    return true;
  }
  return false;
}

function jsxAttrValues(attr: ts.JsxAttribute | undefined): Array<'none' | 'chevron' | 'unknown'> {
  if (!attr?.initializer) return ['chevron'];
  const literalValues = (expr: ts.Expression): Array<'none' | 'chevron' | 'unknown'> => {
    let current = expr;
    while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current)) {
      current = current.expression;
    }
    if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
      return [current.text === 'none' ? 'none' : current.text === 'chevron' ? 'chevron' : 'unknown'];
    }
    if (ts.isConditionalExpression(current)) {
      return [...literalValues(current.whenTrue), ...literalValues(current.whenFalse)];
    }
    if (ts.isIdentifier(current) && current.text === 'undefined') return ['chevron'];
    return ['unknown'];
  };
  if (ts.isStringLiteral(attr.initializer)) return [attr.initializer.text === 'none' ? 'none' : attr.initializer.text === 'chevron' ? 'chevron' : 'unknown'];
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) return literalValues(attr.initializer.expression);
  return ['unknown'];
}

type RegistryDeclaration =
  | { kind: 'desktop' | 'mobile'; node: ts.ObjectLiteralExpression }
  | { kind: 'array'; node: ts.ArrayLiteralExpression };

function registryDeclaration(src: string, file = 'registry.tsx'): { sf: ts.SourceFile; declaration: RegistryDeclaration | null } {
  const sf = tsxSource(file, src);
  let declaration: RegistryDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (declaration || !ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== 'railSlots' || !node.initializer) {
      if (!declaration) ts.forEachChild(node, visit);
      return;
    }
    let init: ts.Expression = node.initializer;
    while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
    if (ts.isArrayLiteralExpression(init)) {
      declaration = { kind: 'array', node: init };
      return;
    }
    if (!ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.arguments.length === 0) return;
    const builder = init.expression.text;
    const kind = builder === 'buildDesktopRailSlots' ? 'desktop' : builder === 'buildMobileRailSlots' ? 'mobile' : null;
    const arg = init.arguments[0];
    if (kind && ts.isObjectLiteralExpression(arg)) declaration = { kind, node: arg };
  };
  visit(sf);
  return { sf, declaration };
}

function registryIds(sf: ts.SourceFile, declaration: RegistryDeclaration): string[] {
  if (declaration.kind !== 'array') {
    return declaration.node.properties.flatMap((prop) =>
      ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? [prop.name.text] : [],
    );
  }
  const ids: string[] = [];
  for (const element of declaration.node.elements) {
    if (ts.isCallExpression(element) && ts.isIdentifier(element.expression) && element.expression.text === 'slot') {
      const first = element.arguments[0];
      if (first && ts.isStringLiteral(first)) ids.push(first.text);
    } else if (ts.isObjectLiteralExpression(element)) {
      for (const prop of element.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'id' && ts.isStringLiteral(prop.initializer)) {
          ids.push(prop.initializer.text);
        }
      }
    }
  }
  return ids;
}

function importBindings(sf: ts.SourceFile): Map<string, string> {
  const imports = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) imports.set(clause.name.text, mod);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) imports.set(spec.name.text, mod);
    }
  }
  return imports;
}

/** ① 行壳口径：34px 行高只许出现在行壳文件里；行壳按压反馈只许 `active:opacity-*`。 */
export function rowShellViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (file === ROW_SHELL) continue;
    if (stripComments(src).includes(ROW_HEIGHT)) bad.push(`${file}: 手抄 34px 行高（应走 RailRow/RailRowButton）`);
  }
  const shell = stripComments(files[ROW_SHELL] ?? '');
  if (!shell.includes('active:opacity-70')) bad.push(`${ROW_SHELL}: 行壳丢失中性按压反馈 active:opacity-70`);
  if (/active:bg-/.test(shell)) bad.push(`${ROW_SHELL}: 行壳不得出点击背景色`);
  if (/hover:bg-/.test(shell)) bad.push(`${ROW_SHELL}: 行壳不得出触屏粘滞 hover 背景色`);
  return bad;
}

/** ② 单向顶线唯一来源：行条文件不得再内联同一串 color-mix 字面量。 */
export function topLineViolations(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file, src]) => file !== ROW_SHELL && stripComments(src).includes(TOP_LINE_LITERAL))
    .map(([file]) => `${file}: 内联了单向顶线字面量（应 import RAIL_TOP_LINE / 用 RailShell）`);
}

/** ③ 行条主行必须真实渲染 RailHeaderRow；ChevronRight 只能由行壳尾槽生成。 */
export function rowShellUsageViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const stripped = stripComments(src);
    if (!RAIL_ROW_IMPORT.test(stripped)) bad.push(`${file}: 未接行条壳（from './RailRow'）`);

    const sf = tsxSource(file, src);
    const bindings = uniqueJsxBindings(sf);
    const rows = headerRowsOf(sf);
    if (rows.length === 0) bad.push(`${file}: 主行未由 <RailHeaderRow> 渲染（只 import / 字符串文本不算）`);
    let reportedChevron = false;
    for (const row of rows) {
      for (const name of ['icon', 'trailing'] as const) {
        const attr = row.attrs.get(name);
        if (attr?.initializer && hasJsxTag(attr.initializer, sf, 'ChevronRight', bindings)) {
          bad.push(`${file}: 不得把 <ChevronRight> 放进 RailHeaderRow.${name}（应走行壳尾槽）`);
          reportedChevron = true;
        }
      }
    }
    const visit = (node: ts.Node): void => {
      if (
        !reportedChevron &&
        ts.isJsxElement(node) &&
        node.openingElement.tagName.getText(sf) === 'RailIconSlot' &&
        hasJsxTag(node, sf, 'ChevronRight', bindings)
      ) {
        bad.push(`${file}: 不得把 <ChevronRight> 放进 <RailIconSlot>（应走 RailHeaderRow 尾槽）`);
        reportedChevron = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return bad;
}

/** ④ 行条栈注册表：两端各一份 `railSlots` + `<RailStack>`，且不再手写 separator OR 链。 */
export function registryViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    const hasRegistry =
      code.includes('const railSlots: RailSlot[] = [') ||
      code.includes('const railSlots: RailSlot[] = buildDesktopRailSlots(') ||
      code.includes('const railSlots: RailSlot[] = buildMobileRailSlots(');
    if (!hasRegistry) bad.push(`${file}: 缺行条栈注册表 railSlots`);
    if (!code.includes('<RailStack slots={railSlots} />')) bad.push(`${file}: 未由 RailStack 渲染注册表`);
    if (/separator=\{[^}]*\|\|/.test(code)) bad.push(`${file}: 仍有手写 separator OR 链（应由 RailStack 推导）`);
  }
  return bad;
}

/**
 * ⑥ 类别图标不被 loading 覆盖且纯净化（契约 49 方案 A）：
 * 1. 类别图标安静常驻，严禁在图标槽（<RailIconSlot> 或 icon={...}）内用 BrandSpinner 顶替类别图标；
 *    右侧操作按钮里的动作确认 spinner（如 GoalStatusPill actionBtn）不受误伤；
 * 2. 行条 Header 处绝不外叠公转星轨（AgentOrbitRing / PlanetOrbit / RailOrbitIcon），彻底消除动态光污染。
 */
export function orbitIconViolations(files: Record<string, string>, _symbol?: string): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const sf = tsxSource(file, src);
    const bindings = uniqueJsxBindings(sf);
    let reportedBrandSpinnerInSlot = false;
    let reportedAgentOrbitInHeader = false;
    let reportedRailOrbitIcon = false;
    let reportedPlanetOrbitInRace = false;

    const visit = (node: ts.Node): void => {
      if (ts.isJsxElement(node)) {
        const tag = node.openingElement.tagName.getText(sf);
        if (tag === 'RailIconSlot' && !reportedBrandSpinnerInSlot && hasJsxTag(node, sf, 'BrandSpinner', bindings)) {
          bad.push(`${file}: RailIconSlot 内禁止用 BrandSpinner 顶替类别图标`);
          reportedBrandSpinnerInSlot = true;
        }
      }
      if (ts.isJsxOpeningLikeElement(node)) {
        const tag = node.tagName.getText(sf);
        if (tag === 'RailOrbitIcon' && !reportedRailOrbitIcon) {
          bad.push(`${file}: 违规使用已废弃的 RailOrbitIcon`);
          reportedRailOrbitIcon = true;
        }
        if (tag === 'PlanetOrbit' && !reportedPlanetOrbitInRace) {
          bad.push(`${file}: 行条 Header 违规叠加 PlanetOrbit`);
          reportedPlanetOrbitInRace = true;
        }
        if (tag === 'RailHeaderRow' || tag === 'RailRowButton' || tag === 'MobileRailHeaderRow') {
          for (const attr of node.attributes.properties) {
            if (!ts.isJsxAttribute(attr) || attr.name.text !== 'icon' || !attr.initializer) continue;
            if (!reportedAgentOrbitInHeader && hasJsxTag(attr.initializer, sf, 'AgentOrbitRing', bindings)) {
              bad.push(`${file}: ${tag} 图标槽违规外叠 AgentOrbitRing`);
              reportedAgentOrbitInHeader = true;
            }
            if (!reportedBrandSpinnerInSlot && hasJsxTag(attr.initializer, sf, 'BrandSpinner', bindings)) {
              bad.push(`${file}: ${tag} icon 槽禁止用 BrandSpinner 顶替类别图标`);
              reportedBrandSpinnerInSlot = true;
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return bad;
}

/** ⑤ 顺序 = 声明式注册表序（契约 80：DESKTOP_TOP_RAIL_ORDER / MOBILE_TOP_RAIL_ORDER 或 railSlots 数组下标）。 */
export function railOrder(src: string): string[] {
  const { sf, declaration } = registryDeclaration(src);
  if (!declaration) return [];
  const ids = registryIds(sf, declaration);
  if (declaration.kind === 'array') return ids;
  const expected = declaration.kind === 'desktop' ? DESKTOP_TOP_RAIL_ORDER : MOBILE_TOP_RAIL_ORDER;
  const keys = new Set(ids);
  return expected.every((k) => keys.has(k)) && keys.size === expected.length && ids.length === expected.length
    ? [...expected]
    : [];
}

// ---------------------------------------------------------------- 判据

describe('rails.conformance · 移动端行条壳与顶线单一真源（契约 443 / 492）', () => {
  it('行条文件不再手抄 34px 行高 / 点击背景色，行壳保留中性按压反馈', () => {
    const files = Object.fromEntries(
      [...MOBILE_RAIL_FILES, ...MOBILE_EMBEDDED_RAIL_FILES, ROW_SHELL].map((f) => [f, read(f)]),
    );
    expect(rowShellViolations(files)).toEqual([]);
  });

  it('单向顶线字面量只出现在 RAIL_TOP_LINE（行条文件一律 import / 走 RailShell）', () => {
    const files = Object.fromEntries(
      [...MOBILE_RAIL_FILES, ...MOBILE_EMBEDDED_RAIL_FILES, ROW_SHELL].map((f) => [f, read(f)]),
    );
    expect(topLineViolations(files)).toEqual([]);
    expect(read(ROW_SHELL)).toContain(`export const RAIL_TOP_LINE = '${TOP_LINE_LITERAL}'`);
  });

  it('每个移动端行条主行都真实渲染 RailHeaderRow，且 ChevronRight 不错放图标槽', () => {
    const files = Object.fromEntries(
      [...MOBILE_RAIL_COMPONENTS, ...MOBILE_EMBEDDED_RAIL_FILES].map((f) => [f, read(f)]),
    );
    expect(rowShellUsageViolations(files)).toEqual([]);
  });

  it('反例自检：判据真的会红（手抄行高 / 出背景色 / 内联顶线 / 未接行壳）', () => {
    const bad = {
      [ROW_SHELL]: "export const RAIL_TOP_LINE = 'x';\nconst cls = 'min-h-[34px] active:opacity-70';\nconst line = '" + TOP_LINE_LITERAL + "';",
      'mobile/src/components/BadPill.tsx': "const cls = 'min-h-[34px]';\nconst line = '" + TOP_LINE_LITERAL + "';",
    };
    expect(rowShellViolations(bad).length).toBeGreaterThan(0);
    expect(topLineViolations(bad).length).toBeGreaterThan(0);
    expect(rowShellUsageViolations(bad).length).toBeGreaterThan(0);
    const importOnly = "import { RailHeaderRow } from './RailRow';\nexport const pill = <RailRow>旧自由 children</RailRow>;";
    expect(
      rowShellUsageViolations({ 'mobile/src/components/ImportOnlyPill.tsx': importOnly }).length,
    ).toBeGreaterThan(0);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/StringOnlyPill.tsx':
          "import { RailHeaderRow } from './RailRow';\nexport const text = '<RailHeaderRow icon={<Activity />} />';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/GoodPill.tsx':
          "import { RailHeaderRow } from './RailRow';\nexport const pill = <RailHeaderRow icon={<Activity />} title=\"后台任务\" />;",
      }),
    ).toEqual([]);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/BadChevronPill.tsx':
          "import { RailHeaderRow, RailIconSlot } from './RailRow';\nexport const pill = <><RailHeaderRow icon={<Activity />} /><RailIconSlot><ChevronRight size={12} /></RailIconSlot></>;",
      }).some((v) => v.includes('ChevronRight')),
    ).toBe(true);
    expect(
      rowShellViolations({
        [ROW_SHELL]: "const cls = 'active:bg-ink/[0.04]';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      rowShellViolations({
        [ROW_SHELL]: "const cls = 'active:opacity-70 hover:bg-bg-hover';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      registryViolations({
        'x.tsx': 'separator={!!mergeBar || !!cronRail}',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadPill.tsx': '<RailIconSlot>{running ? <BrandSpinner size={12} /> : <Infinity />}</RailIconSlot>',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadPillDirect.tsx': '<RailIconSlot><BrandSpinner size={12} /></RailIconSlot>',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadPill2.tsx': '<RailOrbitIcon running><Activity /></RailOrbitIcon>',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'src/renderer/src/components/BadRail.tsx': '<RailHeaderRow icon={<><Activity /><AgentOrbitRing /></>} />',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'src/renderer/src/components/BadRailSpinner.tsx': '<RailHeaderRow icon={busy ? <BrandSpinner size={11} /> : <GitMerge />} />',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadHeaderSpinner.tsx': '<RailHeaderRow icon={<BrandSpinner size={11} />} title="后台任务" />',
      }).length,
    ).toBeGreaterThan(0);
    // 右侧动作钮的 loading 确认状态不得误报
    expect(
      orbitIconViolations({
        'mobile/src/components/OkActionPill.tsx': '<RailRow><RailIconSlot><Target /></RailIconSlot><button>{pending ? <BrandSpinner size={12} /> : <Play />}</button></RailRow>',
      }),
    ).toEqual([]);
    expect(
      registryViolations({ 'x.tsx': 'const other = 1;\nconst view = <RailStack slots={railSlots} />;' }).some((v) =>
        v.includes('缺行条栈注册表'),
      ),
    ).toBe(true);
    expect(
      registryViolations({ 'x.tsx': 'const railSlots: RailSlot[] = [];\nconst view = <div />;' }).some((v) =>
        v.includes('未由 RailStack'),
      ),
    ).toBe(true);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/BadHeaderChevron.tsx':
          "import { RailHeaderRow } from './RailRow';\nexport const pill = <RailHeaderRow icon={<ChevronRight />} title=\"x\" />;",
      }).some((v) => v.includes('RailHeaderRow.icon')),
    ).toBe(true);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/BadBoundChevron.tsx':
          "import { RailHeaderRow } from './RailRow';\nconst arrow = <ChevronRight />;\nexport const pill = <RailHeaderRow icon={arrow} title=\"x\" />;",
      }).some((v) => v.includes('RailHeaderRow.icon')),
    ).toBe(true);
    expect(
      orbitIconViolations({
        'mobile/src/components/BadBinding.tsx':
          'const icon = <BrandSpinner size={11} />;\nexport const pill = <RailHeaderRow icon={icon} title="x" />;',
      }).some((v) => v.includes('icon 槽')),
    ).toBe(true);
    expect(
      rowShellUsageViolations({
        'mobile/src/components/ShadowedChevron.tsx':
          "import { RailHeaderRow } from './RailRow';\nconst icon = <Activity />;\nfunction Pill() { const icon = <ChevronRight />; return <RailHeaderRow icon={icon} title=\"x\" />; }\nexport { Pill };",
      }).some((v) => v.includes('RailHeaderRow.icon')),
    ).toBe(true);
    expect(
      orbitIconViolations({
        'mobile/src/components/RaceStatusPill.tsx': '<RailHeaderRow icon={<><RaceHorseOrbitIcon /><PlanetOrbit /></>} />',
      }).some((v) => v.includes('PlanetOrbit')),
    ).toBe(true);
  });
});

describe('rails.conformance · 两端行条栈注册表（契约 80 / 492）', () => {
  it('移动端 / 桌面端各只有一份 railSlots 注册表，且由 RailStack 渲染', () => {
    const files = {
      'mobile/src/pages/SessionPage.tsx': read('mobile/src/pages/SessionPage.tsx'),
      'src/renderer/src/components/Composer.tsx': read('src/renderer/src/components/Composer.tsx'),
    };
    expect(registryViolations(files)).toEqual([]);
  });

  it('移动端顺序冻结为契约 80 的相对序（数组下标即渲染顺序）', () => {
    expect(railOrder(read('mobile/src/pages/SessionPage.tsx'))).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'tower',
      'swarm',
      'sessionLink',
      'shadow',
      'ctx',
      'changes',
      'goal',
      'live',
      'interrupted',
    ]);
  });

  it('桌面端顺序冻结为契约 80 的相对序（赛马 → Workflow → 塔 → 判拒 → 超窗 → 变更 → 目标）', () => {
    expect(railOrder(read('src/renderer/src/components/Composer.tsx'))).toEqual([
      'merge',
      'cron',
      'queue',
      'plan',
      'race',
      'workflow',
      'background',
      'tower',
      'swarm',
      'sessionLink',
      'shadow',
      'ctx',
      'changes',
      'goal',
    ]);
  });

  it('全部双端行条类别图标永不被 loading 覆盖且纯净化不叠星轨（契约 49 方案 A · 全量覆盖无盲区）', () => {
    const allRailFiles = Object.fromEntries(
      [
        ...MOBILE_RAIL_COMPONENTS,
        ...MOBILE_EMBEDDED_RAIL_FILES,
        ...DESKTOP_RAIL_FILES,
        ...DESKTOP_EMBEDDED_RAIL_FILES,
      ].map((f) => [f, read(f)]),
    );
    expect(orbitIconViolations(allRailFiles)).toEqual([]);
  });

  it('SessionPage.tsx buildMobileRailSlots 实际挂载组件 === MOBILE_RAIL_COMPONENTS（双向一致，无绕过导入）', () => {
    const info = mobileRailSlotsInfo(read('mobile/src/pages/SessionPage.tsx'));
    expect(info.unresolved, '存在无法反查到移动端行条组件的挂载槽').toEqual([]);
    expect(info.ids).toEqual([...MOBILE_TOP_RAIL_ORDER]);
    const mounted = info.files.map((f) => `mobile/src/components/${f}`).sort();
    const expected = [...MOBILE_RAIL_COMPONENTS].sort();
    expect(mounted).toEqual(expected);
    expect(unregisteredMobileRailImporters()).toEqual([]);
    expect(railSlotSpecViolations(read('mobile/src/pages/SessionPage.tsx'), 'mobile')).toEqual([]);
  });

  it('mobileRailSlotsInfo 反例自检：内联/非组件导入必红，且不被 TS 泛型 call<T> 误伤', () => {
    const fake = [
      'const railSlots: RailSlot[] = buildMobileRailSlots({',
      '  merge: { active: true, render: () => <WorktreeMergePill /> },',
      '  cron: { active: false, render: () => { void client.call<RemoteGenericType>("x"); return <SharedRail />; } },',
      '  queue: { active: false, render: () => <InlineRail /> },',
      '});',
      "import { WorktreeMergePill } from '../components/WorktreeMergePill';",
      "import SharedRail from '@shared-ui/components/SharedRail';",
    ].join('\n');
    const info = mobileRailSlotsInfo(fake);
    expect(info.ids).toEqual(['merge', 'cron', 'queue']);
    expect(info.files).toEqual(['WorktreeMergePill.tsx']);
    expect(info.unresolved).toEqual(['SharedRail', 'InlineRail']);
  });

  it('槽位绑定反例：merge/cron 互换、同槽多组件与同文件重复挂载都必红', () => {
    const mobile = [
      "import { CronRail } from '../components/CronRail';",
      "import { WorktreeMergePill } from '../components/WorktreeMergePill';",
      'const railSlots: RailSlot[] = buildMobileRailSlots({',
      '  merge: { active: true, render: () => <CronRail /> },',
      '  cron: { active: true, render: () => <WorktreeMergePill /> },',
      '  queue: { active: true, render: () => <WorktreeMergePill /> },',
      '});',
    ].join('\n');
    const violations = railSlotSpecViolations(mobile, 'mobile');
    expect(violations.some((v) => v.includes('mobile.merge'))).toBe(true);
    expect(violations.some((v) => v.includes('mobile.queue'))).toBe(true);
    expect(violations.some((v) => v.includes('同时挂载'))).toBe(true);

    const desktop = [
      "import CronRail from './CronRail';",
      "import WorktreeMergeBar from './WorktreeMergeBar';",
      'const railSlots: RailSlot[] = buildDesktopRailSlots({',
      '  merge: <CronRail />,',
      '  cron: <WorktreeMergeBar />,',
      '});',
    ].join('\n');
    expect(railSlotSpecViolations(desktop, 'desktop').some((v) => v.includes('desktop.merge'))).toBe(true);
  });

  it('TOP_RAIL_SPECS 跨端行条图标与分叉契约全部在源码落地且反例能红（契约 49 / 80）', () => {
    const desktopMap = Object.fromEntries(
      DESKTOP_RAIL_FILES.map((f) => [f.replace(COMPONENT_DIR, ''), read(f)]),
    );
    const mobileMap = Object.fromEntries(
      MOBILE_RAIL_COMPONENTS.map((f) => [f.replace('mobile/src/components/', ''), read(f)]),
    );
    expect(topRailSpecsViolations(TOP_RAIL_SPECS, desktopMap, mobileMap)).toEqual([]);

    // 反例 1：静默存在双端图标分叉且未登记 divergenceNote 必须红（两端图标各自真实存在，专测 849-854）
    const mutatedDivergence = {
      ...TOP_RAIL_SPECS,
      race: {
        ...TOP_RAIL_SPECS.race,
        mobile: { file: 'RaceStatusPill.tsx', icon: '🏇' },
      },
    };
    expect(
      topRailSpecsViolations(mutatedDivergence, desktopMap, mobileMap).some((v) =>
        v.includes('divergenceNote'),
      ),
    ).toBe(true);

    // 反例 2：桌面端文件里根本没有声明的图标名必须红
    const mutatedMissingIcon = {
      ...TOP_RAIL_SPECS,
      changes: {
        ...TOP_RAIL_SPECS.changes,
        desktop: { file: 'ChangesBar.tsx', icon: 'NonExistentIcon' },
      },
    };
    expect(topRailSpecsViolations(mutatedMissingIcon, desktopMap, mobileMap).length).toBeGreaterThan(0);

    // 反例 3：漏掉槽位规格必须红
    const { cron: _omitted, ...missingSlot } = TOP_RAIL_SPECS;
    expect(topRailSpecsViolations(missingSlot, desktopMap, mobileMap).length).toBeGreaterThan(0);

    // 反例 4：旧图标写在展开区不能掩盖主行 icon 被改坏；幽灵 key 也必须红。
    const hiddenOldIcon = {
      ...desktopMap,
      'ChangesBar.tsx': desktopMap['ChangesBar.tsx']!.replace('<FileDiff size={13}', '<Activity size={13}'),
    };
    expect(topRailSpecsViolations(TOP_RAIL_SPECS, hiddenOldIcon, mobileMap).some((v) => v.includes('changes.desktop'))).toBe(
      true,
    );
    const ghost = { ...TOP_RAIL_SPECS, ghost: TOP_RAIL_SPECS.changes };
    expect(topRailSpecsViolations(ghost, desktopMap, mobileMap).some((v) => v.includes('幽灵槽位 ghost'))).toBe(true);
  });

  it('RailStack 是 shared-ui 唯一实现，两端只是薄 re-export 包装器', () => {
    for (const wrapper of ['src/renderer/src/components/RailStack.tsx', 'mobile/src/components/RailStack.tsx']) {
      const src = read(wrapper);
      expect(src).toContain("from '@shared-ui/components/RailStack'");
      expect(src).not.toContain('function RailStack');
    }
    const shared = read('src/shared-ui/components/RailStack.tsx');
    // 分隔线只能由「可见序号」推导：第一个可见行条不画线，其余各画且只画一条。
    expect(shared).toContain('index > 0');
    expect(shared).toContain('visible.length === 0');
    const registry = JSON.parse(read('scripts/shared-ui-registry.json')) as {
      components: { name: string }[];
    };
    expect(registry.components.some((c) => c.name === 'RailStack')).toBe(true);
  });
});


// ---------------------------------------------------------------- 桌面行条五槽同轴（契约 256 / 441 / 542）

/** 桌面行条源码（登记表的作用面 + 全部行条文件）。 */
const DESKTOP_RAIL_FILES = [
  'src/renderer/src/components/ChangesBar.tsx',
  'src/renderer/src/components/PlanWidget.tsx',
  'src/renderer/src/components/ShadowGitRail.tsx',
  'src/renderer/src/components/BackgroundRail.tsx',
  'src/renderer/src/components/QueuePanel.tsx',
  'src/renderer/src/components/composer/GoalBar.tsx',
  'src/renderer/src/components/race/RaceStatusPill.tsx',
  'src/renderer/src/components/SwarmRail.tsx',
  'src/renderer/src/components/TowerRail.tsx',
  'src/renderer/src/components/ContextOverflowRail.tsx',
  'src/renderer/src/components/CronRail.tsx',
  'src/renderer/src/components/WorktreeMergeBar.tsx',
  'src/renderer/src/components/WorkflowRail.tsx',
  'src/renderer/src/components/sessionLink/SessionLinkLoopRail.tsx',
] as const;

/** 挂载在赛马泳道底部的嵌入式行条（不属于 Composer railSlots，但共用 railRow 原语与五槽对齐/芯片规范）。 */
const DESKTOP_EMBEDDED_RAIL_FILES = ['src/renderer/src/components/race/RaceSteerRail.tsx'] as const;

const ROW_PRIMITIVES = 'src/renderer/src/components/railRow.tsx';
const ROW_LAYOUT = 'src/renderer/src/components/railLayout.ts';
const ROW_PRIMITIVE_IMPORT = /from\s+'(?:\.\.\/|\.\/)railRow'/;
const COMPONENT_DIR = 'src/renderer/src/components/';

/**
 * 行壳里才允许出现的几何字面量：行条文件再写一次就是「第二套几何」。
 * 2026-11-11 审核补面：`pl-9 pr-8`（提示列必须走 `<RailHint>`）。
 */
const SHELL_LITERALS = [
  'pl-3 pr-3',
  'pl-3 pr-8',
  'pl-9 pr-3',
  'pl-9 pr-8',
  'items-center gap-2 py-1.5',
  'absolute right-1 top-1/2',
  'h-4 w-4 shrink-0 items-center justify-center',
] as const;

/**
 * 行条文件禁止直接引的图标符号：折叠箭头只能由行壳渲染
 * （`RailChevron` 出壳即「死箭头」风险），`ChevronRight/Down` 一律禁止。
 *
 * 豁免一处，是「非行条主行」的真实需要（显式决策，不是静默放行）：
 *   · `WorkflowRail.tsx` —— 大窗顶栏的「‹ 1/7 ▾ ›」分页导航；
 * 新增豁免必须改本表。
 */
const CHEVRON_ICON_ALLOW = new Set(['WorkflowRail.tsx']) as ReadonlySet<string>;

/**
 * 判据 A：每个桌面行条都必须经行壳原语渲染主行。
 *
 * 只 `import` 不算接线 —— 必须真的渲染了 `<RailHeaderRow`。行壳现在是**具名插槽**
 * （`icon` / `title` 必填），故「漏写 data-rail-title」「把箭头挪到按钮外」在类型层
 * 已不可表达；本判据只保证「用了壳」。
 */
export function railShellViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (!ROW_PRIMITIVE_IMPORT.test(stripComments(src))) bad.push(`${file}: 未接行条壳原语（from './railRow'）`);
    if (headerRowsOf(tsxSource(file, src)).length === 0) bad.push(`${file}: 主行未由 <RailHeaderRow> 渲染`);
  }
  return bad;
}

/**
 * 判据 B：几何字面量与折叠箭头只许出现在行壳 / 常量真源里。
 *
 * 这是「AI 以后忘了也不会歪」的核心：行条作者即使不知道契约，也**写不出**第二套
 * `pl-3 pr-8` / 隐藏槽锚点 / 16px 图标槽 / 自己的折叠箭头。
 */
export function railGeometryLiteralViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (file === ROW_PRIMITIVES || file === ROW_LAYOUT) continue;
    const code = stripComments(src);
    for (const literal of SHELL_LITERALS) {
      if (code.includes(literal)) bad.push(`${file}: 手写行条几何字面量 \`${literal}\`（应走 railRow 原语）`);
    }
    const name = file.split('/').pop() ?? file;
    if (!CHEVRON_ICON_ALLOW.has(name)) {
      if (/\bChevronRight\b/.test(code) || /\bChevronDown\b/.test(code) || /\bRailChevron\b/.test(code)) {
        bad.push(`${file}: 行条内直接使用折叠箭头符号（必须由 <RailHeaderRow> 的尾标槽渲染）`);
      }
    }
  }
  return bad;
}

/**
 * 判据 C：行条类别 chip 不得再用「中性灰底 + 极淡字」。
 *
 * 2026-11-08 用户报障：后台任务展开行的 `[子代理]` 是 `rounded-full bg-bg-active
 * + text-ink-faint`，在 UI 语义里就是「已完成 / 禁用」，于是进行中的任务看起来像
 * 早就结束了。类别 chip 只表达**类别**，必须用细描边 chip（`border-line` +
 * `text-ink-soft`），不得复用 disabled 灰底。
 */
export function railKindChipViolations(files: Record<string, string>): string[] {
  const bad: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    const code = stripComments(src);
    if (/rounded-full bg-bg-active(?:\/\d+)? px-1\.5/.test(code)) {
      bad.push(`${file}: 类别 chip 用了 \`rounded-full bg-bg-active\`（读起来像已完成/禁用）`);
    }
  }
  return bad;
}

/**
 * 判据 D：登记表字段必须被真实消费（2026-11-11 审核：四个字段此前零断言）。
 *
 * 逐字段钉住结构事实：
 *   · `headerRows` —— 文件里 `<RailHeaderRow` 的**精确次数**（同文件两个行条 → 2，
 *     删掉其中一个立刻红）；
 *   · `interactive` —— 至少一个主行传了 `onClick`；
 *   · `subRows` —— 至少渲染一个 `<RailRow`；
 *   · `dismissible` —— 至少一个主行传了 `dismiss={{`；
 *   · `trail` —— `chevron` 全行有箭头 / `none` 全无 / `mixed` 两种并存。
 */
export function registryFieldViolations(
  specs: RailAlignmentSpec[],
  files: Record<string, string>,
): string[] {
  const bad: string[] = [];
  for (const spec of specs) {
    const rel = `${COMPONENT_DIR}${spec.file}`;
    const src = files[rel];
    if (src === undefined) {
      bad.push(`${rel}: 文件不存在`);
      continue;
    }
    const sf = tsxSource(rel, src);
    const headerRows = headerRowsOf(sf);
    const rows = headerRows.length;
    if (rows !== spec.headerRows) {
      bad.push(`${rel}: <RailHeaderRow> 应出现 ${spec.headerRows} 次，实际 ${rows}`);
    }
    if (spec.interactive && !headerRows.some((row) => attrHasRealValue(row.attrs.get('onClick')))) {
      bad.push(`${rel}: 登记为可交互，但没有主行传 onClick`);
    }
    if (spec.subRows && !hasJsxTag(sf, sf, 'RailRow')) bad.push(`${rel}: 登记有展开行，但未渲染 <RailRow`);
    if (spec.dismissible && !headerRows.some((row) => attrHasRealValue(row.attrs.get('dismiss')))) {
      bad.push(`${rel}: 登记可隐藏，但没有主行传 dismiss`);
    }
    const trailValues = headerRows.flatMap((row) => jsxAttrValues(row.attrs.get('trail')));
    const noneCount = trailValues.filter((value) => value === 'none').length;
    const chevronCount = trailValues.filter((value) => value === 'chevron').length;
    if (spec.trail === 'chevron' && (noneCount > 0 || chevronCount !== trailValues.length)) {
      bad.push(`${rel}: 登记每行有折叠箭头，但存在 trail="none" 或未知尾标`);
    }
    if (spec.trail === 'none' && noneCount !== trailValues.length) bad.push(`${rel}: 登记无折叠箭头，但存在默认尾标`);
    if (spec.trail === 'mixed' && (noneCount === 0 || chevronCount === 0)) {
      bad.push(`${rel}: 登记为混合尾标，但实测全有或全无`);
    }
  }
  return bad;
}

/** 判据 E：登记表 ↔ 行条文件集合一致（新增行条漏登记 → 红）。 */
export function registryCoverageViolations(registered: string[], files: string[]): string[] {
  const bad: string[] = [];
  const reg = new Set(registered);
  for (const f of files) if (!reg.has(f)) bad.push(`${f}: 未在 DESKTOP_RAIL_ALIGNMENT 登记`);
  for (const f of reg) if (!files.includes(f)) bad.push(`${f}: 登记了但不在行条文件集合里`);
  return bad;
}

/**
 * 判据 F：从 `Composer.tsx` 的 `railSlots` 注册表反查**真正被挂载的行条组件**。
 *
 * 上一版只反查「已经 import './railRow' 的文件」，于是新增一个纯手写
 * `<div className="px-3">` 的行条并挂进 railSlots 时，门禁全绿放行（审核指出的双向盲区）。
 * 现在改成从行条栈注册表正向推导：`slot('id', cond && <Foo />)` → `Foo` → 其 import
 * 路径（或同文件内定义的组件）→ 文件必须是登记文件。
 *
 * 二审补面：**未解析出组件文件不再静默跳过**（内联箭头函数行条 / 非 `./` 相对导入都会
 * 被记为 `unresolved`），并额外要求「`slot(` 调用数 === 登记表 headerRows 之和」，
 * 把挂载槽位与 `<RailHeaderRow` 实例数锁成 1:1 双射。
 */
export interface RailSlotsInfo {
  /** 注册表里的槽位 id（顺序即渲染顺序）。 */
  ids: string[];
  /** 解析出的行条文件名（相对 components/，去扩展名冲突后去重排序）。 */
  files: string[];
  /** 挂进注册表但**无法解析到行条文件**的组件名（内联组件 / 非相对导入）。 */
  unresolved: string[];
}

export function railSlotsInfo(src: string): RailSlotsInfo {
  const { sf, declaration } = registryDeclaration(src, 'Composer.tsx');
  if (!declaration) return { ids: [], files: [], unresolved: [] };
  const ids = registryIds(sf, declaration);
  const names = new Set<string>();
  const collectJsx = (node: ts.Node): void => {
    if (ts.isJsxOpeningLikeElement(node)) {
      const name = node.tagName.getText(sf);
      if (/^[A-Z]/.test(name)) names.add(name);
    }
    ts.forEachChild(node, collectJsx);
  };
  collectJsx(declaration.node);

  const imports = importBindings(sf);
  const localFunctions = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) localFunctions.add(stmt.name.text);
  }

  const files: string[] = [];
  const unresolved: string[] = [];
  for (const name of names) {
    if (localFunctions.has(name)) {
      files.push('Composer.tsx');
      continue;
    }
    const mod = imports.get(name);
    if (!mod?.startsWith('./')) {
      unresolved.push(name);
      continue;
    }
    files.push(`${mod.replace(/^\.\//, '')}.tsx`);
  }
  return { ids, files: [...new Set(files)].sort(), unresolved };
}

/** 便捷包装：只取解析出的行条文件（供集合比对）。 */
export function mountedRailFiles(src: string): string[] {
  return railSlotsInfo(src).files;
}

/**
 * 移动端 `buildMobileRailSlots({...})` 反向解析（TSX AST 版）：
 *   · 精确提取槽位顺序与 JSX 组件标签（不被 `client.call<RemoteType>(...)` 泛型误伤）；
 *   · 每个组件必须通过 `../components/*` 导入解析到真实文件，否则记为 `unresolved`。
 */
export function mobileRailSlotsInfo(src: string): RailSlotsInfo {
  const sf = ts.createSourceFile('SessionPage.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const imports = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) imports.set(clause.name.text, mod);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        imports.set(spec.name.text, mod);
      }
    }
  }

  let registryArg: ts.ObjectLiteralExpression | null = null;
  const findCall = (node: ts.Node): void => {
    if (registryArg) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'buildMobileRailSlots' &&
      node.arguments.length > 0 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      registryArg = node.arguments[0];
      return;
    }
    ts.forEachChild(node, findCall);
  };
  findCall(sf);
  if (!registryArg) return { ids: [], files: [], unresolved: [] };

  const obj: ts.ObjectLiteralExpression = registryArg;
  const ids: string[] = [];
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      ids.push(prop.name.text);
    }
  }

  const jsxNames = new Set<string>();
  const collectJsx = (node: ts.Node): void => {
    if (ts.isJsxOpeningLikeElement(node)) {
      const name = node.tagName.getText(sf);
      if (/^[A-Z]/.test(name)) jsxNames.add(name);
    }
    ts.forEachChild(node, collectJsx);
  };
  collectJsx(obj);

  const files: string[] = [];
  const unresolved: string[] = [];
  for (const name of jsxNames) {
    const mod = imports.get(name);
    if (!mod || (!mod.startsWith('../components/') && !mod.startsWith('./'))) {
      unresolved.push(name);
      continue;
    }
    const base = mod.replace(/^\.\.\/components\//, '').replace(/^\.\//, '');
    files.push(`${base}.tsx`);
  }
  const orderedIds = MOBILE_TOP_RAIL_ORDER.filter((id) => ids.includes(id));
  return { ids: orderedIds, files: [...new Set(files)].sort(), unresolved };
}

/** 逐槽校验「slot id → 实际组件文件」，防止互换槽位、同槽多组件或同文件重复挂载。 */
export function railSlotSpecViolations(src: string, platform: 'desktop' | 'mobile'): string[] {
  const { sf, declaration } = registryDeclaration(src, platform === 'desktop' ? 'Composer.tsx' : 'SessionPage.tsx');
  if (!declaration) return [`${platform}: 未找到 railSlots 注册表`];
  const imports = importBindings(sf);
  const localFunctions = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) localFunctions.add(stmt.name.text);
  }
  const bad: string[] = [];
  const seenFiles = new Map<string, string>();

  const checkSlot = (id: string, node: ts.Node): void => {
    const names = new Set<string>();
    const collect = (current: ts.Node): void => {
      if (ts.isJsxOpeningLikeElement(current)) {
        const name = current.tagName.getText(sf);
        if (/^[A-Z]/.test(name)) names.add(name);
      }
      ts.forEachChild(current, collect);
    };
    collect(node);
    const files = new Set<string>();
    for (const name of names) {
      if (platform === 'desktop' && localFunctions.has(name)) {
        files.add('Composer.tsx');
        continue;
      }
      const mod = imports.get(name);
      const valid = platform === 'desktop' ? mod?.startsWith('./') : mod?.startsWith('../components/') || mod?.startsWith('./');
      if (!mod || !valid) {
        bad.push(`${platform}.${id}: 组件 ${name} 无法解析到本端行条文件`);
        continue;
      }
      files.add(`${mod.replace(/^\.\.\/components\//, '').replace(/^\.\//, '')}.tsx`);
    }
    const spec = TOP_RAIL_SPECS[id as keyof typeof TOP_RAIL_SPECS];
    const expected = platform === 'desktop' ? spec?.desktop?.file : spec?.mobile?.file;
    if (!expected) {
      bad.push(`${platform}.${id}: TOP_RAIL_SPECS 缺少本端声明`);
    } else if (files.size !== 1 || !files.has(expected)) {
      bad.push(`${platform}.${id}: 应挂载 ${expected}，实际 ${[...files].sort().join(', ') || '无组件'}`);
    }
    for (const file of files) {
      const previous = seenFiles.get(file);
      if (previous && previous !== id) bad.push(`${platform}: ${file} 同时挂载在 ${previous} 与 ${id}`);
      else seenFiles.set(file, id);
    }
  };

  if (declaration.kind === 'array') {
    for (const element of declaration.node.elements) {
      if (ts.isCallExpression(element) && ts.isIdentifier(element.expression) && element.expression.text === 'slot') {
        const first = element.arguments[0];
        if (first && ts.isStringLiteral(first)) checkSlot(first.text, element);
      } else if (ts.isObjectLiteralExpression(element)) {
        const idProp = element.properties.find(
          (prop): prop is ts.PropertyAssignment => ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'id',
        );
        if (idProp && ts.isStringLiteral(idProp.initializer)) checkSlot(idProp.initializer.text, element);
      }
    }
  } else {
    for (const prop of declaration.node.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        checkSlot(prop.name.text, prop);
      }
    }
  }
  return bad;
}

/** 扫描移动端 `mobile/src/components/*.tsx` 中所有 import `./RailRow` 的文件：必须全数在 `MOBILE_RAIL_COMPONENTS` 登记。 */
export function unregisteredMobileRailImporters(root = ROOT): string[] {
  const relDir = 'mobile/src/components';
  const registered = new Set<string>([...MOBILE_RAIL_COMPONENTS, ...MOBILE_EMBEDDED_RAIL_FILES]);
  const bad: string[] = [];
  for (const e of readdirSync(path.join(root, relDir), { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.tsx') || e.name.includes('.test.')) continue;
    const rel = `${relDir}/${e.name}`;
    // SwipeRail 与 RaceInterventionDock 是借用按压反馈类（RAIL_PRESS）的交互底座/滑块，非行条。
    if (rel === ROW_SHELL || rel.endsWith('/SwipeRail.tsx') || rel.endsWith('/RaceInterventionDock.tsx')) continue;
    if (registered.has(rel)) continue;
    const src = stripComments(readFileSync(path.join(root, rel), 'utf8'));
    if (RAIL_ROW_IMPORT.test(src)) bad.push(rel);
  }
  return bad.sort();
}

/** 验证 `TOP_RAIL_SPECS` 与桌面/移动端行条组件源码、层级真源一致。 */
export function topRailSpecsViolations(
  specs: Record<string, TopRailSpec>,
  desktopFiles: Record<string, string>,
  mobileFiles: Record<string, string>,
): string[] {
  const bad: string[] = [];
  const tierById = new Map<string, number>();
  for (const g of TOP_RAIL_TIERS) {
    for (const id of g.slots) {
      if (tierById.has(id)) bad.push(`TOP_RAIL_TIERS 重复登记槽位 ${id}`);
      tierById.set(id, g.tier);
    }
  }
  const desktopIds = new Set<string>(DESKTOP_TOP_RAIL_ORDER);
  const mobileIds = new Set<string>(MOBILE_TOP_RAIL_ORDER);
  const allIds = new Set([...desktopIds, ...mobileIds]);

  const hasIconToken = (src: string, file: string, iconExpr: string): boolean => {
    const sf = tsxSource(file, src);
    return headerRowsOf(sf).some((row) => {
      const initializer = row.attrs.get('icon')?.initializer;
      if (!initializer) return false;
      return iconExpr.split('|').every((token) => {
        if (token === 'status-dot') return initializer.getText(sf).includes('rounded-full');
        if (token === '🏇') {
          return hasJsxTag(initializer, sf, 'RaceHorseOrbitIcon') && stripComments(src).includes('🏇');
        }
        return hasJsxTag(initializer, sf, token);
      });
    });
  };

  for (const id of Object.keys(specs)) {
    if (!allIds.has(id as (typeof DESKTOP_TOP_RAIL_ORDER)[number] | (typeof MOBILE_TOP_RAIL_ORDER)[number])) {
      bad.push(`TOP_RAIL_SPECS 登记了未在双端顺序表中的幽灵槽位 ${id}`);
    }
  }

  for (const id of allIds) {
    const spec = specs[id];
    if (!spec) {
      bad.push(`TOP_RAIL_SPECS 缺少槽位 ${id}`);
      continue;
    }
    if (spec.tier !== tierById.get(id)) {
      bad.push(`TOP_RAIL_SPECS.${id}.tier=${spec.tier} 与 TOP_RAIL_TIERS 不一致`);
    }
    if (desktopIds.has(id) && !spec.desktop) {
      bad.push(`TOP_RAIL_SPECS.${id} 缺少 desktop 声明`);
    }
    if (mobileIds.has(id) && !spec.mobile) {
      bad.push(`TOP_RAIL_SPECS.${id} 缺少 mobile 声明`);
    }
    if (spec.desktop) {
      const src = desktopFiles[spec.desktop.file];
      if (!src) bad.push(`TOP_RAIL_SPECS.${id}.desktop.file=${spec.desktop.file} 未找到`);
      else if (!hasIconToken(src, spec.desktop.file, spec.desktop.icon)) {
        bad.push(`TOP_RAIL_SPECS.${id}.desktop 声明图标 ${spec.desktop.icon} 未出现在 ${spec.desktop.file}`);
      }
    }
    if (spec.mobile) {
      const src = mobileFiles[spec.mobile.file];
      if (!src) bad.push(`TOP_RAIL_SPECS.${id}.mobile.file=${spec.mobile.file} 未找到`);
      else if (!hasIconToken(src, spec.mobile.file, spec.mobile.icon)) {
        bad.push(`TOP_RAIL_SPECS.${id}.mobile 声明图标 ${spec.mobile.icon} 未出现在 ${spec.mobile.file}`);
      }
    }
    if (spec.desktop && spec.mobile && spec.desktop.icon !== spec.mobile.icon) {
      const note = spec.mobile.divergenceNote ?? spec.desktop.divergenceNote ?? '';
      if (!note.trim()) {
        bad.push(`TOP_RAIL_SPECS.${id} 双端图标不一致（${spec.desktop.icon} vs ${spec.mobile.icon}）但未登记 divergenceNote`);
      }
    }
  }
  return bad;
}

/** 扫描 components 下所有 import 行壳原语的组件：必须已在注册表登记。 */
export function unregisteredRailImporters(root = ROOT): string[] {
  const dir = 'src/renderer/src/components';
  const walk = (rel: string, out: string[] = []): string[] => {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r, out);
      else if (e.name.endsWith('.tsx') && !e.name.includes('.test.')) out.push(r);
    }
    return out;
  };
  const registered = new Set([
    ...DESKTOP_RAIL_ALIGNMENT.map((s) => `${COMPONENT_DIR}${s.file}`),
    ...DESKTOP_EMBEDDED_RAIL_FILES,
  ]);
  return walk(dir).filter((f) => {
    if (f === ROW_PRIMITIVES) return false;
    if (registered.has(f)) return false;
    return ROW_PRIMITIVE_IMPORT.test(readFileSync(path.join(root, f), 'utf8'));
  });
}

describe('rails.conformance · 桌面行条五槽同轴（契约 256 / 441 / 542）', () => {
  it('每个桌面行条都经行壳原语渲染主行（import 不算，必须真有 <RailHeaderRow>）', () => {
    const files = Object.fromEntries(
      [...DESKTOP_RAIL_FILES, ...DESKTOP_EMBEDDED_RAIL_FILES].map((f) => [f, read(f)]),
    );
    expect(railShellViolations(files)).toEqual([]);
  });

  it('行条文件不再手写几何字面量，也不自己造折叠箭头', () => {
    const files = Object.fromEntries(
      [...DESKTOP_RAIL_FILES, ...DESKTOP_EMBEDDED_RAIL_FILES, ROW_PRIMITIVES, ROW_LAYOUT].map((f) => [
        f,
        read(f),
      ]),
    );
    expect(railGeometryLiteralViolations(files)).toEqual([]);
    // 真源侧必须仍然持有这些字面量，否则上面的「不在行条里」是假绿。
    const shell = read(ROW_PRIMITIVES);
    expect(shell).toContain('export function RailHeaderRow');
    expect(shell).toContain('export function RailRow');
    expect(read(ROW_LAYOUT)).toContain("'relative flex items-center gap-2 py-1.5 pl-3 pr-3'");
    expect(read(ROW_LAYOUT)).toContain("'pl-9 pr-3'");
  });

  it('类别 chip 不得复用 disabled 灰底（rounded-full bg-bg-active）', () => {
    const files = Object.fromEntries(
      [...DESKTOP_RAIL_FILES, ...DESKTOP_EMBEDDED_RAIL_FILES].map((f) => [f, read(f)]),
    );
    expect(railKindChipViolations(files)).toEqual([]);
  });

  it('登记表每个字段都被真实消费（headerRows / interactive / subRows / dismissible / trail）', () => {
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(registryFieldViolations(DESKTOP_RAIL_ALIGNMENT, files)).toEqual([]);
  });

  it('railSlots 实际挂载的行条文件 === 登记集合，且槽位与 headerRows 严格 1:1', () => {
    const info = railSlotsInfo(read('src/renderer/src/components/Composer.tsx'));
    expect(railSlotSpecViolations(read('src/renderer/src/components/Composer.tsx'), 'desktop')).toEqual([]);
    // 没有任何「解析不到文件」的挂载槽（内联箭头函数行条 / 非相对导入一律违规）
    expect(info.unresolved, '存在无法反查到行条文件的挂载组件').toEqual([]);
    // 槽位总数 === 登记表 <RailHeaderRow 实例总数（当前 13 === 13）
    const headerTotal = DESKTOP_RAIL_ALIGNMENT.reduce((n, s) => n + s.headerRows, 0);
    expect(info.ids.length, `注册表槽位数 ${info.ids.length} 应与登记表 headerRows 之和 ${headerTotal} 相等`).toBe(
      headerTotal,
    );
    const registered = DESKTOP_RAIL_ALIGNMENT.map((s) => s.file).sort();
    // 挂载文件集合与登记集合必须完全一致（双向）
    expect(info.files).toEqual(registered.filter((f) => info.files.includes(f)));
    for (const f of info.files) expect(registered, `挂载了未登记的行条：${f}`).toContain(f);
    for (const f of registered) expect(info.files, `登记了但没被挂载：${f}`).toContain(f);
  });

  it('反例自检：只留 import / 手写几何 / 自造箭头 / 灰底 chip / 字段撒谎都必须红', () => {
    const base = read('src/renderer/src/components/ChangesBar.tsx');
    expect(railShellViolations({ 'src/renderer/src/components/X.tsx': 'export const a = 1;' }).length).toBeGreaterThan(0);
    const importOnly = "import { RailHeaderRow } from './railRow';\nexport const x = 1;\n";
    expect(railShellViolations({ 'src/renderer/src/components/X.tsx': importOnly }).length).toBeGreaterThan(0);
    expect(
      railShellViolations({ 'src/renderer/src/components/X.tsx': base.replaceAll('<RailHeaderRow', '<div') }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': '<div className="relative flex items-center gap-2 py-1.5 pl-3 pr-3" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': '<div className="relative flex items-center gap-2 py-1.5 pl-3 pr-8" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': "<div className='pl-9 pr-3' />",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railGeometryLiteralViolations({
        'src/renderer/src/components/X.tsx': "import { ChevronRight } from 'lucide-react';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      railKindChipViolations({
        'src/renderer/src/components/X.tsx': '<span className="rounded-full bg-bg-active px-1.5 text-[10px] text-ink-faint" />',
      }).length,
    ).toBeGreaterThan(0);
    expect(registryCoverageViolations(['a.tsx'], ['a.tsx', 'b.tsx']).length).toBeGreaterThan(0);

    // 字段撒谎：把 headerRows 改成 2 必须红
    const files = Object.fromEntries(DESKTOP_RAIL_FILES.map((f) => [f, read(f)]));
    expect(
      registryFieldViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) =>
          s.file === 'ChangesBar.tsx' ? { ...s, headerRows: 2 } : s,
        ),
        files,
      ).length,
    ).toBeGreaterThan(0);
    // 字段撒谎：把 dismissible 改成 true 必须红
    expect(
      registryFieldViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) =>
          s.file === 'CronRail.tsx' ? { ...s, dismissible: true } : s,
        ),
        files,
      ).length,
    ).toBeGreaterThan(0);

    const fieldBase = {
      file: 'X.tsx',
      headerRows: 1,
      interactive: false,
      subRows: false,
      dismissible: false,
      trail: 'none',
      note: 'synthetic',
    } as const;
    expect(
      registryFieldViolations(
        [{ ...fieldBase, interactive: true, subRows: true, dismissible: true }],
        { 'src/renderer/src/components/X.tsx': '<><RailHeaderRow title="x" /><button onClick={() => undefined}>子按钮</button></>' },
      ).length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, interactive: true, dismissible: true }],
        { 'src/renderer/src/components/X.tsx': '<RailHeaderRow title="x" onClick={undefined} dismiss={undefined} />' },
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      railShellViolations({
        'src/renderer/src/components/X.tsx': "import { RailHeaderRow } from './railRow';\nconst text = '<RailHeaderRow />';",
      }).length,
    ).toBeGreaterThan(0);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, trail: 'chevron' }],
        { 'src/renderer/src/components/X.tsx': '<RailHeaderRow title="x" trail={\'none\'} />' },
      ).some((v) => v.includes('trail="none"')),
    ).toBe(true);
    expect(
      registryFieldViolations(
        [fieldBase],
        { 'src/renderer/src/components/X.tsx': '<RailHeaderRow title="x" trail={\'none\'} />' },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, headerRows: 2, trail: 'mixed' }],
        { 'src/renderer/src/components/X.tsx': '<><RailHeaderRow title="a" trail="none" /><RailHeaderRow title="b" /></>' },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [fieldBase],
        { 'src/renderer/src/components/X.tsx': "<RailHeaderRow title=\"x\" trail={'none' as const} />" },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, trail: 'mixed' }],
        { 'src/renderer/src/components/X.tsx': "<RailHeaderRow title=\"x\" trail={expandable ? 'chevron' : 'none'} />" },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, trail: 'chevron' }],
        { 'src/renderer/src/components/X.tsx': '<RailHeaderRow title="x" trail="chevron" />' },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, trail: 'chevron' }],
        { 'src/renderer/src/components/X.tsx': "<RailHeaderRow title=\"x\" trail={expandable ? 'chevron' : undefined} />" },
      ),
    ).toEqual([]);
    expect(
      registryFieldViolations(
        [{ ...fieldBase, trail: 'chevron' }],
        { 'src/renderer/src/components/X.tsx': "<RailHeaderRow title=\"x\" trail={expandable ? 'chevron' : 'none'} />" },
      ).some((v) => v.includes('trail="none"')),
    ).toBe(true);
  });

  it('railSlotsInfo 能从注册表正向推导，且不放过内联/非相对导入（盲区回归锚点）', () => {
    const fake = [
      'const railSlots: RailSlot[] = [',
      "  slot('a', cond && <ChangesBar x={1} />),",
      "  slot('b', cond && <PlanWidget />),",
      "  slot('c', cond && <SharedRail />),",
      '];',
      "import ChangesBar from './ChangesBar';",
      "import PlanWidget from './PlanWidget';",
      "import SharedRail from '@shared-ui/components/SharedRail';",
      'function LocalRail(): JSX.Element { return <div />; }',
    ].join('\n');
    const info = railSlotsInfo(fake);
    expect(info.ids).toEqual(['a', 'b', 'c']);
    expect(info.files).toEqual(['ChangesBar.tsx', 'PlanWidget.tsx']);
    // 非相对导入必须被记为未解析，绝不静默跳过
    expect(info.unresolved).toEqual(['SharedRail']);
    expect(railSlotsInfo('const x = 1;').ids).toEqual([]);
    // 内联组件（无同名 import）同样算未解析
    const inline = "const railSlots: RailSlot[] = [\n  slot('a', cond && <InlineRail />),\n];";
    expect(railSlotsInfo(inline).unresolved).toEqual(['InlineRail']);

    const builderFake = [
      "import ChangesBar from './ChangesBar';",
      "import SharedRail from '@shared-ui/components/SharedRail';",
      'const railSlots: RailSlot[] = buildDesktopRailSlots({',
      '        merge: <ChangesBar />,',
      '  cron: (() => { void client.call<RemoteGenericType>("x"); return <SharedRail />; })(),',
      '});',
    ].join('\n');
    const builderInfo = railSlotsInfo(builderFake);
    expect(builderInfo.ids).toEqual(['merge', 'cron']);
    expect(builderInfo.files).toEqual(['ChangesBar.tsx']);
    expect(builderInfo.unresolved).toEqual(['SharedRail']);

    const validDesktopOrder = DESKTOP_TOP_RAIL_ORDER.map((id) => `  ${id}: null,`).join('\n');
    expect(railOrder(`const railSlots = buildDesktopRailSlots({\n${validDesktopOrder}\n});`)).toEqual([
      ...DESKTOP_TOP_RAIL_ORDER,
    ]);
    expect(railOrder(`const railSlots = buildDesktopRailSlots({\n${validDesktopOrder}\n  ghost: null,\n});`)).toEqual([]);
    expect(railOrder(`const railSlots = buildDesktopRailSlots({\n${validDesktopOrder.replace('  cron: null,', '')}\n});`)).toEqual(
      [],
    );
  });

  it('所有 import 行壳原语的组件必须登记', () => {
    expect(unregisteredRailImporters()).toEqual([]);
  });

  it('登记表与行条文件集合一致', () => {
    expect(
      registryCoverageViolations(
        DESKTOP_RAIL_ALIGNMENT.map((s) => s.file),
        DESKTOP_RAIL_FILES.map((f) => f.replace(COMPONENT_DIR, '')),
      ),
    ).toEqual([]);
  });

  it('桌面类别图标同样纯净化不叠星轨（WorktreeMergeBar，契约 49 方案 A）', () => {
    expect(
      orbitIconViolations({
        'src/renderer/src/components/WorktreeMergeBar.tsx': read('src/renderer/src/components/WorktreeMergeBar.tsx'),
      }),
    ).toEqual([]);
  });
});
