/**
 * conversationSurfaces.conformance — 桌面对话列宿主真源与架构防退化不变量。
 *
 * 守护范围（含反例自检，契约 203「测试必须能红」）：
 *  1. `SURFACE_PROFILES` 与 `EXEMPT_CONVERSATION_SURFACES` 完整闭环：所有禁用能力必须写明 `reason`；
 *  2. 跨真源几何一致性与同心圆角：`SURFACE_PROFILES.concentricGeometry` 必须与
 *     `resolveChatColumnLayout`、宿主机外框圆角类名、`index.css` 滚动条宽度及 `resolveComposerHostForSurface` 严格一致，
 *     圆角宿主满足 `hostRadiusPx - outerGutterPx === cardRadiusPx` 与切点弧高 ≤ 1.5px；
 *  3. 反向全仓扫描 `useStickToBottom` 调用点（覆盖别名/命名空间/require）：禁止悄悄长出未登记的第 6 套滚动视口；
 *  4. `[data-chat-scroll]`（覆盖直接 JSX、spread、createElement、setAttribute、dataset）仅允许由 `StreamViewport.tsx` 创建且仅 `main` 启用；
 *  5. 统一宿主（动态派生自 `SURFACE_PROFILES` + `SessionStreamBody`）AST 正向接线 + 反向禁令 + Portal 归零守卫。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { resolveChatColumnLayout, resolveScrollerGutters, type ChatColumnLayoutTokens, type ChatColumnMode } from '../../src/renderer/src/components/chatColumnLayout';
import { resolveComposerHostPolicy } from '../../src/renderer/src/components/composer/composerHostPolicy';
import {
  EXEMPT_CONVERSATION_SURFACES,
  REGISTERED_PORTAL_RESET_OWNERS,
  STICK_TO_BOTTOM_REGISTERED_CALLERS,
  SURFACE_PROFILES,
  type ConcentricGeometry,
  type ConversationSurfaceProfile,
} from '../../src/renderer/src/components/stream/conversationSurface';
import { MC_SCROLLBAR_W, SCROLLBAR_W, parseBoxTokens } from '../../src/renderer/src/test-utils/columnGeometry';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

const UNIFIED_HOST_WRAPPER_FILES = Array.from(
  new Set([
    ...Object.values(SURFACE_PROFILES).map((p) => p.hostFile),
    'src/renderer/src/components/mission/SessionStreamBody.tsx',
  ]),
).sort();

const FORBIDDEN_HOST_OVERLAY_TAGS = new Set([
  'QuestionPin',
  'TurnRail',
  'BackToBottom',
  'PermissionSheet',
]);

const FORBIDDEN_HOST_BOOLEAN_PROPS = new Set([
  'showTurnRail',
  'showQuestionPin',
  'showPermissionSheet',
  'permissionHostMode',
  'layoutMode',
  'containOverscroll',
]);

const FORBIDDEN_OVERLAY_SPECIFIER_RE = /(?:^|\/)(QuestionPin|TurnRail|BackToBottom|PermissionSheet)(?:\.[tj]sx?)?$/;

function readRel(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function parseTsx(sourceText: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function walkRendererProductFiles(relDir = 'src/renderer/src'): string[] {
  const absDir = path.join(ROOT, relDir);
  const out: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue;
      out.push(...walkRendererProductFiles(rel));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(rel);
    }
  }
  return out;
}

function extractStringLiteral(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return extractStringLiteral(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = extractStringLiteral(node.left);
    const r = extractStringLiteral(node.right);
    if (l !== null && r !== null) return l + r;
  }
  if (ts.isJsxExpression(node) && node.expression) return extractStringLiteral(node.expression);
  return null;
}

function collectStaticTemplateText(expr: ts.Expression | undefined): string {
  if (!expr) return '';
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isParenthesizedExpression(expr)) return collectStaticTemplateText(expr.expression);
  if (ts.isTemplateExpression(expr)) {
    return [expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)].join(' ');
  }
  if (ts.isJsxExpression(expr) && expr.expression) return collectStaticTemplateText(expr.expression);
  if (ts.isCallExpression(expr)) {
    return collectStaticTemplateText(expr.expression);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return collectStaticTemplateText(expr.expression);
  }
  return '';
}

function propKeyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return extractStringLiteral(name.expression);
  }
  return null;
}

export function extractJsxElementClassName(
  sourceText: string,
  fileName: string,
  tagName: string,
  requiredAttrName?: string,
): string | null {
  const sf = parseTsx(sourceText, fileName);
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (found !== null) return;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (resolveJsxTagNameText(node.tagName) === tagName) {
        let hasReq = !requiredAttrName;
        let cls: string | null = null;
        for (const p of node.attributes.properties) {
          if (!ts.isJsxAttribute(p) || !ts.isIdentifier(p.name)) continue;
          if (requiredAttrName && p.name.text === requiredAttrName) hasReq = true;
          if (p.name.text === 'className' && p.initializer) {
            cls = collectStaticTemplateText(p.initializer as ts.Expression);
          }
        }
        if (hasReq && cls !== null) {
          found = cls;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function resolveJsxTagNameText(tagName: ts.JsxTagNameExpression): string {
  if (ts.isIdentifier(tagName)) return tagName.text;
  if (ts.isPropertyAccessExpression(tagName)) {
    return `${resolveJsxTagNameText(tagName.expression as ts.JsxTagNameExpression)}.${tagName.name.text}`;
  }
  return '';
}

// ---------------------------------------------------------------- 纯 AST / 几何判据（可反例自检）

export function findProfileCapabilityViolations(
  profiles: Record<string, ConversationSurfaceProfile>,
): string[] {
  const issues: string[] = [];
  for (const [key, p] of Object.entries(profiles)) {
    for (const capName of ['turnRail', 'questionPin', 'backToBottom', 'permissionSheet', 'inlineSubagentDetail'] as const) {
      const cap = p[capName];
      if (!cap.enabled && !cap.reason.trim()) {
        issues.push(`${key}.${capName}: disabled capability missing non-empty reason`);
      }
    }
  }
  return issues;
}

/**
 * 滚动槽补偿不变量：chat 档恒有 `24 = pr + sbw`（窄 20+4 / 宽 12+12 两态同守恒），
 * mission-zoom / mission-card 的宽/窄两态保持同串（它们上一轮已是宽槽补偿值，没有窄版）。
 * 返回违规列表（空数组 = 通过），供反例自检修身。
 */
export function validateScrollerGutterCompensation(
  layouts: Record<ChatColumnMode, ChatColumnLayoutTokens>,
): string[] {
  const issues: string[] = [];
  const chatWidePr = parseBoxTokens(layouts.chat.scrollerGutterWide.split(/\s+/)).pr;
  const chatNarrowPr = parseBoxTokens(layouts.chat.scrollerGutter.split(/\s+/)).pr;
  if (chatWidePr + MC_SCROLLBAR_W !== 24) {
    issues.push(`chat: wide pr ${chatWidePr} + ${MC_SCROLLBAR_W} !== 24`);
  }
  if (chatNarrowPr + SCROLLBAR_W !== 24) {
    issues.push(`chat: narrow pr ${chatNarrowPr} + ${SCROLLBAR_W} !== 24`);
  }
  if (chatWidePr + MC_SCROLLBAR_W !== chatNarrowPr + SCROLLBAR_W) {
    issues.push('chat: wide (pr + sbw) !== narrow (pr + sbw)');
  }
  for (const mode of ['mission-zoom', 'mission-card'] as const) {
    const layout = layouts[mode];
    if (layout.scrollerGutter !== layout.scrollerGutterWide) {
      issues.push(`${mode}: scrollerGutter !== scrollerGutterWide`);
    }
    if (layout.scrollOverlayGutter !== layout.scrollOverlayGutterWide) {
      issues.push(`${mode}: scrollOverlayGutter !== scrollOverlayGutterWide`);
    }
  }
  return issues;
}

export function validateConcentricGeometry(geom: ConcentricGeometry, label: string): string[] {
  const issues: string[] = [];
  if (!geom.matchChatCardRadius && geom.hostRadiusPx !== null && geom.hostRadiusPx - geom.outerGutterPx !== geom.cardRadiusPx) {
    issues.push(
      `${label}: concentric mismatch ${geom.hostRadiusPx} - ${geom.outerGutterPx} !== ${geom.cardRadiusPx}`,
    );
  }
  if (geom.tangentInsetPx !== null) {
    const r = geom.cardRadiusPx;
    const clampedInset = Math.min(geom.tangentInsetPx, r);
    const dx = r - clampedInset;
    const arcDrop = r - Math.sqrt(r * r - dx * dx);
    if (arcDrop > 1.5) {
      issues.push(`${label}: tangent inset ${geom.tangentInsetPx}px arc drop ${arcDrop.toFixed(2)}px > 1.5px`);
    }
  }
  return issues;
}

export function usesStickToBottomInSource(sourceText: string, fileName: string): boolean {
  const sf = parseTsx(sourceText, fileName);
  const stickAliases = new Set<string>(['useStickToBottom']);
  const stickNamespaces = new Set<string>();
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const spec = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
      const fromStickModule = /(?:^|\/)useStickToBottom(?:\.[tj]sx?)?$/.test(spec);
      if (fromStickModule && node.importClause.name) {
        stickAliases.add(node.importClause.name.text);
        found = true;
        return;
      }
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings) && fromStickModule) {
        stickNamespaces.add(bindings.name.text);
        found = true;
        return;
      }
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName?.text ?? el.name.text;
          if (importedName === 'useStickToBottom' || (fromStickModule && importedName === 'default')) {
            stickAliases.add(el.name.text);
            found = true;
            return;
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const spec = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
      if (/(?:^|\/)useStickToBottom(?:\.[tj]sx?)?$/.test(spec)) {
        found = true;
        return;
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          if ((el.propertyName?.text ?? el.name.text) === 'useStickToBottom') {
            found = true;
            return;
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        if (stickAliases.has(callee.text)) {
          found = true;
          return;
        }
        if (callee.text === 'require' && node.arguments.length > 0) {
          const arg = extractStringLiteral(node.arguments[0]);
          if (arg && /(?:^|\/)useStickToBottom(?:\.[tj]sx?)?$/.test(arg)) {
            found = true;
            return;
          }
        }
      } else if (ts.isPropertyAccessExpression(callee)) {
        if (
          callee.name.text === 'useStickToBottom' ||
          (ts.isIdentifier(callee.expression) && stickNamespaces.has(callee.expression.text))
        ) {
          found = true;
          return;
        }
        // require('...useStickToBottom').useStickToBottom(...)
        if (ts.isCallExpression(callee.expression) && ts.isIdentifier(callee.expression.expression) && callee.expression.expression.text === 'require') {
          const arg = extractStringLiteral(callee.expression.arguments[0]);
          if (arg && /(?:^|\/)useStickToBottom(?:\.[tj]sx?)?$/.test(arg)) {
            found = true;
            return;
          }
        }
      } else if (ts.isElementAccessExpression(callee)) {
        const key = extractStringLiteral(callee.argumentExpression);
        if (key === 'useStickToBottom') {
          found = true;
          return;
        }
      } else if (callee.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
        const arg = extractStringLiteral(node.arguments[0]);
        if (arg && /(?:^|\/)useStickToBottom(?:\.[tj]sx?)?$/.test(arg)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function collectBindingNames(name: ts.BindingName, out: string[] = []): string[] {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
  return out;
}

export function createsDataChatScrollAttribute(sourceText: string, fileName: string): boolean {
  const sf = parseTsx(sourceText, fileName);
  let found = false;

  const unwrap = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };

  const constObjs: Map<string, ts.ObjectLiteralExpression | null>[] = [new Map()];
  const lookupConstObj = (name: string): ts.ObjectLiteralExpression | undefined => {
    for (let i = constObjs.length - 1; i >= 0; i--) {
      const m = constObjs[i]!;
      if (m.has(name)) return m.get(name) ?? undefined;
    }
    return undefined;
  };

  const objectHasDataChatScroll = (obj: ts.ObjectLiteralExpression, seen = new Set<string>()): boolean =>
    obj.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
        return propKeyName(prop.name) === 'data-chat-scroll';
      }
      if (ts.isSpreadAssignment(prop)) {
        const inner = unwrap(prop.expression);
        if (ts.isObjectLiteralExpression(inner)) return objectHasDataChatScroll(inner, seen);
        if (ts.isIdentifier(inner) && !seen.has(inner.text)) {
          const bound = lookupConstObj(inner.text);
          if (bound) {
            const next = new Set(seen);
            next.add(inner.text);
            return objectHasDataChatScroll(bound, next);
          }
        }
      }
      return false;
    });

  const visit = (node: ts.Node): void => {
    if (found) return;
    const createsScope = ts.isBlock(node) || ts.isFunctionLike(node);
    if (createsScope) {
      const frame = new Map<string, ts.ObjectLiteralExpression | null>();
      if (ts.isFunctionLike(node)) {
        for (const p of node.parameters) {
          for (const n of collectBindingNames(p.name)) frame.set(n, null);
        }
      }
      constObjs.push(frame);
    }

    if (ts.isVariableDeclaration(node)) {
      const isConst =
        Boolean(node.parent) &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0;
      const top = constObjs[constObjs.length - 1]!;
      if (isConst && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrap(node.initializer);
        top.set(node.name.text, ts.isObjectLiteralExpression(init) ? init : null);
      } else {
        for (const n of collectBindingNames(node.name)) top.set(n, null);
      }
    }

    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'data-chat-scroll') {
      found = true;
    } else if (ts.isJsxSpreadAttribute(node)) {
      const expr = unwrap(node.expression);
      if (ts.isObjectLiteralExpression(expr) && objectHasDataChatScroll(expr)) {
        found = true;
      } else if (ts.isIdentifier(expr)) {
        const bound = lookupConstObj(expr.text);
        if (bound && objectHasDataChatScroll(bound)) found = true;
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const methodName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isElementAccessExpression(callee)
            ? extractStringLiteral(callee.argumentExpression)
            : null;
      if (methodName === 'createElement' || methodName === 'cloneElement' || methodName === 'jsx' || methodName === 'jsxs') {
        const propsArg = node.arguments[1] ? unwrap(node.arguments[1]!) : undefined;
        if (propsArg && ts.isObjectLiteralExpression(propsArg) && objectHasDataChatScroll(propsArg)) {
          found = true;
        } else if (propsArg && ts.isIdentifier(propsArg)) {
          const bound = lookupConstObj(propsArg.text);
          if (bound && objectHasDataChatScroll(bound)) found = true;
        }
      } else if ((methodName === 'setAttribute' || methodName === 'toggleAttribute') && node.arguments.length >= 1) {
        if (extractStringLiteral(node.arguments[0]) === 'data-chat-scroll') {
          found = true;
        }
      } else if (methodName === 'setAttributeNS' && node.arguments.length >= 2) {
        if (extractStringLiteral(node.arguments[1]) === 'data-chat-scroll') {
          found = true;
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ((ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === 'chatScroll' &&
        ts.isPropertyAccessExpression(node.left.expression) &&
        node.left.expression.name.text === 'dataset') ||
        (ts.isElementAccessExpression(node.left) &&
          extractStringLiteral(node.left.argumentExpression) === 'chatScroll' &&
          ts.isPropertyAccessExpression(node.left.expression) &&
          node.left.expression.name.text === 'dataset'))
    ) {
      found = true;
    }

    if (!found) ts.forEachChild(node, visit);
    if (createsScope) constObjs.pop();
  };
  visit(sf);
  return found;
}

export function scanForbiddenHostJsx(sourceText: string, fileName: string): string[] {
  const sf = parseTsx(sourceText, fileName);
  const aliasToTag = new Map<string, string>();
  const namespaceImports = new Set<string>();
  for (const tag of FORBIDDEN_HOST_OVERLAY_TAGS) aliasToTag.set(tag, tag);

  // 第一遍采集 import 别名与命名空间
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
    const modMatch = FORBIDDEN_OVERLAY_SPECIFIER_RE.exec(spec);
    if (modMatch && stmt.importClause.name) {
      aliasToTag.set(stmt.importClause.name.text, modMatch[1]!);
    }
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      namespaceImports.add(bindings.name.text);
    } else if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        const imported = el.propertyName?.text ?? el.name.text;
        if (FORBIDDEN_HOST_OVERLAY_TAGS.has(imported)) {
          aliasToTag.set(el.name.text, imported);
        } else if (imported === 'default' && modMatch) {
          aliasToTag.set(el.name.text, modMatch[1]!);
        }
      }
    }
  }

  const resolveForbiddenTag = (expr: ts.Expression | ts.JsxTagNameExpression): string | null => {
    if (ts.isIdentifier(expr)) return aliasToTag.get(expr.text) ?? null;
    if (ts.isPropertyAccessExpression(expr)) {
      const prop = expr.name.text;
      if (
        FORBIDDEN_HOST_OVERLAY_TAGS.has(prop) &&
        ts.isIdentifier(expr.expression) &&
        namespaceImports.has(expr.expression.text)
      ) {
        return prop;
      }
    }
    return null;
  };

  const violations: string[] = [];
  const checkObjectProps = (obj: ts.ObjectLiteralExpression, line: number): void => {
    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
        const key = propKeyName(prop.name);
        if (key && FORBIDDEN_HOST_BOOLEAN_PROPS.has(key)) {
          violations.push(`${fileName}:${line} forbidden prop ${key}`);
        }
      } else if (ts.isSpreadAssignment(prop) && ts.isObjectLiteralExpression(prop.expression)) {
        checkObjectProps(prop.expression, line);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = resolveForbiddenTag(node.tagName);
      if (tag) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push(`${fileName}:${line} direct <${tag}>`);
      }
    } else if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && FORBIDDEN_HOST_BOOLEAN_PROPS.has(node.name.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      violations.push(`${fileName}:${line} forbidden prop ${node.name.text}`);
    } else if (ts.isJsxSpreadAttribute(node) && ts.isObjectLiteralExpression(node.expression)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      checkObjectProps(node.expression, line);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const methodName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;
      if ((methodName === 'createElement' || methodName === 'jsx' || methodName === 'jsxs') && node.arguments.length >= 1) {
        const tag = resolveForbiddenTag(node.arguments[0]!);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (tag) {
          violations.push(`${fileName}:${line} direct <${tag}>`);
        }
        const propsArg = node.arguments[1];
        if (propsArg && ts.isObjectLiteralExpression(propsArg)) {
          checkObjectProps(propsArg, line);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

export function scanPositiveHostWiring(
  sourceText: string,
  fileName: string,
  expectedSurface: ConversationSurfaceProfile['surface'],
  expectedComposerMode: ConversationSurfaceProfile['composerHostMode'],
): string[] {
  const sf = parseTsx(sourceText, fileName);
  let hasShellWithSurface = false;
  let hasNestedViewport = false;
  let hasComposerWithResolver = expectedComposerMode === 'sidechat-exempt';

  const getJsxAttrExpr = (attrs: ts.JsxAttributes, name: string): ts.Expression | undefined => {
    for (const p of attrs.properties) {
      if (ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name) {
        return p.initializer as ts.Expression | undefined;
      }
    }
    return undefined;
  };

  const getJsxStringAttr = (attrs: ts.JsxAttributes, name: string): string | null =>
    extractStringLiteral(getJsxAttrExpr(attrs, name));

  const isResolverCall = (expr: ts.Expression | undefined): boolean => {
    if (!expr) return false;
    const inner = ts.isJsxExpression(expr) ? expr.expression : expr;
    if (!inner || !ts.isCallExpression(inner)) return false;
    const calleeName = ts.isIdentifier(inner.expression)
      ? inner.expression.text
      : ts.isPropertyAccessExpression(inner.expression)
        ? inner.expression.name.text
        : '';
    return calleeName === 'resolveComposerHostForSurface' && extractStringLiteral(inner.arguments[0]) === expectedSurface;
  };

  const shellStack: (string | null)[] = [];
  const visit = (node: ts.Node): void => {
    const directShell = shellStack[shellStack.length - 1];
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement;
      const tag = resolveJsxTagNameText(opening.tagName);
      let pushed: string | null = null;
      if (tag === 'ConversationColumnShell' || tag.endsWith('.ConversationColumnShell')) {
        pushed = getJsxStringAttr(opening.attributes, 'surface');
        if (pushed === expectedSurface) {
          hasShellWithSurface = true;
        }
        shellStack.push(pushed);
      } else {
        if (tag === 'StreamViewport' || tag === 'SessionStreamBody') {
          const attrSurface = getJsxStringAttr(opening.attributes, 'surface');
          if ((attrSurface === null || attrSurface === expectedSurface) && directShell === expectedSurface) {
            hasNestedViewport = true;
          }
        } else if (
          tag === 'Composer' &&
          directShell === expectedSurface &&
          isResolverCall(getJsxAttrExpr(opening.attributes, 'hostMode'))
        ) {
          hasComposerWithResolver = true;
        }
      }
      ts.forEachChild(node, visit);
      if (tag === 'ConversationColumnShell' || tag.endsWith('.ConversationColumnShell')) {
        shellStack.pop();
      }
      return;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      const tag = resolveJsxTagNameText(node.tagName);
      if (tag === 'ConversationColumnShell' || tag.endsWith('.ConversationColumnShell')) {
        if (getJsxStringAttr(node.attributes, 'surface') === expectedSurface) {
          hasShellWithSurface = true;
        }
      } else if (tag === 'StreamViewport' || tag === 'SessionStreamBody') {
        const attrSurface = getJsxStringAttr(node.attributes, 'surface');
        if ((attrSurface === null || attrSurface === expectedSurface) && directShell === expectedSurface) {
          hasNestedViewport = true;
        }
      } else if (
        tag === 'Composer' &&
        directShell === expectedSurface &&
        isResolverCall(getJsxAttrExpr(node.attributes, 'hostMode'))
      ) {
        hasComposerWithResolver = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const issues: string[] = [];
  if (!hasShellWithSurface) issues.push(`${fileName}: missing <ConversationColumnShell surface="${expectedSurface}">`);
  if (!hasNestedViewport) {
    issues.push(`${fileName}: missing <StreamViewport> or <SessionStreamBody> nested inside <ConversationColumnShell surface="${expectedSurface}">`);
  }
  if (!hasComposerWithResolver) {
    issues.push(`${fileName}: missing <Composer hostMode={resolveComposerHostForSurface('${expectedSurface}')}> inside <ConversationColumnShell surface="${expectedSurface}">`);
  }
  return issues;
}

function createPortalCallMatcher(sf: ts.SourceFile): (callee: ts.Expression) => boolean {
  const aliases = new Set<string>(['createPortal']);
  const reactDomNs = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
    const isReactDom = spec === 'react-dom' || spec.startsWith('react-dom/');
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && isReactDom) {
      reactDomNs.add(bindings.name.text);
    } else if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        if ((el.propertyName?.text ?? el.name.text) === 'createPortal') aliases.add(el.name.text);
      }
    }
  }
  return (callee: ts.Expression): boolean => {
    if (ts.isIdentifier(callee)) return aliases.has(callee.text);
    if (ts.isPropertyAccessExpression(callee)) {
      return (
        callee.name.text === 'createPortal' ||
        (ts.isIdentifier(callee.expression) && reactDomNs.has(callee.expression.text) && callee.name.text === 'createPortal')
      );
    }
    if (ts.isElementAccessExpression(callee)) {
      return extractStringLiteral(callee.argumentExpression) === 'createPortal';
    }
    return false;
  };
}

export function containsCreatePortalCall(sourceText: string, fileName: string): boolean {
  const sf = parseTsx(sourceText, fileName);
  const isPortalCallee = createPortalCallMatcher(sf);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isPortalCallee(node.expression)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export function scanPortalResetOwner(sourceText: string, fileName: string): string[] {
  const sf = parseTsx(sourceText, fileName);
  const isPortalCallee = createPortalCallMatcher(sf);
  const resetAliases = new Set<string>(['ConversationSurfaceReset']);
  const issues: string[] = [];

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue;
    const bindings = stmt.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === 'ConversationSurfaceReset') {
          resetAliases.add(el.name.text);
        }
      }
    }
  }

  const unwrapExpr = (node: ts.Expression): ts.Expression => {
    let cur = node;
    while (true) {
      if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur) || ts.isTypeAssertionExpression(cur)) {
        cur = cur.expression;
      } else if (ts.isJsxExpression(cur) && cur.expression) {
        cur = cur.expression;
      } else {
        return cur;
      }
    }
  };

  const isNullishOrBool = (expr: ts.Expression): boolean =>
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(expr) && expr.text === 'undefined');

  const isStrictResetWrapped = (raw: ts.Expression, scopeMap: Map<string, ts.Expression | null>, seen = new Set<string>()): boolean => {
    const expr = unwrapExpr(raw);
    if (isNullishOrBool(expr)) return true;
    if (ts.isJsxElement(expr)) {
      const tag = resolveJsxTagNameText(expr.openingElement.tagName);
      return resetAliases.has(tag) || resetAliases.has(tag.split('.').pop() ?? '');
    }
    if (ts.isJsxFragment(expr)) {
      const meaningful = expr.children.filter((c) => {
        if (ts.isJsxText(c)) return c.text.trim().length > 0;
        return !(ts.isJsxExpression(c) && !c.expression);
      });
      return (
        meaningful.length > 0 &&
        meaningful.every((c) => {
          if (ts.isJsxText(c)) return false;
          if (ts.isJsxExpression(c)) {
            return c.expression !== undefined && isStrictResetWrapped(c.expression, scopeMap, seen);
          }
          return isStrictResetWrapped(c, scopeMap, seen);
        })
      );
    }
    if (ts.isConditionalExpression(expr)) {
      return (
        isStrictResetWrapped(expr.whenTrue, scopeMap, seen) &&
        isStrictResetWrapped(expr.whenFalse, scopeMap, seen)
      );
    }
    if (ts.isBinaryExpression(expr)) {
      if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        return isStrictResetWrapped(expr.right, scopeMap, seen);
      }
      if (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        return (
          isStrictResetWrapped(expr.left, scopeMap, seen) &&
          isStrictResetWrapped(expr.right, scopeMap, seen)
        );
      }
    }
    if (ts.isCallExpression(expr)) {
      const calleeName = ts.isIdentifier(expr.expression)
        ? expr.expression.text
        : ts.isPropertyAccessExpression(expr.expression)
          ? expr.expression.name.text
          : null;
      if ((calleeName === 'createElement' || calleeName === 'jsx' || calleeName === 'jsxs') && expr.arguments.length >= 1) {
        const tag = expr.arguments[0]!;
        if (ts.isIdentifier(tag) && resetAliases.has(tag.text)) return true;
      }
    }
    if (ts.isIdentifier(expr) && scopeMap.has(expr.text) && !seen.has(expr.text)) {
      const bound = scopeMap.get(expr.text);
      if (!bound) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(expr.text);
      return isStrictResetWrapped(bound, scopeMap, nextSeen);
    }
    return false;
  };

  let portalCallCount = 0;
  // 仅跟踪不可重赋值的 const 绑定，同时在同作用域内对 let/var/形参写入 null 遮蔽哨兵，防止内层遮蔽穿透读取外层 const
  const constScopeStack: Map<string, ts.Expression | null>[] = [new Map()];
  const currentScopeView = (): Map<string, ts.Expression | null> => {
    const merged = new Map<string, ts.Expression | null>();
    for (const m of constScopeStack) {
      for (const [k, v] of m) merged.set(k, v);
    }
    return merged;
  };
  const visit = (node: ts.Node): void => {
    const createsScope = ts.isBlock(node) || ts.isFunctionLike(node) || ts.isSourceFile(node);
    if (createsScope && !ts.isSourceFile(node)) {
      const frame = new Map<string, ts.Expression | null>();
      if (ts.isFunctionLike(node)) {
        for (const p of node.parameters) {
          for (const n of collectBindingNames(p.name)) frame.set(n, null);
        }
      }
      constScopeStack.push(frame);
    }

    if (ts.isVariableDeclaration(node)) {
      const isConst =
        Boolean(node.parent) &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0;
      const top = constScopeStack[constScopeStack.length - 1]!;
      if (isConst && ts.isIdentifier(node.name) && node.initializer) {
        top.set(node.name.text, node.initializer);
      } else {
        for (const n of collectBindingNames(node.name)) top.set(n, null);
      }
    }
    if (ts.isCallExpression(node) && isPortalCallee(node.expression) && node.arguments.length >= 1) {
      portalCallCount += 1;
      if (!isStrictResetWrapped(node.arguments[0]!, currentScopeView())) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        issues.push(`${fileName}:${line} createPortal missing root <ConversationSurfaceReset>`);
      }
    }
    ts.forEachChild(node, visit);
    if (createsScope && !ts.isSourceFile(node)) constScopeStack.pop();
  };
  visit(sf);

  if (portalCallCount === 0) {
    issues.push(`${fileName}: registered portal reset owner has no createPortal call`);
  }
  return issues;
}

// ---------------------------------------------------------------- 测试主体

describe('桌面对话流宿主 ARCHITECTURE CONFORMANCE', () => {
  it('SURFACE_PROFILES 与 EXEMPT_CONVERSATION_SURFACES 完备且禁用能力必带 reason（含反例自检）', () => {
    expect(findProfileCapabilityViolations(SURFACE_PROFILES)).toEqual([]);

    for (const profile of Object.values(SURFACE_PROFILES)) {
      expect(existsSync(path.join(ROOT, profile.hostFile)), profile.hostFile).toBe(true);
      expect(() => resolveChatColumnLayout(profile.columnMode)).not.toThrow();
      if (profile.composerHostMode !== 'sidechat-exempt') {
        expect(resolveComposerHostPolicy(profile.composerHostMode).mode).toBe(profile.composerHostMode);
      }
    }

    for (const [exemptKey, exempt] of Object.entries(EXEMPT_CONVERSATION_SURFACES)) {
      expect(existsSync(path.join(ROOT, exempt.hostFile)), exemptKey).toBe(true);
      expect(exempt.reason.trim().length, exemptKey).toBeGreaterThan(0);
    }

    // 反例自检：缺失 reason 的禁用能力必须被抓出（含新增 inlineSubagentDetail）
    const badProfiles: Record<string, ConversationSurfaceProfile> = {
      main: {
        ...SURFACE_PROFILES.main,
        turnRail: { enabled: false, reason: '   ' },
        inlineSubagentDetail: { enabled: false, reason: '' },
      },
    };
    expect(findProfileCapabilityViolations(badProfiles)).toEqual([
      'main.turnRail: disabled capability missing non-empty reason',
      'main.inlineSubagentDetail: disabled capability missing non-empty reason',
    ]);
  });

  it('同心圆角几何（hostRadius - outerGutter === cardRadius）、切点弧高与生产真源交叉一致（含双反例自检）', () => {
    for (const profile of Object.values(SURFACE_PROFILES)) {
      expect(validateConcentricGeometry(profile.concentricGeometry, profile.surface)).toEqual([]);

      // 交叉校验：SURFACE_PROFILES 数值必须与 chatColumnLayout 生产 CSS 类名解析结果严格一致
      const layout = resolveChatColumnLayout(profile.columnMode);
      const parsedGutter = parseBoxTokens(layout.outerGutter.split(/\s+/));
      const parsedRadius = parseBoxTokens(layout.cardRadiusClass.split(/\s+/));
      expect(parsedGutter.pl, `${profile.surface} outerGutter`).toBe(profile.concentricGeometry.outerGutterPx);
      expect(parsedRadius.radius, `${profile.surface} cardRadius`).toBe(profile.concentricGeometry.cardRadiusPx);
    }

    // AST 交叉校验宿主真实外框圆角类名与 profile.concentricGeometry.hostRadiusPx 一致
    const zoomSource = readRel('src/renderer/src/components/mission/MissionControlQuickZoom.tsx');
    const zoomCls = extractJsxElementClassName(
      zoomSource,
      'MissionControlQuickZoom.tsx',
      'DialogFrame',
    );
    expect(zoomCls).not.toBeNull();
    expect(zoomCls!.split(/\s+/)).toContain('rounded-modal');
    expect(parseBoxTokens(['rounded-modal']).radius).toBe(SURFACE_PROFILES['mission-zoom'].concentricGeometry.hostRadiusPx);

    const cardSource = readRel('src/renderer/src/components/mission/LiveSessionCard.tsx');
    const cardCls = extractJsxElementClassName(
      cardSource,
      'LiveSessionCard.tsx',
      'div',
      'data-mc-card',
    );
    expect(cardCls).not.toBeNull();
    expect(cardCls!.split(/\s+/)).toContain('rounded-card');
    expect(parseBoxTokens(['rounded-card']).radius).toBe(SURFACE_PROFILES['mission-card'].concentricGeometry.hostRadiusPx);

    // 交叉校验 ComposerEmbeddedShell 消费 resolveChatColumnLayout，不再手写分化 px-*/rounded-*
    const embeddedShell = readRel('src/renderer/src/components/composer/ComposerEmbeddedShell.tsx');
    expect(embeddedShell).toContain('resolveChatColumnLayout(hostMode)');
    expect(embeddedShell).toContain('layout.outerGutter');
    expect(embeddedShell).toContain('layout.cardRadiusClass');

    // 交叉校验 CSS 滚动条宽度与测试几何常量 SCROLLBAR_W 一致
    const indexCss = readRel('src/renderer/src/styles/index.css');
    const scrollbarBlock = /\*::-webkit-scrollbar\s*\{([^}]+)\}/.exec(indexCss);
    expect(scrollbarBlock).not.toBeNull();
    expect(scrollbarBlock![1]).toMatch(new RegExp(`width:\\s*${SCROLLBAR_W}px\\b`));

    // 反例 1：同心圆角公式失配必抓出
    expect(
      validateConcentricGeometry(
        { hostRadiusPx: 24, outerGutterPx: 12, cardRadiusPx: 16, tangentInsetPx: 16 },
        'bad-zoom',
      ).length,
    ).toBeGreaterThan(0);

    // 反例 2：同心关系成立（24 - 12 === 12），但 tangentInsetPx 过小导致弧高落差 > 1.5px 必独立抓出
    expect(
      validateConcentricGeometry(
        { hostRadiusPx: 24, outerGutterPx: 12, cardRadiusPx: 12, tangentInsetPx: 2 },
        'bad-tangent',
      ),
    ).toEqual([expect.stringContaining('arc drop')]);
  });

  it('滚动槽补偿不变量：chat 档 24 = pr + sbw、mission-* 两态同串（含反例自检）', () => {
    const layouts: Record<ChatColumnMode, ChatColumnLayoutTokens> = {
      chat: resolveChatColumnLayout('chat'),
      'mission-zoom': resolveChatColumnLayout('mission-zoom'),
      'mission-card': resolveChatColumnLayout('mission-card'),
    };
    expect(validateScrollerGutterCompensation(layouts)).toEqual([]);

    // 生产接线：main 的 flag 经 resolveScrollerGutters 派生宽槽，sidechat 保持窄槽
    expect(resolveScrollerGutters('chat', SURFACE_PROFILES.main.scrollerHoverExpand).scrollerGutter).toBe(
      layouts.chat.scrollerGutterWide,
    );
    expect(resolveScrollerGutters('chat', SURFACE_PROFILES.sidechat.scrollerHoverExpand).scrollerGutter).toBe(
      layouts.chat.scrollerGutter,
    );
    expect(
      resolveScrollerGutters('chat', SURFACE_PROFILES.main.scrollerHoverExpand).scrollOverlayGutter,
    ).toBe(layouts.chat.scrollOverlayGutterWide);

    // 反例自检：宽版右内边距换成 pr-2（8 + 12 = 20 ≠ 24）必被抓住
    const badChatLayouts: Record<ChatColumnMode, ChatColumnLayoutTokens> = {
      ...layouts,
      chat: { ...layouts.chat, scrollerGutterWide: 'pl-6 pr-2 [scrollbar-gutter:stable]' },
    };
    expect(validateScrollerGutterCompensation(badChatLayouts)).toEqual([
      expect.stringContaining('chat: wide pr 8 + 12 !== 24'),
      expect.stringContaining('chat: wide (pr + sbw) !== narrow (pr + sbw)'),
    ]);

    // 反例自检：mission 两态不同串也必被抓住
    const badMissionLayouts: Record<ChatColumnMode, ChatColumnLayoutTokens> = {
      ...layouts,
      'mission-zoom': { ...layouts['mission-zoom'], scrollerGutterWide: 'pl-3 pr-0' },
    };
    expect(validateScrollerGutterCompensation(badMissionLayouts)).toEqual([
      expect.stringContaining('mission-zoom: scrollerGutter !== scrollerGutterWide'),
    ]);
  });

  it('反向扫描全仓生产代码中的 useStickToBottom 调用点（覆盖别名/命名空间/require），杜绝第 6 套私生视口（含反例自检）', () => {
    const productFiles = walkRendererProductFiles().filter(
      (f) => f !== 'src/renderer/src/hooks/useStickToBottom.ts' && f !== 'src/renderer/src/hooks/scrollRestoreCore.ts',
    );
    const actualCallers = productFiles
      .filter((f) => usesStickToBottomInSource(readRel(f), f))
      .sort();
    const registered = Object.keys(STICK_TO_BOTTOM_REGISTERED_CALLERS).sort();
    expect(actualCallers).toEqual(registered);

    for (const rel of registered) {
      expect(existsSync(path.join(ROOT, rel)), rel).toBe(true);
    }

    // 反例自检：直接调用、别名 import、命名空间调用与 require 变形均必被捕获
    expect(
      usesStickToBottomInSource(
        `import { useStickToBottom } from '../hooks/useStickToBottom'; export function Rogue() { return useStickToBottom([], 'k'); }`,
        'RogueViewport.tsx',
      ),
    ).toBe(true);
    expect(
      usesStickToBottomInSource(
        `import { useStickToBottom as myHook } from '../hooks/useStickToBottom'; export function Rogue() { return myHook([], 'k'); }`,
        'RogueAlias.tsx',
      ),
    ).toBe(true);
    expect(
      usesStickToBottomInSource(
        `import * as scroll from '../hooks/useStickToBottom'; export function Rogue() { return scroll.useStickToBottom([], 'k'); }`,
        'RogueNs.tsx',
      ),
    ).toBe(true);
    expect(
      usesStickToBottomInSource(
        `export function Rogue() { return require('../hooks/useStickToBottom').useStickToBottom([], 'k'); }`,
        'RogueRequire.tsx',
      ),
    ).toBe(true);
  });

  it('[data-chat-scroll] 属性（含 spread/createElement/setAttribute/dataset）仅在 StreamViewport.tsx 创建，且仅 main 宿主启用（含反例自检）', () => {
    const enabledSurfaces = Object.values(SURFACE_PROFILES)
      .filter((p) => p.dataChatScroll)
      .map((p) => p.surface);
    expect(enabledSurfaces).toEqual(['main']);

    const creators = walkRendererProductFiles().filter((f) => createsDataChatScrollAttribute(readRel(f), f));
    expect(creators).toEqual(['src/renderer/src/components/stream/StreamViewport.tsx']);

    expect(
      createsDataChatScrollAttribute(`export const X = () => <div data-chat-scroll="x" />;`, 'Rogue.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export const X = () => <div {...{ 'data-chat-scroll': 'x' }} />;`, 'RogueSpread.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export const X = () => <div {...{ ['data-' + 'chat-scroll']: 'x' }} />;`, 'RogueComputed.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export const X = () => React.createElement('div', { 'data-chat-scroll': 'x' });`, 'RogueCreateEl.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export const X = (n: React.ReactElement) => React.cloneElement(n, { 'data-chat-scroll': 'x' });`, 'RogueCloneEl.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function f(el: HTMLElement) { el.setAttribute('data-chat-scroll', 'x'); }`, 'RogueSetAttr.ts'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function f(el: HTMLElement) { el.setAttributeNS(null, 'data-chat-scroll', 'x'); }`, 'RogueSetAttrNs.ts'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function f(el: HTMLElement) { el.dataset.chatScroll = 'x'; }`, 'RogueDataset.ts'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function f(el: HTMLElement) { el.dataset['chatScroll'] = 'x'; }`, 'RogueDatasetBracket.ts'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function RogueSpreadVar() { const props = { 'data-chat-scroll': 'x' }; return <div {...props} />; }`, 'RogueSpreadVar.tsx'),
    ).toBe(true);
    expect(
      createsDataChatScrollAttribute(`export function f(el: HTMLElement) { el.toggleAttribute('data-chat-scroll', true); }`, 'RogueToggleAttr.ts'),
    ).toBe(true);
  });

  it('AST 正向校验四大宿主嵌套接入与反向禁止绕过直挂浮层/旧开关 prop（含变形反例自检）', () => {
    const allViolations = UNIFIED_HOST_WRAPPER_FILES.flatMap((rel) =>
      scanForbiddenHostJsx(readRel(rel), rel),
    );
    expect(allViolations).toEqual([]);

    // 正向 wiring：所有统一宿主都必须包 ConversationColumnShell + 接 StreamViewport/SessionStreamBody + 使用 resolveComposerHostForSurface
    for (const profile of Object.values(SURFACE_PROFILES)) {
      expect(
        scanPositiveHostWiring(
          readRel(profile.hostFile),
          profile.hostFile,
          profile.surface,
          profile.composerHostMode,
        ),
      ).toEqual([]);
    }
    expect(readRel('src/renderer/src/components/mission/SessionStreamBody.tsx')).toContain('<StreamViewport');

    // 反向禁用变形自检：直接标签、别名、命名空间、createElement、直接 prop 与展开 prop
    const fakeViolations = scanForbiddenHostJsx(
      `import QP, { QuestionPin as PinAlias } from './QuestionPin';
import * as Overlays from './overlays';
export function BadHost() {
  return (
    <>
      <QuestionPin sessionId="a" scrollRef={r} />
      <QP sessionId="a" scrollRef={r} />
      <PinAlias sessionId="a" scrollRef={r} />
      <Overlays.TurnRail sessionId="a" scrollRef={r} />
      {React.createElement(Overlays.PermissionSheet, { sessionId: 'a', showTurnRail: false })}
      <SessionStreamBody showQuestionPin={false} {...{ showPermissionSheet: false }} />
    </>
  );
}`,
      'BadHost.tsx',
    );
    expect(fakeViolations).toEqual([
      'BadHost.tsx:6 direct <QuestionPin>',
      'BadHost.tsx:7 direct <QuestionPin>',
      'BadHost.tsx:8 direct <QuestionPin>',
      'BadHost.tsx:9 direct <TurnRail>',
      'BadHost.tsx:10 direct <PermissionSheet>',
      'BadHost.tsx:10 forbidden prop showTurnRail',
      'BadHost.tsx:11 forbidden prop showQuestionPin',
      'BadHost.tsx:11 forbidden prop showPermissionSheet',
    ]);

    // 正向反例自检：漏包外壳、仅并列未嵌套、游离 Composer 或内层 shell 错配均必被抓出
    expect(
      scanPositiveHostWiring(
        `export function Unwired() { return <><ConversationColumnShell surface="mission-zoom" /><StreamViewport surface="mission-zoom" /><Composer /></>; }`,
        'Unwired.tsx',
        'mission-zoom',
        'mission-zoom',
      ),
    ).toEqual([
      'Unwired.tsx: missing <StreamViewport> or <SessionStreamBody> nested inside <ConversationColumnShell surface="mission-zoom">',
      "Unwired.tsx: missing <Composer hostMode={resolveComposerHostForSurface('mission-zoom')}> inside <ConversationColumnShell surface=\"mission-zoom\">",
    ]);
    expect(
      scanPositiveHostWiring(
        `export function MismatchedNested() { return <ConversationColumnShell surface="mission-zoom"><ConversationColumnShell surface="main"><StreamViewport /></ConversationColumnShell></ConversationColumnShell>; }`,
        'MismatchedNested.tsx',
        'mission-zoom',
        'mission-zoom',
      ),
    ).toEqual([
      'MismatchedNested.tsx: missing <StreamViewport> or <SessionStreamBody> nested inside <ConversationColumnShell surface="mission-zoom">',
      "MismatchedNested.tsx: missing <Composer hostMode={resolveComposerHostForSurface('mission-zoom')}> inside <ConversationColumnShell surface=\"mission-zoom\">",
    ]);
    expect(
      scanPositiveHostWiring(
        `export function StrayComposer() { return <><ConversationColumnShell surface="mission-zoom"><StreamViewport /></ConversationColumnShell><Composer hostMode={resolveComposerHostForSurface('mission-zoom')} /></>; }`,
        'StrayComposer.tsx',
        'mission-zoom',
        'mission-zoom',
      ),
    ).toEqual([
      "StrayComposer.tsx: missing <Composer hostMode={resolveComposerHostForSurface('mission-zoom')}> inside <ConversationColumnShell surface=\"mission-zoom\">",
    ]);
  });

  it('全部 REGISTERED_PORTAL_RESET_OWNERS 必须将 createPortal 直接包裹在 <ConversationSurfaceReset> 内（含反例自检）', () => {
    for (const rel of REGISTERED_PORTAL_RESET_OWNERS) {
      expect(existsSync(path.join(ROOT, rel)), rel).toBe(true);
      expect(scanPortalResetOwner(readRel(rel), rel)).toEqual([]);
    }

    // 列外独立页面/控件（非对话列后代）显式登记豁免；其余 components/*.tsx 与列内目录不得新增未登记 createPortal
    const NON_COLUMN_PORTAL_ALLOWLIST = new Set<string>([
      'src/renderer/src/components/ArchivedView.tsx',
      'src/renderer/src/components/FolderBrowserModal.tsx',
      'src/renderer/src/components/SessionUsageChip.tsx',
      'src/renderer/src/components/SettingsPricingPane.tsx',
    ]);
    for (const rel of NON_COLUMN_PORTAL_ALLOWLIST) {
      expect(existsSync(path.join(ROOT, rel)), rel).toBe(true);
    }

    const ownerSet = new Set<string>(REGISTERED_PORTAL_RESET_OWNERS);
    const topComponentFiles = readdirSync(path.join(ROOT, 'src/renderer/src/components'), { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name))
      .map((e) => `src/renderer/src/components/${e.name}`);
    const shellReachableFiles = Array.from(
      new Set([
        ...UNIFIED_HOST_WRAPPER_FILES,
        ...topComponentFiles,
        ...walkRendererProductFiles('src/renderer/src/components/composer'),
        ...walkRendererProductFiles('src/renderer/src/components/stream'),
        ...walkRendererProductFiles('src/renderer/src/components/mission'),
      ]),
    )
      .filter((rel) => !NON_COLUMN_PORTAL_ALLOWLIST.has(rel))
      .sort();
    const nonOwnerPortalFiles = shellReachableFiles.filter(
      (rel) => !ownerSet.has(rel) && containsCreatePortalCall(readRel(rel), rel),
    );
    expect(nonOwnerPortalFiles).toEqual([]);

    // 严格根包裹反例自检：直传、兄弟未包碎片、prop 伪装、条件未全包、别名/下标调用、let 覆写均必被抓出
    for (const [snippet, name, line] of [
      [`import { createPortal } from 'react-dom'; export function Bad1() { return createPortal(<div />, document.body); }`, 'Bad1.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad2() { return createPortal(<><Backdrop /><ConversationSurfaceReset><div /></ConversationSurfaceReset></>, document.body); }`, 'Bad2.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad3() { return createPortal(<div prop={<ConversationSurfaceReset />} />, document.body); }`, 'Bad3.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad4({ c }: { c: boolean }) { return createPortal(c ? <div /> : <ConversationSurfaceReset><div /></ConversationSurfaceReset>, document.body); }`, 'Bad4.tsx', 1],
      [`import { createPortal as cp } from 'react-dom'; export function Bad5() { return cp(<div />, document.body); }`, 'Bad5.tsx', 1],
      [`import * as ReactDOM from 'react-dom'; export function Bad6() { return ReactDOM['createPortal'](<div />, document.body); }`, 'Bad6.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad7() { let body = <ConversationSurfaceReset><div /></ConversationSurfaceReset>; body = <div />; return createPortal(body, document.body); }`, 'Bad7.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad8() { const body = <ConversationSurfaceReset><div /></ConversationSurfaceReset>; { let body = <div />; return createPortal(body, document.body); } }`, 'Bad8.tsx', 1],
      [`import { createPortal } from 'react-dom'; export function Bad9() { const body = <ConversationSurfaceReset><div /></ConversationSurfaceReset>; const inner = (body: JSX.Element) => createPortal(body, document.body); return inner(<div />); }`, 'Bad9.tsx', 1],
    ] as const) {
      expect(scanPortalResetOwner(snippet, name), name).toEqual([
        `${name}:${line} createPortal missing root <ConversationSurfaceReset>`,
      ]);
    }
    expect(
      containsCreatePortalCall(`import * as ReactDOM from 'react-dom'; export const x = () => ReactDOM['createPortal'](<div />, document.body);`, 'SubscriptPortal.tsx'),
    ).toBe(true);
  });
});
