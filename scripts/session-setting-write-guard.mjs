#!/usr/bin/env node
/**
 * session-setting-write-guard — 双端运行期设置切换单写出口与零引擎分支 AST 守卫。
 *
 * 规则：
 *   S1. 桌面 IPC 单写入口：除 `chatStoreSessionActions.ts`、`chatStoreRuntime.ts` 外，
 *       `src/renderer/src/**` 不得访问 `sessionSetModel` / `sessionSetEffort` /
 *       `sessionSetMode` / `sessionSetSubagentModel`。
 *   S2. 桌面组件零绕行：`src/renderer/src/{components,hooks,pages}/**` 不得从
 *       `useChatStore` 选择或读取 `setModel` / `setMode` / `setSessionEffort` /
 *       `setSubagentModel`（不误报组件局部 `useState` 的 `setMode`）。
 *   S3. 手机 RPC 单写入口：除 `mobile/src/services/sessionSettingController.ts` 外，
 *       `mobile/src/**` 不得调用 `*.call('session.setModel|setEffort|setMode|setSubagentModel', ...)`。
 *   S4. 生效反馈 UI/控制器零引擎名比较：`SettingEffectToast.tsx`、`sessionSettingController.ts`
 *       （双端）、`permissionSwitch.ts` 不得出现 `engine === '<id>'` 或 `switch (engine)`。
 *
 * 自检（--selftest）：验证 S1-S4 合成正/反例 + `package.json` 与 `scripts/run-gates.mjs` 接线不变量。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const S1_ALLOWLIST = new Set([
  'src/renderer/src/store/chatStoreSessionActions.ts',
  'src/renderer/src/store/chatStoreRuntime.ts',
]);
const IPC_METHODS = new Set([
  'sessionSetModel',
  'sessionSetEffort',
  'sessionSetMode',
  'sessionSetSubagentModel',
]);

const STORE_MUTATORS = new Set([
  'setModel',
  'setMode',
  'setSessionEffort',
  'setSubagentModel',
]);

const S3_ALLOWLIST = new Set([
  'mobile/src/services/sessionSettingController.ts',
]);
const RPC_METHODS = new Set([
  'session.setModel',
  'session.setEffort',
  'session.setMode',
  'session.setSubagentModel',
]);

const S4_TARGETS = new Set([
  'src/renderer/src/components/SettingEffectToast.tsx',
  'src/renderer/src/store/sessionSettingController.ts',
  'mobile/src/services/sessionSettingController.ts',
  'mobile/src/components/permissionSwitch.ts',
]);

function normalizeRel(rel) {
  return rel.replace(/\\/g, '/');
}

function isProductFile(rel) {
  if (!/\.(ts|tsx|mts|cts)$/u.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/u.test(rel) || /\.(test|spec)\./u.test(rel)) return false;
  return !/(^|\/)(?:__fixtures__|fixtures|node_modules|dist|out)\//u.test(rel);
}

function walkProductFiles(root, rel, out) {
  const abs = path.join(root, rel);
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git', 'coverage'].includes(entry.name)) continue;
      walkProductFiles(root, childRel, out);
    } else if (isProductFile(childRel)) {
      out.push(normalizeRel(childRel));
    }
  }
}

export function parseEngineIds(root = ROOT) {
  for (const rel of ['src/shared/domain/engine.ts', 'src/shared/types.ts']) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const match = /export type EngineId\s*=\s*([^;]+);/u.exec(readFileSync(abs, 'utf8'));
    if (match) {
      return [...match[1].matchAll(/'([a-z][\w-]*)'/gu)].map((m) => m[1]);
    }
  }
  return [];
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function createScope(parent = null, isVarScope = parent === null) {
  const scope = {
    parent,
    isVarScope,
    varScope: null,
    constStrings: new Map(), // name -> Set<string> | null
    selectorFns: new Map(),  // name -> Array<{ node, definitionScope }> | null
    arrayItems: new Map(),   // name -> IterableRec | null
    objectProps: new Map(),  // name -> Map<string, ValDesc> | null
    definedVars: new Map(),  // name -> boolean
    selectorParams: new Map(), // name -> boolean
    caseBlockClasses: new Set(),
    cyberslotsAliases: new Map(),
    ipcCallAliases: new Map(),
    storeHookAliases: new Map(),
    storeGetStateAliases: new Map(),
    storeStateAliases: new Map(),
    rpcClientAliases: new Map(),
    rpcCallAliases: new Map(),
    engineAliases: new Map(),
  };
  scope.varScope = isVarScope || !parent ? scope : parent.varScope;
  return scope;
}

function lookupMap(scope, field, name) {
  let cur = scope;
  while (cur) {
    if (cur[field].has(name)) return cur[field].get(name);
    cur = cur.parent;
  }
  return undefined;
}

function lookupStringValues(scope, name) {
  const val = lookupMap(scope, 'constStrings', name);
  return val instanceof Set ? [...val] : [];
}

function lookupBool(scope, field, name) {
  return lookupMap(scope, field, name) === true;
}

function collectPatternNames(pattern, out = []) {
  if (!pattern) return out;
  const cur = unwrapExpr(pattern);
  if (!cur) return out;
  if (ts.isIdentifier(cur)) {
    out.push(cur.text);
  } else if (ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur)) {
    for (const el of cur.elements) {
      if (ts.isBindingElement(el)) collectPatternNames(el.name, out);
    }
  } else if (ts.isArrayLiteralExpression(cur)) {
    for (const el of cur.elements) {
      if (ts.isOmittedExpression(el)) continue;
      if (ts.isSpreadElement(el)) {
        collectPatternNames(el.expression, out);
      } else if (ts.isBinaryExpression(el) && el.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        collectPatternNames(el.left, out);
      } else {
        collectPatternNames(el, out);
      }
    }
  } else if (ts.isObjectLiteralExpression(cur)) {
    for (const prop of cur.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        out.push(prop.name.text);
      } else if (ts.isSpreadAssignment(prop)) {
        collectPatternNames(prop.expression, out);
      } else if (ts.isPropertyAssignment(prop)) {
        const rhs = unwrapExpr(prop.initializer);
        if (rhs && ts.isBinaryExpression(rhs) && rhs.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          collectPatternNames(rhs.left, out);
        } else {
          collectPatternNames(prop.initializer, out);
        }
      }
    }
  }
  return out;
}

function shadowBinding(scope, name) {
  if (!name) return;
  scope.constStrings.set(name, null);
  scope.selectorFns.set(name, null);
  scope.arrayItems.set(name, null);
  scope.objectProps.set(name, null);
  scope.definedVars.set(name, false);
  scope.selectorParams.set(name, false);
  scope.cyberslotsAliases.set(name, false);
  scope.ipcCallAliases.set(name, false);
  scope.storeHookAliases.set(name, false);
  scope.storeGetStateAliases.set(name, false);
  scope.storeStateAliases.set(name, false);
  scope.rpcClientAliases.set(name, false);
  scope.rpcCallAliases.set(name, false);
  if (name !== 'engine' && name !== 'engineId' && name !== 'resolvedEngine') {
    scope.engineAliases.set(name, false);
  }
}

function writeStringValues(scope, name, values, merge) {
  if (values.length === 0) {
    if (!merge) scope.constStrings.set(name, null);
    return;
  }
  const existing = merge ? scope.constStrings.get(name) : undefined;
  const next = existing instanceof Set ? new Set(existing) : new Set();
  for (const v of values) next.add(v);
  scope.constStrings.set(name, next);
}

function writeSelectorFns(scope, name, recs, merge) {
  if (recs.length === 0) return;
  const existing = merge ? scope.selectorFns.get(name) : undefined;
  const next = Array.isArray(existing) ? [...existing] : [];
  for (const rec of recs) {
    if (!next.some((x) => x.node === rec.node && x.definitionScope === rec.definitionScope)) {
      next.push(rec);
    }
  }
  scope.selectorFns.set(name, next);
}

function emptyValDesc() {
  return {
    strings: [],
    selectors: [],
    isSelectorParam: false,
    iterable: null,
    props: null,
    hasUnknownProps: false,
    definitelyDefined: false,
    definitelyMissing: false,
  };
}

function cloneValDesc(src) {
  if (!src) return emptyValDesc();
  return {
    strings: [...src.strings],
    selectors: [...src.selectors],
    isSelectorParam: Boolean(src.isSelectorParam),
    iterable: src.iterable ? cloneIterableRec(src.iterable) : null,
    props: src.props ? clonePropsMap(src.props) : null,
    hasUnknownProps: Boolean(src.hasUnknownProps),
    definitelyDefined: Boolean(src.definitelyDefined),
    definitelyMissing: Boolean(src.definitelyMissing),
  };
}

function clonePropsMap(src) {
  const out = new Map();
  if (!src) return out;
  for (const [k, v] of src.entries()) out.set(k, cloneValDesc(v));
  return out;
}

function mergePropsMap(target, source) {
  if (!source) return target;
  for (const [k, v] of source.entries()) {
    const cur = target.get(k);
    if (!cur) {
      const copy = cloneValDesc(v);
      copy.definitelyDefined = false;
      copy.definitelyMissing = false;
      target.set(k, copy);
    } else {
      mergeValDesc(cur, v);
    }
  }
  for (const [k, cur] of target.entries()) {
    if (!source.has(k)) {
      cur.definitelyDefined = false;
      cur.definitelyMissing = false;
    }
  }
  return target;
}

function cloneIterableRec(src) {
  return {
    strings: [...src.strings],
    selectors: [...src.selectors],
    hasSelectorParam: Boolean(src.hasSelectorParam),
    elements: Array.isArray(src.elements) ? src.elements.map((el) => cloneValDesc(el)) : null,
    elementUnion: cloneValDesc(src.elementUnion),
    hasUnionInit: Boolean(src.hasUnionInit),
    hasUnknown: Boolean(src.hasUnknown),
    definitelyNonEmpty: Boolean(src.definitelyNonEmpty),
  };
}

function combineTupleElements(elemsA, elemsB) {
  if (!Array.isArray(elemsA) || !Array.isArray(elemsB)) return null;
  const len = Math.max(elemsA.length, elemsB.length);
  const combined = [];
  for (let i = 0; i < len; i++) {
    if (i < elemsA.length && i < elemsB.length) {
      const el = cloneValDesc(elemsA[i]);
      mergeValDesc(el, elemsB[i]);
      combined.push(el);
    } else {
      const presentEl = i < elemsA.length ? elemsA[i] : elemsB[i];
      const el = cloneValDesc(presentEl);
      el.definitelyDefined = false;
      el.definitelyMissing = Boolean(presentEl.definitelyMissing);
      combined.push(el);
    }
  }
  return combined;
}

function mergeValDescContent(target, source) {
  if (!source) return target;
  if (source.strings.length > 0) {
    const strSet = new Set(target.strings);
    for (const v of source.strings) {
      if (!strSet.has(v)) {
        strSet.add(v);
        target.strings.push(v);
      }
    }
  }
  for (const rec of source.selectors) {
    if (!target.selectors.some((x) => x.node === rec.node && x.definitionScope === rec.definitionScope)) {
      target.selectors.push(rec);
    }
  }
  if (source.isSelectorParam) target.isSelectorParam = true;
  if (source.iterable) {
    if (!target.iterable) {
      target.iterable = cloneIterableRec(source.iterable);
    } else {
      mergeIterableItems(target.iterable, source.iterable);
      target.iterable.elements = combineTupleElements(target.iterable.elements, source.iterable.elements);
      target.iterable.definitelyNonEmpty = Boolean(
        target.iterable.definitelyNonEmpty && source.iterable.definitelyNonEmpty,
      );
    }
  }
  if (source.hasUnknownProps) target.hasUnknownProps = true;
  if (source.props) {
    if (!target.props) {
      target.props = clonePropsMap(source.props);
      for (const v of target.props.values()) {
        v.definitelyDefined = false;
        v.definitelyMissing = false;
      }
    } else {
      mergePropsMap(target.props, source.props);
    }
  } else if (target.props) {
    for (const v of target.props.values()) {
      v.definitelyDefined = false;
      v.definitelyMissing = false;
    }
  }
  return target;
}

function mergeValDesc(target, source) {
  if (!source) return target;
  mergeValDescContent(target, source);
  target.definitelyDefined = Boolean(target.definitelyDefined && source.definitelyDefined);
  target.definitelyMissing = Boolean(target.definitelyMissing && source.definitelyMissing);
  return target;
}

function unionTwoValDescs(left, right) {
  const out = cloneValDesc(left);
  mergeValDesc(out, right);
  return out;
}

function mergeIterableItems(target, source) {
  if (!source) {
    target.hasUnknown = true;
    target.elementUnion.definitelyDefined = false;
    target.hasUnionInit = true;
    return target;
  }
  if (source.strings.length > 0) {
    const strSet = new Set(target.strings);
    for (const v of source.strings) {
      if (!strSet.has(v)) {
        strSet.add(v);
        target.strings.push(v);
      }
    }
  }
  for (const rec of source.selectors) {
    if (!target.selectors.some((x) => x.node === rec.node && x.definitionScope === rec.definitionScope)) {
      target.selectors.push(rec);
    }
  }
  if (source.hasSelectorParam) target.hasSelectorParam = true;
  if (source.hasUnionInit) {
    if (!target.hasUnionInit) {
      target.elementUnion = cloneValDesc(source.elementUnion);
      target.hasUnionInit = true;
    } else {
      mergeValDesc(target.elementUnion, source.elementUnion);
    }
  }
  if (source.hasUnknown) target.hasUnknown = true;
  return target;
}

function writeArrayItems(scope, name, items, merge) {
  const existing = merge ? scope.arrayItems.get(name) : undefined;
  if (!items) {
    if (!merge) {
      scope.arrayItems.set(name, null);
    } else if (existing && typeof existing === 'object') {
      const next = cloneIterableRec(existing);
      next.hasUnknown = true;
      next.definitelyNonEmpty = false;
      next.elements = null;
      next.elementUnion.definitelyDefined = false;
      scope.arrayItems.set(name, next);
    }
    return;
  }
  if (!merge) {
    scope.arrayItems.set(name, items);
    return;
  }
  const next = {
    strings: [],
    selectors: [],
    hasSelectorParam: false,
    elements:
      existing && typeof existing === 'object'
        ? combineTupleElements(existing.elements, items.elements)
        : null,
    elementUnion: emptyValDesc(),
    hasUnionInit: false,
    hasUnknown: existing === null,
    definitelyNonEmpty: Boolean(
      existing && typeof existing === 'object' && existing.definitelyNonEmpty && items.definitelyNonEmpty,
    ),
  };
  if (existing && typeof existing === 'object') mergeIterableItems(next, existing);
  mergeIterableItems(next, items);
  scope.arrayItems.set(name, next);
}

function writeObjectProps(scope, name, props, merge) {
  const existing = merge ? scope.objectProps.get(name) : undefined;
  if (!props) {
    if (!merge) scope.objectProps.set(name, null);
    return;
  }
  if (!merge) {
    scope.objectProps.set(name, clonePropsMap(props));
    return;
  }
  const next = existing instanceof Map ? clonePropsMap(existing) : new Map();
  mergePropsMap(next, props);
  scope.objectProps.set(name, next);
}

const MAX_CARTESIAN = 16;

function evalStringValues(node, scope) {
  const inner = unwrapExpr(node);
  if (!inner) return [];
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return [inner.text];
  }
  if (ts.isIdentifier(inner) && scope) {
    return lookupStringValues(scope, inner.text);
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lefts = evalStringValues(inner.left, scope);
    const rights = evalStringValues(inner.right, scope);
    if (lefts.length === 0 || rights.length === 0) return [];
    const out = [];
    for (const l of lefts) {
      for (const r of rights) {
        if (out.length < MAX_CARTESIAN) out.push(l + r);
      }
    }
    return out;
  }
  if (ts.isTemplateExpression(inner)) {
    let acc = [inner.head.text];
    for (const span of inner.templateSpans) {
      const parts = evalStringValues(span.expression, scope);
      if (parts.length === 0) return [];
      const next = [];
      for (const prefix of acc) {
        for (const part of parts) {
          if (next.length < MAX_CARTESIAN) next.push(prefix + part + span.literal.text);
        }
      }
      acc = next;
    }
    return acc;
  }
  return [];
}

function evalStringExpr(node, scope) {
  const vals = evalStringValues(node, scope);
  return vals.length === 1 ? vals[0] : undefined;
}

function evalValueDesc(expr, scope, seenNodes = new Set()) {
  const inner = unwrapExpr(expr);
  if (!inner || seenNodes.has(inner)) return emptyValDesc();
  if (ts.isIdentifier(inner) && scope) {
    const out = emptyValDesc();
    out.strings = lookupStringValues(scope, inner.text);
    const selRecs = lookupMap(scope, 'selectorFns', inner.text);
    if (Array.isArray(selRecs) && selRecs.length > 0) out.selectors = [...selRecs];
    out.isSelectorParam = lookupBool(scope, 'selectorParams', inner.text);
    const arrRec = lookupMap(scope, 'arrayItems', inner.text);
    if (arrRec && typeof arrRec === 'object') out.iterable = cloneIterableRec(arrRec);
    const propRec = lookupMap(scope, 'objectProps', inner.text);
    if (propRec instanceof Map) out.props = clonePropsMap(propRec);
    out.definitelyDefined = lookupBool(scope, 'definedVars', inner.text) || out.isSelectorParam;
    if (inner.text === 'undefined' && !out.definitelyDefined && lookupMap(scope, 'definedVars', 'undefined') === undefined) {
      out.definitelyMissing = true;
    }
    return out;
  }
  if (ts.isArrayLiteralExpression(inner)) {
    const out = emptyValDesc();
    out.iterable = evalIterableItems(inner, scope, seenNodes);
    out.definitelyDefined = true;
    return out;
  }
  seenNodes.add(inner);
  try {
    if (ts.isConditionalExpression(inner)) {
      return unionTwoValDescs(
        evalValueDesc(inner.whenTrue, scope, seenNodes),
        evalValueDesc(inner.whenFalse, scope, seenNodes),
      );
    }
    const out = emptyValDesc();
    out.strings = evalStringValues(inner, scope);
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
      out.selectors.push({ node: inner, definitionScope: scope });
      out.definitelyDefined = true;
    } else if (ts.isVoidExpression(inner)) {
      out.definitelyMissing = true;
    } else if (ts.isObjectLiteralExpression(inner)) {
      const props = new Map();
      let hasUnknownProps = false;
      for (const prop of inner.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key =
            ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined;
          if (key) {
            props.set(key, evalValueDesc(prop.initializer, scope, seenNodes));
          } else {
            hasUnknownProps = true;
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          props.set(prop.name.text, evalValueDesc(prop.name, scope, seenNodes));
        } else if (ts.isSpreadAssignment(prop)) {
          const sub = evalValueDesc(prop.expression, scope, seenNodes);
          if (sub.props) {
            if (sub.hasUnknownProps) {
              hasUnknownProps = true;
              for (const [k, existingVal] of props.entries()) {
                if (!sub.props.has(k)) {
                  existingVal.definitelyDefined = false;
                  existingVal.definitelyMissing = false;
                }
              }
            }
            for (const [k, v] of sub.props.entries()) props.set(k, cloneValDesc(v));
          } else {
            hasUnknownProps = true;
            for (const existingVal of props.values()) {
              existingVal.definitelyDefined = false;
              existingVal.definitelyMissing = false;
            }
          }
        }
      }
      out.props = props;
      out.hasUnknownProps = hasUnknownProps;
      out.definitelyDefined = true;
    } else if (
      out.strings.length > 0 ||
      ts.isNumericLiteral(inner) ||
      ts.isBigIntLiteral(inner) ||
      ts.isRegularExpressionLiteral(inner) ||
      ts.isClassExpression(inner) ||
      inner.kind === ts.SyntaxKind.TrueKeyword ||
      inner.kind === ts.SyntaxKind.FalseKeyword ||
      inner.kind === ts.SyntaxKind.NullKeyword
    ) {
      out.definitelyDefined = true;
    }
    return out;
  } finally {
    seenNodes.delete(inner);
  }
}

function evalIterableItems(expr, scope, seenNodes = new Set()) {
  const inner = unwrapExpr(expr);
  if (!inner || seenNodes.has(inner)) return null;
  if (ts.isIdentifier(inner)) {
    const rec = lookupMap(scope, 'arrayItems', inner.text);
    if (!rec || typeof rec !== 'object') return null;
    return cloneIterableRec(rec);
  }
  seenNodes.add(inner);
  try {
    if (ts.isConditionalExpression(inner)) {
      const left = evalIterableItems(inner.whenTrue, scope, seenNodes);
      const right = evalIterableItems(inner.whenFalse, scope, seenNodes);
      if (!left && !right) return null;
      const out = {
        strings: [],
        selectors: [],
        hasSelectorParam: false,
        elements: left && right ? combineTupleElements(left.elements, right.elements) : null,
        elementUnion: emptyValDesc(),
        hasUnionInit: false,
        hasUnknown: !left || !right,
        definitelyNonEmpty: Boolean(left?.definitelyNonEmpty && right?.definitelyNonEmpty),
      };
      if (left) mergeIterableItems(out, left);
      if (right) mergeIterableItems(out, right);
      if (!left || !right) {
        out.elementUnion.definitelyDefined = false;
        out.hasUnionInit = true;
      }
      return out;
    }
    if (!ts.isArrayLiteralExpression(inner)) return null;
    const out = {
      strings: [],
      selectors: [],
      hasSelectorParam: false,
      elements: [],
      elementUnion: emptyValDesc(),
      hasUnionInit: false,
      hasUnknown: false,
      definitelyNonEmpty: false,
    };
    const strSet = new Set();
    let tupleValid = true;
    for (const elem of inner.elements) {
      if (ts.isSpreadElement(elem)) {
        const sub = evalIterableItems(elem.expression, scope, seenNodes);
        if (sub?.definitelyNonEmpty) out.definitelyNonEmpty = true;
        mergeIterableItems(out, sub);
        if (sub && sub.strings.length > 0) {
          for (const v of sub.strings) strSet.add(v);
        }
        if (tupleValid && sub && Array.isArray(sub.elements)) {
          for (const subEl of sub.elements) out.elements.push(cloneValDesc(subEl));
        } else {
          tupleValid = false;
          out.elements = null;
        }
        continue;
      }
      out.definitelyNonEmpty = true;
      const val = ts.isOmittedExpression(elem)
        ? (() => {
            const missing = emptyValDesc();
            missing.definitelyMissing = true;
            return missing;
          })()
        : evalValueDesc(elem, scope, seenNodes);
      const resolvedElem =
        val.strings.length > 0 ||
        val.selectors.length > 0 ||
        val.isSelectorParam ||
        val.iterable !== null ||
        val.props !== null ||
        val.definitelyDefined ||
        val.definitelyMissing;
      if (!resolvedElem) out.hasUnknown = true;
      for (const v of val.strings) {
        if (!strSet.has(v)) {
          strSet.add(v);
          out.strings.push(v);
        }
      }
      for (const rec of val.selectors) {
        if (!out.selectors.some((x) => x.node === rec.node && x.definitionScope === rec.definitionScope)) {
          out.selectors.push(rec);
        }
      }
      if (val.isSelectorParam) out.hasSelectorParam = true;
      if (!out.hasUnionInit) {
        out.elementUnion = cloneValDesc(val);
        out.hasUnionInit = true;
      } else {
        mergeValDesc(out.elementUnion, val);
      }
      if (tupleValid) out.elements.push(val);
    }
    return out;
  } finally {
    seenNodes.delete(inner);
  }
}

function hasDynamicPrefix(node, prefix, scope) {
  const inner = unwrapExpr(node);
  if (!inner) return false;
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    if (evalStringValues(inner.left, scope).some((v) => v.startsWith(prefix))) return true;
    return hasDynamicPrefix(inner.left, prefix, scope);
  }
  if (ts.isTemplateExpression(inner)) {
    return inner.head.text.startsWith(prefix);
  }
  return false;
}

function extractReflectGet(node, scope) {
  const cur = unwrapExpr(node);
  if (!cur || !ts.isCallExpression(cur) || cur.arguments.length < 2) return undefined;
  const callee = unwrapExpr(cur.expression);
  if (!callee || !ts.isPropertyAccessExpression(callee)) return undefined;
  const base = unwrapExpr(callee.expression);
  if (!base || !ts.isIdentifier(base) || base.text !== 'Reflect' || callee.name.text !== 'get') {
    return undefined;
  }
  return {
    target: cur.arguments[0],
    propNode: cur.arguments[1],
    props: evalStringValues(cur.arguments[1], scope),
    prop: evalStringExpr(cur.arguments[1], scope),
  };
}

function extractBoundTarget(node, scope) {
  const cur = unwrapExpr(node);
  if (!cur || !ts.isCallExpression(cur)) return undefined;
  const callee = unwrapExpr(cur.expression);
  if (!callee) return undefined;
  if (accessedPropName(callee, scope) !== 'bind') return undefined;
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    return unwrapExpr(callee.expression);
  }
  const rg = extractReflectGet(callee, scope);
  return rg ? unwrapExpr(rg.target) : undefined;
}

function accessedPropValues(node, scope) {
  if (ts.isPropertyAccessExpression(node)) return [node.name.text];
  if (ts.isElementAccessExpression(node)) return evalStringValues(node.argumentExpression, scope);
  return [];
}

function accessedPropName(node, scope) {
  const vals = accessedPropValues(node, scope);
  return vals.length === 1 ? vals[0] : undefined;
}

function isInTypePosition(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur)
    ) {
      return true;
    }
    if (ts.isSourceFile(cur) || ts.isFunctionLike(cur) || ts.isBlock(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isChatStoreGetStateFn(expr, scope) {
  const cur = unwrapExpr(expr);
  if (!cur) return false;
  if (ts.isIdentifier(cur) && lookupBool(scope, 'storeGetStateAliases', cur.text)) return true;
  const prop = accessedPropName(cur, scope);
  if (prop === 'getState') {
    const base = unwrapExpr(cur.expression);
    return !!(base && ts.isIdentifier(base) && lookupBool(scope, 'storeHookAliases', base.text));
  }
  const rg = extractReflectGet(cur, scope);
  if (rg && rg.prop === 'getState') {
    const base = unwrapExpr(rg.target);
    return !!(base && ts.isIdentifier(base) && lookupBool(scope, 'storeHookAliases', base.text));
  }
  const boundTarget = extractBoundTarget(cur, scope);
  return !!(boundTarget && isChatStoreGetStateFn(boundTarget, scope));
}

function isChatStoreGetStateCall(expr, scope) {
  const cur = unwrapExpr(expr);
  if (!cur || !ts.isCallExpression(cur)) return false;
  return isChatStoreGetStateFn(cur.expression, scope);
}

function isChatStoreWholeHookCall(expr, scope) {
  const cur = unwrapExpr(expr);
  const callee = cur && ts.isCallExpression(cur) ? unwrapExpr(cur.expression) : undefined;
  return !!(
    cur &&
    callee &&
    ts.isIdentifier(callee) &&
    lookupBool(scope, 'storeHookAliases', callee.text) &&
    cur.arguments.length === 0
  );
}

function isEngineExpr(node, scope) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (ts.isIdentifier(cur)) {
    return lookupBool(scope, 'engineAliases', cur.text) || cur.text === 'engineId' || cur.text === 'resolvedEngine';
  }
  const prop = accessedPropName(cur, scope);
  if (prop === 'engine' || prop === 'engineId') return true;
  const rg = extractReflectGet(cur, scope);
  return !!(rg && (rg.prop === 'engine' || rg.prop === 'engineId'));
}

function isEqualityOp(kind) {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  );
}

function collectObjectBindingMatches(pattern, matcher) {
  const out = [];
  if (!ts.isObjectBindingPattern(pattern)) return out;
  for (const el of pattern.elements) {
    if (!ts.isBindingElement(el)) continue;
    const key =
      el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName))
        ? el.propertyName.text
        : ts.isIdentifier(el.name)
          ? el.name.text
          : '';
    if (matcher(key)) {
      out.push({ key, local: ts.isIdentifier(el.name) ? el.name.text : undefined, node: el });
    }
  }
  return out;
}

export function scanSource(src, relPath, engineSet) {
  const rel = normalizeRel(relPath);
  const violations = [];
  const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, kind);

  const checkS1 = rel.startsWith('src/renderer/src/') && !S1_ALLOWLIST.has(rel);
  const checkS2 =
    rel.startsWith('src/renderer/src/components/') ||
    rel.startsWith('src/renderer/src/hooks/') ||
    rel.startsWith('src/renderer/src/pages/');
  const checkS3 = rel.startsWith('mobile/src/') && !S3_ALLOWLIST.has(rel);
  const checkS4 = S4_TARGETS.has(rel);

  const rootScope = createScope(null);
  rootScope.storeHookAliases.set('useChatStore', true);
  rootScope.rpcClientAliases.set('client', true);
  rootScope.engineAliases.set('engine', true);
  rootScope.engineAliases.set('engineId', true);
  rootScope.engineAliases.set('resolvedEngine', true);
  const activeSelectorNodes = new Set();
  const defaultExecModes = new Map();
  const seenViolations = new Set();
  function addViolation(msg) {
    if (!seenViolations.has(msg)) {
      seenViolations.add(msg);
      violations.push(msg);
    }
  }

  function isCyberslotsExpr(expr, scope) {
    const cur = unwrapExpr(expr);
    if (!cur) return false;
    if (ts.isIdentifier(cur) && lookupBool(scope, 'cyberslotsAliases', cur.text)) return true;
    if (accessedPropName(cur, scope) === 'cyberslots') return true;
    const rg = extractReflectGet(cur, scope);
    return rg?.prop === 'cyberslots';
  }

  function isRpcCallExpr(expr, scope) {
    const cur = unwrapExpr(expr);
    if (!cur) return false;
    if (ts.isIdentifier(cur) && lookupBool(scope, 'rpcCallAliases', cur.text)) return true;
    const methodName = accessedPropName(cur, scope);
    if (methodName === 'call') {
      const base = unwrapExpr(cur.expression);
      return !!(base && (ts.isIdentifier(base) ? lookupBool(scope, 'rpcClientAliases', base.text) : true));
    }
    const rg = extractReflectGet(cur, scope);
    if (rg && rg.prop === 'call') {
      const base = unwrapExpr(rg.target);
      return !!(base && ts.isIdentifier(base) && lookupBool(scope, 'rpcClientAliases', base.text));
    }
    const boundTarget = extractBoundTarget(cur, scope);
    return !!(boundTarget && isRpcCallExpr(boundTarget, scope));
  }

  function recordS2Destructure(pattern) {
    if (!ts.isObjectBindingPattern(pattern)) return;
    for (const el of pattern.elements) {
      if (!ts.isBindingElement(el)) continue;
      const key = el.propertyName
        ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
          ? el.propertyName.text
          : ''
        : ts.isIdentifier(el.name)
          ? el.name.text
          : '';
      if (STORE_MUTATORS.has(key)) {
        addViolation(`${rel}:${lineOf(sf, el)}: [S2] 组件/hook 禁止直接读取 useChatStore.${key}（应改走 sessionSettingController）`);
      } else if (ts.isIdentifier(el.name) && STORE_MUTATORS.has(el.name.text)) {
        addViolation(`${rel}:${lineOf(sf, el)}: [S2] 组件/hook 禁止解构 useChatStore.${el.name.text}（应改走 sessionSettingController）`);
      }
    }
  }

  function hasStaticModifier(node) {
    const mods =
      typeof ts.canHaveModifiers === 'function' && ts.canHaveModifiers(node)
        ? ts.getModifiers(node)
        : node.modifiers;
    return Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
  }

  function hoistFunctionDecls(statements, scope, recordCaseClasses = false) {
    if (!Array.isArray(statements)) return;
    for (const stmt of statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        shadowBinding(scope, stmt.name.text);
        scope.selectorFns.set(stmt.name.text, [{ node: stmt, definitionScope: scope }]);
        scope.definedVars.set(stmt.name.text, true);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        shadowBinding(scope, stmt.name.text);
        if (recordCaseClasses) scope.caseBlockClasses.add(stmt.name.text);
      }
    }
  }

  function hoistSwitchAndBlockDecls(node, scope) {
    if (ts.isSourceFile(node) || ts.isBlock(node)) {
      hoistFunctionDecls(node.statements, scope, false);
    } else if (ts.isCaseBlock(node)) {
      for (const clause of node.clauses) {
        hoistFunctionDecls(clause.statements, scope, true);
      }
    }
  }

  function preHoistVars(rootNode, varScope) {
    function walkHoist(n) {
      if (n !== rootNode && ts.isFunctionLike(n)) return;
      if (ts.isVariableDeclaration(n) && n.parent && ts.isVariableDeclarationList(n.parent)) {
        const flags = n.parent.flags;
        const isVar = (flags & ts.NodeFlags.Const) === 0 && (flags & ts.NodeFlags.Let) === 0;
        if (isVar) {
          for (const name of collectPatternNames(n.name)) {
            shadowBinding(varScope, name);
          }
        }
      }
      ts.forEachChild(n, walkHoist);
    }
    if (ts.isSourceFile(rootNode)) {
      for (const stmt of rootNode.statements) walkHoist(stmt);
    } else if (ts.isFunctionLike(rootNode) && rootNode.body) {
      walkHoist(rootNode.body);
    }
  }

  function varDeclKind(node) {
    const flags = node.parent && ts.isVariableDeclarationList(node.parent) ? node.parent.flags : 0;
    const isConst = (flags & ts.NodeFlags.Const) !== 0;
    const isLet = (flags & ts.NodeFlags.Let) !== 0;
    return { isConst, isLet, isVar: !isConst && !isLet };
  }

  function isBranchingChild(parent, child) {
    if (ts.isIfStatement(parent)) return child !== parent.expression;
    if (ts.isConditionalExpression(parent)) return child !== parent.condition;
    if (ts.isSwitchStatement(parent)) return child === parent.caseBlock;
    if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return child === parent.statement;
    if (ts.isForStatement(parent)) return child === parent.statement || child === parent.incrementor;
    if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) {
      return child === parent.statement;
    }
    if (ts.isPropertyDeclaration(parent) && !hasStaticModifier(parent)) {
      return child === parent.initializer;
    }
    if (ts.isTryStatement(parent)) return child === parent.catchClause;
    if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return child === parent.right;
    }
    return false;
  }

  function enterNodeScope(node, parentScope) {
    if (
      !ts.isSourceFile(node) &&
      !ts.isBlock(node) &&
      !ts.isCaseBlock(node) &&
      !ts.isForStatement(node) &&
      !ts.isForOfStatement(node) &&
      !ts.isForInStatement(node) &&
      !ts.isCatchClause(node) &&
      !ts.isFunctionLike(node) &&
      !ts.isClassDeclaration(node) &&
      !ts.isClassExpression(node)
    ) {
      return parentScope;
    }
    const isFn = ts.isFunctionLike(node);
    const scope = ts.isSourceFile(node) ? parentScope : createScope(parentScope, isFn);
    if (
      (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassExpression(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      shadowBinding(scope, node.name.text);
    }
    if (ts.isSourceFile(node) || isFn) {
      preHoistVars(node, scope);
    }
    hoistSwitchAndBlockDecls(node, scope);
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      for (const name of collectPatternNames(node.variableDeclaration.name)) {
        shadowBinding(scope, name);
      }
    }
    if (isFn) {
      for (const p of node.parameters) {
        for (const name of collectPatternNames(p.name)) {
          shadowBinding(scope, name);
        }
        if (ts.isObjectBindingPattern(p.name)) {
          for (const m of collectObjectBindingMatches(p.name, (k) => k === 'engine' || k === 'engineId')) {
            if (m.local) scope.engineAliases.set(m.local, true);
          }
        }
      }
    }
    return scope;
  }

  function lookupBindingScope(scope, name) {
    let cur = scope;
    while (cur) {
      if (cur.constStrings.has(name) || cur.selectorParams.has(name)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  function writeValToScope(targetScope, name, valDesc, merge, replace) {
    if (replace) {
      writeStringValues(targetScope, name, valDesc.strings, false);
      targetScope.selectorFns.set(name, null);
      if (valDesc.selectors.length > 0) writeSelectorFns(targetScope, name, valDesc.selectors, false);
      writeArrayItems(targetScope, name, valDesc.iterable, false);
      writeObjectProps(targetScope, name, valDesc.props, false);
      targetScope.definedVars.set(name, Boolean(valDesc.definitelyDefined));
      targetScope.selectorParams.set(name, Boolean(valDesc.isSelectorParam));
      return;
    }
    if (valDesc.strings.length > 0) writeStringValues(targetScope, name, valDesc.strings, merge);
    if (valDesc.selectors.length > 0) writeSelectorFns(targetScope, name, valDesc.selectors, merge);
    if (valDesc.iterable) writeArrayItems(targetScope, name, valDesc.iterable, merge);
    if (valDesc.props) writeObjectProps(targetScope, name, valDesc.props, merge);
    targetScope.definedVars.set(name, Boolean(targetScope.definedVars.get(name) && valDesc.definitelyDefined));
    if (valDesc.isSelectorParam) targetScope.selectorParams.set(name, true);
  }

  function applyDestructureDefault(baseVal, defaultExpr, defScope, options = {}) {
    if (!defaultExpr) return baseVal;
    let execMode = 'cond';
    if (options.neverLoop) {
      execMode = 'never';
    } else if (baseVal.definitelyDefined) {
      execMode = 'never';
    } else if (baseVal.definitelyMissing && !options.maybeSkipped) {
      execMode = 'always';
    }
    defaultExecModes.set(defaultExpr, execMode);
    if (baseVal.definitelyDefined) return baseVal;
    const defVal = evalValueDesc(defaultExpr, defScope);
    const baseEmpty =
      baseVal.strings.length === 0 &&
      baseVal.selectors.length === 0 &&
      !baseVal.isSelectorParam &&
      !baseVal.iterable &&
      !baseVal.props;
    if (baseEmpty) return defVal;
    const merged = cloneValDesc(baseVal);
    mergeValDescContent(merged, defVal);
    merged.definitelyDefined = Boolean(defVal.definitelyDefined);
    merged.definitelyMissing = Boolean(defVal.definitelyMissing);
    return merged;
  }

  function destructArrayAt(valDesc, index) {
    if (!valDesc || !valDesc.iterable) return emptyValDesc();
    const it = valDesc.iterable;
    if (Array.isArray(it.elements)) {
      if (index < it.elements.length) return cloneValDesc(it.elements[index]);
      const missing = emptyValDesc();
      if (!it.hasUnknown) missing.definitelyMissing = true;
      return missing;
    }
    const fallback = cloneValDesc(it.elementUnion);
    fallback.definitelyDefined = false;
    fallback.definitelyMissing = false;
    return fallback;
  }

  function sliceIterableFrom(iterable, startIdx) {
    if (!iterable) return null;
    const out = {
      strings: [],
      selectors: [],
      hasSelectorParam: false,
      elements: null,
      elementUnion: emptyValDesc(),
      hasUnionInit: false,
      hasUnknown: iterable.hasUnknown,
      definitelyNonEmpty: false,
    };
    if (Array.isArray(iterable.elements)) {
      const sliced = iterable.elements.slice(startIdx).map((el) => cloneValDesc(el));
      out.elements = sliced;
      out.definitelyNonEmpty = sliced.length > 0;
      const strSet = new Set();
      for (const el of sliced) {
        for (const v of el.strings) {
          if (!strSet.has(v)) {
            strSet.add(v);
            out.strings.push(v);
          }
        }
        for (const rec of el.selectors) {
          if (!out.selectors.some((x) => x.node === rec.node && x.definitionScope === rec.definitionScope)) {
            out.selectors.push(rec);
          }
        }
        if (el.isSelectorParam) out.hasSelectorParam = true;
        if (!out.hasUnionInit) {
          out.elementUnion = cloneValDesc(el);
          out.hasUnionInit = true;
        } else {
          mergeValDesc(out.elementUnion, el);
        }
      }
      return out;
    }
    mergeIterableItems(out, iterable);
    return out;
  }

  function destructProp(valDesc, key) {
    if (!valDesc || !(valDesc.props instanceof Map) || !key) return emptyValDesc();
    const hit = valDesc.props.get(key);
    if (hit) return cloneValDesc(hit);
    const missing = emptyValDesc();
    if (!valDesc.hasUnknownProps) missing.definitelyMissing = true;
    return missing;
  }

  function isInsideAssignmentLhs(node) {
    let cur = node;
    while (cur && cur.parent) {
      const p = cur.parent;
      if (
        ts.isParenthesizedExpression(p) ||
        ts.isArrayLiteralExpression(p) ||
        ts.isObjectLiteralExpression(p) ||
        ts.isSpreadElement(p) ||
        (ts.isPropertyAssignment(p) && p.initializer === cur)
      ) {
        cur = p;
        continue;
      }
      if (ts.isForOfStatement(p) && p.initializer === cur) return true;
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === cur) {
        return true;
      }
      return false;
    }
    return false;
  }

  function bindTargetToVal(targetNode, valDesc, mode) {
    const node = unwrapExpr(targetNode);
    if (!node) return;
    if (ts.isIdentifier(node)) {
      const name = node.text;
      if (mode.kind === 'decl') {
        writeValToScope(mode.declScope, name, valDesc, mode.merge, !mode.merge);
      } else if (mode.kind === 'assign') {
        const targetScope = lookupBindingScope(mode.scope, name);
        if (!targetScope) return;
        const merge = mode.inCond || targetScope.varScope !== mode.scope.varScope;
        writeValToScope(targetScope, name, valDesc, merge, !merge);
      } else if (mode.kind === 'for-decl') {
        mode.loopScope.selectorParams.set(name, Boolean(valDesc.isSelectorParam));
        if (!mode.hasItems) return;
        writeValToScope(mode.declScope, name, valDesc, !mode.replace, mode.replace);
      } else if (mode.kind === 'for-assign') {
        mode.loopScope.selectorParams.set(name, Boolean(valDesc.isSelectorParam));
        const targetScope = lookupBindingScope(mode.scope, name);
        if (!targetScope || !mode.hasItems) return;
        const replace = !mode.inCond && targetScope.varScope === mode.scope.varScope && mode.definitelyNonEmpty;
        writeValToScope(targetScope, name, valDesc, !replace, replace);
      }
      return;
    }
    if (ts.isArrayBindingPattern(node)) {
      for (let i = 0; i < node.elements.length; i++) {
        const el = node.elements[i];
        if (!ts.isBindingElement(el)) continue;
        if (el.dotDotDotToken) {
          const restDesc = emptyValDesc();
          restDesc.iterable = sliceIterableFrom(valDesc.iterable, i);
          restDesc.definitelyDefined = true;
          bindTargetToVal(el.name, restDesc, mode);
          continue;
        }
        const elemVal = applyDestructureDefault(destructArrayAt(valDesc, i), el.initializer, mode.defScope, mode);
        bindTargetToVal(el.name, elemVal, mode);
      }
      return;
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (let i = 0; i < node.elements.length; i++) {
        const el = node.elements[i];
        if (ts.isOmittedExpression(el)) continue;
        if (ts.isSpreadElement(el)) {
          const restDesc = emptyValDesc();
          restDesc.iterable = sliceIterableFrom(valDesc.iterable, i);
          restDesc.definitelyDefined = true;
          bindTargetToVal(el.expression, restDesc, mode);
          continue;
        }
        const unwrapped = unwrapExpr(el);
        if (unwrapped && ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const elemVal = applyDestructureDefault(destructArrayAt(valDesc, i), unwrapped.right, mode.defScope, mode);
          bindTargetToVal(unwrapped.left, elemVal, mode);
        } else {
          bindTargetToVal(unwrapped, destructArrayAt(valDesc, i), mode);
        }
      }
      return;
    }
    if (ts.isObjectBindingPattern(node)) {
      for (const el of node.elements) {
        if (!ts.isBindingElement(el) || el.dotDotDotToken) continue;
        const key = el.propertyName
          ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
            ? el.propertyName.text
            : ''
          : ts.isIdentifier(el.name)
            ? el.name.text
            : '';
        const propVal = applyDestructureDefault(destructProp(valDesc, key), el.initializer, mode.defScope, mode);
        bindTargetToVal(el.name, propVal, mode);
      }
      return;
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          const propVal = applyDestructureDefault(
            destructProp(valDesc, prop.name.text),
            prop.objectAssignmentInitializer,
            mode.defScope,
            mode,
          );
          bindTargetToVal(prop.name, propVal, mode);
        } else if (ts.isPropertyAssignment(prop)) {
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : '';
          const rhs = unwrapExpr(prop.initializer);
          if (rhs && ts.isBinaryExpression(rhs) && rhs.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const propVal = applyDestructureDefault(destructProp(valDesc, key), rhs.right, mode.defScope, mode);
            bindTargetToVal(rhs.left, propVal, mode);
          } else {
            bindTargetToVal(rhs, destructProp(valDesc, key), mode);
          }
        }
      }
    }
  }

  function applyForOfVar(node, scope, inCond) {
    if (ts.isForInStatement(node)) {
      const isDecl = ts.isVariableDeclarationList(node.initializer);
      const decl = isDecl ? node.initializer.declarations[0] : null;
      const lhs = decl ? decl.name : node.initializer;
      const isVar = decl ? varDeclKind(decl).isVar : false;
      const declScope = isVar ? scope.varScope : scope;
      for (const n of collectPatternNames(lhs)) {
        if (isDecl && !isVar) shadowBinding(declScope, n);
        scope.selectorParams.set(n, false);
      }
      return;
    }
    if (!ts.isForOfStatement(node)) return;
    const items = evalIterableItems(node.expression, scope);
    const yieldedVal = items ? cloneValDesc(items.elementUnion) : emptyValDesc();
    const neverLoop = Boolean(items && !items.definitelyNonEmpty && !items.hasUnknown && Array.isArray(items.elements) && items.elements.length === 0);
    const maybeSkipped = !items || !items.definitelyNonEmpty;
    if (ts.isVariableDeclarationList(node.initializer)) {
      const decl = node.initializer.declarations[0];
      if (!decl) return;
      const { isVar } = varDeclKind(decl);
      const declScope = isVar ? scope.varScope : scope;
      if (!isVar) {
        for (const n of collectPatternNames(decl.name)) shadowBinding(declScope, n);
      }
      const replace = !isVar || (!inCond && Boolean(items && items.definitelyNonEmpty));
      bindTargetToVal(decl.name, yieldedVal, {
        kind: 'for-decl',
        declScope,
        loopScope: scope,
        defScope: scope,
        hasItems: Boolean(items),
        replace,
        neverLoop,
        maybeSkipped,
      });
      return;
    }
    bindTargetToVal(node.initializer, yieldedVal, {
      kind: 'for-assign',
      scope,
      loopScope: scope,
      defScope: scope,
      inCond,
      hasItems: Boolean(items),
      definitelyNonEmpty: Boolean(items && items.definitelyNonEmpty),
      neverLoop,
      maybeSkipped,
    });
  }

  function applyClassDeclBinding(node, parentScope, deadCode) {
    if (
      !deadCode &&
      ts.isClassDeclaration(node) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      (ts.isBlock(node.parent) ||
        ts.isSourceFile(node.parent) ||
        ts.isCaseClause(node.parent) ||
        ts.isDefaultClause(node.parent))
    ) {
      parentScope.definedVars.set(node.name.text, true);
    }
  }

  function resetCaseClauseClasses(node, scope) {
    if ((ts.isCaseClause(node) || ts.isDefaultClause(node)) && scope.caseBlockClasses.size > 0) {
      for (const name of scope.caseBlockClasses) {
        scope.definedVars.set(name, false);
      }
    }
  }

  function applyVarDeclBinding(node, scope, inCond) {
    if (!ts.isVariableDeclaration(node)) return scope;
    const { isVar } = varDeclKind(node);
    const declScope = isVar ? scope.varScope : scope;
    const isForIterHead =
      node.parent &&
      ts.isVariableDeclarationList(node.parent) &&
      (ts.isForOfStatement(node.parent.parent) || ts.isForInStatement(node.parent.parent));
    if (isForIterHead) return declScope;
    // 无初始化的 var 重声明保留同函数作用域内已折叠的字符串/选择器（不清空已有记录）。
    if (isVar && !node.initializer) return declScope;
    if (!isVar) {
      for (const name of collectPatternNames(node.name)) shadowBinding(declScope, name);
    }
    if (node.initializer) {
      const valDesc = evalValueDesc(node.initializer, scope);
      bindTargetToVal(node.name, valDesc, {
        kind: 'decl',
        declScope,
        defScope: scope,
        merge: isVar && inCond,
      });
    }
    return declScope;
  }

  function applyAssignmentBinding(node, scope, inCond) {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    if (isInsideAssignmentLhs(node)) return;
    const valDesc = evalValueDesc(node.right, scope);
    bindTargetToVal(node.left, valDesc, {
      kind: 'assign',
      scope,
      defScope: scope,
      inCond,
    });
  }

  function scanSelectorFn(fnNode, outerScope) {
    if (activeSelectorNodes.has(fnNode) || !fnNode.body) return;
    activeSelectorNodes.add(fnNode);
    try {
      let hasTrackedParam = false;
      const fnScope = enterNodeScope(fnNode, outerScope);
      for (const param of fnNode.parameters) {
        if (ts.isIdentifier(param.name)) {
          hasTrackedParam = true;
          fnScope.selectorParams.set(param.name.text, true);
        } else if (ts.isObjectBindingPattern(param.name)) {
          recordS2Destructure(param.name);
        }
      }
      if (!hasTrackedParam) return;
      function walkBody(n, curScope, inCond, deadCode = false) {
        const bodyScope = n === fnNode.body && ts.isBlock(n)
          ? (hoistSwitchAndBlockDecls(n, curScope), curScope)
          : enterNodeScope(n, curScope);
        if (!deadCode) {
          resetCaseClauseClasses(n, bodyScope);
          applyClassDeclBinding(n, curScope, deadCode);
          applyForOfVar(n, bodyScope, inCond);
          applyVarDeclBinding(n, bodyScope, inCond);
          applyAssignmentBinding(n, bodyScope, inCond);
          if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
            const base = unwrapExpr(n.expression);
            const props = accessedPropValues(n, bodyScope);
            const hitProp = props.find((p) => STORE_MUTATORS.has(p));
            if (base && ts.isIdentifier(base) && lookupBool(bodyScope, 'selectorParams', base.text) && hitProp) {
              addViolation(`${rel}:${lineOf(sf, n)}: [S2] 禁止经 useChatStore 选择器读取 ${hitProp}（应改走 sessionSettingController）`);
            }
          } else {
            const rgSel = extractReflectGet(n, bodyScope);
            if (rgSel) {
              const base = unwrapExpr(rgSel.target);
              const hitRg = rgSel.props.find((p) => STORE_MUTATORS.has(p));
              if (base && ts.isIdentifier(base) && lookupBool(bodyScope, 'selectorParams', base.text) && hitRg) {
                addViolation(`${rel}:${lineOf(sf, n)}: [S2] 禁止经 useChatStore 选择器通过 Reflect.get 读取 ${hitRg}（应改走 sessionSettingController）`);
              }
            }
          }
          if (ts.isVariableDeclaration(n) && n.initializer) {
            const init = unwrapExpr(n.initializer);
            if (
              init &&
              ts.isIdentifier(init) &&
              lookupBool(bodyScope, 'selectorParams', init.text) &&
              ts.isObjectBindingPattern(n.name)
            ) {
              recordS2Destructure(n.name);
            }
          }
        }
        ts.forEachChild(n, (child) => {
          const defMode = defaultExecModes.get(child);
          const childDead = deadCode || defMode === 'never';
          const childInCond = ts.isFunctionLike(child)
            ? false
            : inCond || isBranchingChild(n, child) || defMode === 'cond';
          walkBody(child, bodyScope, childInCond, childDead);
        });
      }
      walkBody(fnNode.body, fnScope, false, false);
    } finally {
      activeSelectorNodes.delete(fnNode);
    }
  }

  function visit(node, parentScope, inCond = false, deadCode = false) {
    const scope = enterNodeScope(node, parentScope);
    if (!deadCode) {
      resetCaseClauseClasses(node, scope);
      applyClassDeclBinding(node, parentScope, deadCode);
      applyForOfVar(node, scope, inCond);
    }
    const declScope = !deadCode ? applyVarDeclBinding(node, scope, inCond) : scope;
    if (!deadCode) applyAssignmentBinding(node, scope, inCond);

    // S1: desktop IPC property access, alias chaining, Reflect.get, bind & destructuring
    if (!deadCode && checkS1 && !isInTypePosition(node)) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpr(node.initializer);
        if (isCyberslotsExpr(init, scope)) {
          if (ts.isIdentifier(node.name)) {
            declScope.cyberslotsAliases.set(node.name.text, true);
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const m of collectObjectBindingMatches(node.name, (k) => IPC_METHODS.has(k))) {
              addViolation(`${rel}:${lineOf(sf, m.node)}: [S1] 禁止解构 IPC 方法 ${m.key}`);
            }
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const m of collectObjectBindingMatches(node.name, (k) => k === 'cyberslots')) {
            if (m.local) declScope.cyberslotsAliases.set(m.local, true);
          }
        } else if (ts.isIdentifier(node.name) && init) {
          const boundTarget = extractBoundTarget(init, scope);
          if (boundTarget && isCyberslotsExpr(boundTarget, scope)) {
            declScope.ipcCallAliases.set(node.name.text, true);
          } else if (
            (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) &&
            accessedPropValues(init, scope).some((p) => IPC_METHODS.has(p))
          ) {
            declScope.ipcCallAliases.set(node.name.text, true);
          } else {
            const rg = extractReflectGet(init, scope);
            if (rg && rg.props.some((p) => IPC_METHODS.has(p))) {
              declScope.ipcCallAliases.set(node.name.text, true);
            }
          }
        }
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const props = accessedPropValues(node, scope);
        const hitIpc = props.find((p) => IPC_METHODS.has(p));
        if (hitIpc) {
          addViolation(`${rel}:${lineOf(sf, node)}: [S1] 禁止在允许白名单外访问 IPC 方法 ${hitIpc}`);
        } else if (
          ts.isElementAccessExpression(node) &&
          props.length === 0 &&
          isCyberslotsExpr(node.expression, scope) &&
          hasDynamicPrefix(node.argumentExpression, 'sessionSet', scope)
        ) {
          addViolation(`${rel}:${lineOf(sf, node)}: [S1] 禁止动态拼接 IPC 方法名`);
        }
      }
      const rg = extractReflectGet(node, scope);
      if (rg) {
        const hitRg = rg.props.find((p) => IPC_METHODS.has(p));
        if (hitRg) {
          addViolation(`${rel}:${lineOf(sf, node)}: [S1] 禁止经 Reflect.get 访问 IPC 方法 ${hitRg}`);
        } else if (
          isCyberslotsExpr(rg.target, scope) &&
          rg.props.length === 0 &&
          hasDynamicPrefix(rg.propNode, 'sessionSet', scope)
        ) {
          addViolation(`${rel}:${lineOf(sf, node)}: [S1] 禁止经 Reflect.get 动态拼接 IPC 方法名`);
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        if (callee && ts.isIdentifier(callee) && lookupBool(scope, 'ipcCallAliases', callee.text)) {
          addViolation(`${rel}:${lineOf(sf, node)}: [S1] 禁止经别名调用受保护 IPC 方法 ${callee.text}`);
        }
      }
    }

    // S2: desktop components / hooks / pages bypassing sessionSettingController (incl. alias/destructure/bind/selector chains)
    if (!deadCode && checkS2 && !isInTypePosition(node)) {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        if (callee && ts.isIdentifier(callee) && lookupBool(scope, 'storeHookAliases', callee.text) && node.arguments.length >= 1) {
          const arg0 = unwrapExpr(node.arguments[0]);
          if (arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0))) {
            scanSelectorFn(arg0, scope);
          } else if (arg0 && ts.isIdentifier(arg0)) {
            const selRecs = lookupMap(scope, 'selectorFns', arg0.text);
            if (Array.isArray(selRecs)) {
              for (const selRec of selRecs) scanSelectorFn(selRec.node, selRec.definitionScope);
            }
          }
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpr(node.initializer);
        if (init && ts.isIdentifier(init) && lookupBool(scope, 'storeHookAliases', init.text)) {
          if (ts.isIdentifier(node.name)) {
            declScope.storeHookAliases.set(node.name.text, true);
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const m of collectObjectBindingMatches(node.name, (k) => k === 'getState')) {
              if (m.local) declScope.storeGetStateAliases.set(m.local, true);
            }
          }
        } else if (init && ts.isIdentifier(node.name) && isChatStoreGetStateFn(init, scope)) {
          declScope.storeGetStateAliases.set(node.name.text, true);
        }

        const isStateSource =
          isChatStoreGetStateCall(init, scope) ||
          isChatStoreWholeHookCall(init, scope) ||
          (init && ts.isIdentifier(init) && lookupBool(scope, 'storeStateAliases', init.text));
        if (isStateSource) {
          if (ts.isIdentifier(node.name)) {
            declScope.storeStateAliases.set(node.name.text, true);
          } else if (ts.isObjectBindingPattern(node.name)) {
            recordS2Destructure(node.name);
          }
        }
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const hitProp = accessedPropValues(node, scope).find((p) => STORE_MUTATORS.has(p));
        if (hitProp) {
          const base = unwrapExpr(node.expression);
          if (
            isChatStoreGetStateCall(base, scope) ||
            isChatStoreWholeHookCall(base, scope) ||
            (base && ts.isIdentifier(base) && lookupBool(scope, 'storeStateAliases', base.text))
          ) {
            addViolation(`${rel}:${lineOf(sf, node)}: [S2] 组件/hook 禁止直接调用 useChatStore.${hitProp}（应改走 sessionSettingController）`);
          }
        }
      }
      const rgS2 = extractReflectGet(node, scope);
      if (rgS2) {
        const hitRg = rgS2.props.find((p) => STORE_MUTATORS.has(p));
        if (hitRg) {
          const base = unwrapExpr(rgS2.target);
          if (
            isChatStoreGetStateCall(base, scope) ||
            isChatStoreWholeHookCall(base, scope) ||
            (base && ts.isIdentifier(base) && lookupBool(scope, 'storeStateAliases', base.text))
          ) {
            addViolation(`${rel}:${lineOf(sf, node)}: [S2] 组件/hook 禁止经 Reflect.get 读取 useChatStore.${hitRg}（应改走 sessionSettingController）`);
          }
        }
      }
    }

    // S3: mobile RPC direct calls & destructured/aliased/bound/Reflect call wrappers outside sessionSettingController.ts
    if (!deadCode && checkS3 && !isInTypePosition(node)) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpr(node.initializer);
        if (init && ts.isIdentifier(init) && lookupBool(scope, 'rpcClientAliases', init.text)) {
          if (ts.isIdentifier(node.name)) {
            declScope.rpcClientAliases.set(node.name.text, true);
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const m of collectObjectBindingMatches(node.name, (k) => k === 'call')) {
              if (m.local) declScope.rpcCallAliases.set(m.local, true);
            }
          }
        } else if (init && ts.isIdentifier(node.name)) {
          if (isRpcCallExpr(init, scope)) {
            declScope.rpcCallAliases.set(node.name.text, true);
          }
        }
      }
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const callee = unwrapExpr(node.expression);
        const methodName = callee ? accessedPropName(callee, scope) : undefined;
        const isDirectCall = methodName === 'call';
        if (isDirectCall || (callee && isRpcCallExpr(callee, scope))) {
          const rpcNames = evalStringValues(node.arguments[0], scope);
          const hitRpc = rpcNames.find((r) => RPC_METHODS.has(r));
          if (hitRpc) {
            addViolation(`${rel}:${lineOf(sf, node)}: [S3] 手机端禁止在 sessionSettingController 外调用 RPC ${hitRpc}`);
          } else if (
            rpcNames.length === 0 &&
            hasDynamicPrefix(node.arguments[0], 'session.', scope)
          ) {
            addViolation(`${rel}:${lineOf(sf, node)}: [S3] 手机端禁止动态拼接 'session.*' RPC 方法名`);
          }
        }
      }
    }

    // S4: no engine literal branching (incl. aliased/destructured engine vars) in effect UI / controllers
    if (!deadCode && checkS4 && !isInTypePosition(node)) {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (isEngineExpr(node.initializer, scope) && ts.isIdentifier(node.name)) {
          declScope.engineAliases.set(node.name.text, true);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const m of collectObjectBindingMatches(node.name, (k) => k === 'engine' || k === 'engineId')) {
            if (m.local) declScope.engineAliases.set(m.local, true);
          }
        }
      }

      if (ts.isBinaryExpression(node) && isEqualityOp(node.operatorToken.kind)) {
        const leftHit = evalStringValues(node.left, scope).find((v) => engineSet.has(v));
        const rightHit = evalStringValues(node.right, scope).find((v) => engineSet.has(v));
        if (
          (rightHit && isEngineExpr(node.left, scope)) ||
          (leftHit && isEngineExpr(node.right, scope))
        ) {
          const lit = rightHit ?? leftHit;
          addViolation(`${rel}:${lineOf(sf, node)}: [S4] 禁止按引擎字面量 '${lit}' 硬编码分派`);
        }
      } else if (ts.isSwitchStatement(node) && isEngineExpr(node.expression, scope)) {
        for (const clause of node.caseBlock.clauses) {
          if (!ts.isCaseClause(clause)) continue;
          const lit = evalStringValues(clause.expression, scope).find((v) => engineSet.has(v));
          if (lit) {
            addViolation(`${rel}:${lineOf(sf, clause)}: [S4] 禁止 switch(engine) 硬编码引擎 '${lit}'`);
          }
        }
      }
    }

    ts.forEachChild(node, (child) => {
      const defMode = defaultExecModes.get(child);
      const childDead = deadCode || defMode === 'never';
      const childInCond = ts.isFunctionLike(child)
        ? false
        : inCond || isBranchingChild(node, child) || defMode === 'cond';
      visit(child, scope, childInCond, childDead);
    });
  }

  visit(sf, rootScope, false);
  return violations;
}

export function scanRepo(root = ROOT) {
  const engines = parseEngineIds(root);
  if (engines.length === 0) {
    return {
      fileCount: 0,
      violations: ['未能从 src/shared/domain/engine.ts 解析出任何 EngineId'],
    };
  }
  const engineSet = new Set(engines);
  const files = [];
  walkProductFiles(root, 'src/renderer/src', files);
  walkProductFiles(root, 'mobile/src', files);

  const violations = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    const src = readFileSync(abs, 'utf8');
    violations.push(...scanSource(src, rel, engineSet));
  }
  return { fileCount: files.length, violations };
}

export function checkWiring(root = ROOT) {
  const problems = [];
  const pkgPath = path.join(root, 'package.json');
  const gatesPath = path.join(root, 'scripts/run-gates.mjs');
  if (!existsSync(pkgPath) || !existsSync(gatesPath)) {
    return ['缺少 package.json 或 scripts/run-gates.mjs'];
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const tcWeb = String(pkg?.scripts?.['typecheck:web'] ?? '');
  if (!tcWeb.includes('scripts/session-setting-write-guard.mjs')) {
    problems.push('package.json scripts.typecheck:web 未接入 session-setting-write-guard.mjs');
  }
  if (!tcWeb.includes('scripts/session-setting-write-guard.mjs --selftest')) {
    problems.push('package.json scripts.typecheck:web 未接入 session-setting-write-guard.mjs --selftest');
  }

  const gatesSrc = readFileSync(gatesPath, 'utf8');
  if (!gatesSrc.includes("'session-setting-write'") || !gatesSrc.includes("'session-setting-write:selftest'")) {
    problems.push('scripts/run-gates.mjs GATES 未同时登记 session-setting-write 与 session-setting-write:selftest');
  }
  const aggStart = gatesSrc.indexOf("'ci-static':");
  const aggEnd = gatesSrc.indexOf('],', aggStart);
  const ciStaticBlock = aggStart >= 0 && aggEnd > aggStart ? gatesSrc.slice(aggStart, aggEnd) : '';
  if (!ciStaticBlock.includes("'session-setting-write'") || !ciStaticBlock.includes("'session-setting-write:selftest'")) {
    problems.push("scripts/run-gates.mjs AGGREGATES['ci-static'] 未同时包含 session-setting-write 与 session-setting-write:selftest");
  }
  for (const target of S4_TARGETS) {
    if (!existsSync(path.join(root, target))) {
      problems.push(`S4 目标文件缺失（已搬迁或删改需同步 S4_TARGETS）：${target}`);
    }
  }
  return problems;
}

function cmdSelftest() {
  const problems = [];
  const engines = new Set(['codex', 'claude', 'kimi', 'omp', 'opencode', 'dsh', 'pi', 'antigravity']);

  const assertCase = (name, src, rel, expectViolation) => {
    const v = scanSource(src, rel, engines);
    if (expectViolation && v.length === 0) {
      problems.push(`反例「${name}」未被拦截`);
    } else if (!expectViolation && v.length > 0) {
      problems.push(`正例「${name}」被误报：${v.join('；')}`);
    }
  };

  // S1
  assertCase(
    'S1 反例：组件直调 sessionSetEffort',
    `window.cyberslots.sessionSetEffort('s1', 'high');`,
    'src/renderer/src/components/Foo.tsx',
    true,
  );
  assertCase(
    'S1 反例：store 旁路模块解构 sessionSetModel',
    `const { sessionSetModel } = window.cyberslots; sessionSetModel('s1', 'm1');`,
    'src/renderer/src/store/someOther.ts',
    true,
  );
  assertCase(
    'S1 正例：chatStoreSessionActions 允许直调 sessionSetModel',
    `window.cyberslots.sessionSetModel('s1', 'm1');`,
    'src/renderer/src/store/chatStoreSessionActions.ts',
    false,
  );

  // S2
  assertCase(
    'S2 反例：组件经选择器读取 setMode',
    `const setMode = useChatStore((s) => s.setMode);`,
    'src/renderer/src/components/Bad.tsx',
    true,
  );
  assertCase(
    'S2 反例：hook 经 getState 读取 setSessionEffort',
    `useChatStore.getState().setSessionEffort('s1', 'high');`,
    'src/renderer/src/hooks/useBad.ts',
    true,
  );
  assertCase(
    'S2 正例：组件局部 useState setMode 不误报',
    `const [mode, setMode] = useState('preview'); setMode('edit');`,
    'src/renderer/src/components/Good.tsx',
    false,
  );
  assertCase(
    'S2 正例：第三方对象 intervention.setMode 不误报',
    `intervention.setMode('auto');`,
    'src/renderer/src/components/RaceLane.tsx',
    false,
  );

  // S3
  assertCase(
    'S3 反例：手机端组件直调 client.call session.setEffort',
    `void client.call('session.setEffort', { sessionId: 's1', effort: 'high' });`,
    'mobile/src/components/SessionToolbar.tsx',
    true,
  );
  assertCase(
    'S3 正例：mobile/src/rpc/client.ts 超时映射表不误报',
    `export const TIMEOUTS = { 'session.setModel': 60_000, 'session.setEffort': 60_000 };`,
    'mobile/src/rpc/client.ts',
    false,
  );
  assertCase(
    'S3 正例：mobile controller 允许调 RPC',
    `await client.call('session.setEffort', { sessionId: 's1', effort: 'high' });`,
    'mobile/src/services/sessionSettingController.ts',
    false,
  );

  // S4
  assertCase(
    'S4 反例：SettingEffectToast 比较 engine === codex',
    `if (shown.engine === 'codex') return 'x';`,
    'src/renderer/src/components/SettingEffectToast.tsx',
    true,
  );
  assertCase(
    'S4 反例：mobile controller switch(engine)',
    `switch (engine) { case 'claude': return 'hot'; }`,
    'mobile/src/services/sessionSettingController.ts',
    true,
  );
  assertCase(
    'S4 反例：解构重命名与变量别名绕过 engine === claude',
    `const { engine: eng } = meta; if (eng === 'claude') return 'hot';`,
    'src/renderer/src/store/sessionSettingController.ts',
    true,
  );
  assertCase(
    'S4 正例：消费 @shared/settingSwitchEffect',
    `const timing = resolveStaticSettingEffect({ axis: 'model', engine: meta?.engine }).timing;`,
    'src/renderer/src/store/sessionSettingController.ts',
    false,
  );

  // P2-3 新增结构/别名绕过反例覆盖
  assertCase(
    'S1 反例：window.cyberslots 赋别名再解构 sessionSetMode',
    `const { cyberslots } = window; const { sessionSetMode } = cyberslots; void sessionSetMode;`,
    'src/renderer/src/components/AliasBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：变量承载 getState 后解构重命名 setMode',
    `const st = useChatStore.getState(); const { setMode: sm } = st; sm('auto');`,
    'src/renderer/src/components/AliasS2A.tsx',
    true,
  );
  assertCase(
    'S2 反例：解构 getState 别名再调用 setSessionEffort',
    `const { getState } = useChatStore; getState().setSessionEffort('s1', 'high');`,
    'src/renderer/src/components/AliasS2B.tsx',
    true,
  );
  assertCase(
    'S3 反例：解构 client.call 别名调 RPC',
    `const { call } = client; void call('session.setMode', { sessionId: 's1', mode: 'auto' });`,
    'mobile/src/components/AliasS3.tsx',
    true,
  );
  assertCase(
    'S3 反例：client.call.bind(client) 绑定别名调 RPC',
    `const bound = client.call.bind(client); void bound('session.setModel', {});`,
    'mobile/src/components/BindS3.tsx',
    true,
  );
  assertCase(
    'S3 反例：字符串拼接构造 session.setEffort',
    `void client.call('session.' + 'setEffort', {});`,
    'mobile/src/components/ConcatS3.tsx',
    true,
  );
  assertCase(
    'S3 反例：动态前缀拼接 session.* 方法名（fail-closed）',
    `const op = getOp(); void client.call('session.' + op, {});`,
    'mobile/src/components/DynS3.tsx',
    true,
  );
  assertCase(
    'S1 反例：Reflect.get(window.cyberslots, sessionSetMode)',
    `const fn = Reflect.get(window.cyberslots, 'sessionSetMode'); void fn('s', 'auto');`,
    'src/renderer/src/components/ReflectS1.tsx',
    true,
  );
  assertCase(
    'S2 反例：Reflect.get(useChatStore.getState(), setMode)',
    `const fn = Reflect.get(useChatStore.getState(), 'setMode'); void fn('auto');`,
    'src/renderer/src/components/ReflectS2.tsx',
    true,
  );
  assertCase(
    'S3 正例：client.call.bind(client) 传入拖拽 hook 不误报',
    `const props = { call: client.call.bind(client) }; void props;`,
    'mobile/src/pages/SessionPage.tsx',
    false,
  );
  // P2-2 新增词法作用域 / bind(getState) / 选择器别名自检用例
  assertCase(
    'S3 反例：外层 const 遭内层块同名遮蔽后仍不得漏报外层真实调用',
    `const m = 'session.setModel'; if (cond) { const m = 'other'; void m; } void client.call(m, {});`,
    'mobile/src/components/LexOuterBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：内层块同名常量不得泄漏覆盖外层合法变量导致误报',
    `const m = 'session.list'; if (cond) { const m = 'session.setModel'; void m; } void client.call(m, {});`,
    'mobile/src/components/LexInnerSafe.tsx',
    false,
  );
  assertCase(
    'S2 反例：useChatStore.getState.bind(useChatStore) 读取 setModel',
    `const gs = useChatStore.getState.bind(useChatStore); gs().setModel('m1');`,
    'src/renderer/src/components/BindGetState.tsx',
    true,
  );
  assertCase(
    'S2 反例：选择器函数别名传入 useChatStore 读取 setModel',
    `const select = (s) => s.setModel; const write = useChatStore(select); void write;`,
    'src/renderer/src/components/SelectorAlias.tsx',
    true,
  );
  assertCase(
    'S2 反例：函数声明选择器读取 setModel',
    `function select(s) { return s.setModel; } const write = useChatStore(select); void write;`,
    'src/renderer/src/components/SelectorFnDecl.tsx',
    true,
  );
  assertCase(
    'S2 反例：选择器捕获外层 setModel 常量，调用处内层遮蔽不得造成漏报',
    `const key = 'setModel'; const select = (s) => s[key]; { const key = 'other'; useChatStore(select); }`,
    'src/renderer/src/components/SelectorDefScopeBad.tsx',
    true,
  );
  assertCase(
    'S2 正例：选择器捕获外层安全的 key，调用处内层定义 setModel 不得误报',
    `const key = 'other'; const select = (s) => s[key]; { const key = 'setModel'; useChatStore(select); }`,
    'src/renderer/src/components/SelectorDefScopeSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：if 块内 var 提升至函数作用域并覆盖外层合法方法名',
    `var m = 'session.list'; if (cond) { var m = 'session.setModel'; } client.call(m, {});`,
    'mobile/src/components/VarHoistBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：无初始化 var 重声明不得清空既有方法名常量',
    `var m = 'session.setModel'; { var m; } client.call(m, {});`,
    'mobile/src/components/VarRedeclKeepBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：无初始化 var 选择器重声明不得清空既有选择器',
    `var select = (s) => s.setModel; { var select; } useChatStore(select);`,
    'src/renderer/src/components/VarSelectorKeepBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：条件分支中 var 被改为无害方法名时，另一分支仍可触发受保护 RPC',
    `var m = 'session.setModel'; if (cond) { var m = 'session.list'; } client.call(m, {});`,
    'mobile/src/components/VarUnionBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：函数内 var 提升遮蔽外层受保护常量，初始化前调用实为 undefined 不误报',
    `const m = 'session.setModel'; function f() { client.call(m, {}); var m = 'other'; }`,
    'mobile/src/components/VarHoistBeforeInitSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：for-of 循环绑定的 var/const 遍历数组元素触发受保护 RPC',
    `for (var m of ['session.setModel']) {} client.call(m, {});`,
    'mobile/src/components/ForOfVarBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：选择器函数体内直接使用 var 或块内 var 折叠 key 读取 setModel',
    `const key = 'other'; const select = (s) => { if (cond) { var key = 'setModel'; } return s[key]; }; useChatStore(select);`,
    'src/renderer/src/components/SelectorVarBodyBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：switch case 块内声明的函数选择器读取 setModel',
    `const key = 'setModel'; switch (kind) { case 0: function select(s) { return s[key]; } useChatStore(select); break; }`,
    'src/renderer/src/components/CaseFnDeclBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：同名选择器在可变 var 改写后再次传入 useChatStore 必须重扫',
    `var key = 'other'; const select = (s) => s[key]; useChatStore(select); var key = 'setModel'; useChatStore(select);`,
    'src/renderer/src/components/SelectorVarRescanBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：for-of (var/const) 遍历选择器函数数组并传入 useChatStore',
    `for (var select of [(s) => s.setModel]) {} useChatStore(select);`,
    'src/renderer/src/components/ForOfVarSelectorBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：for-of const 遍历选择器函数数组并传入 useChatStore',
    `for (const select of [(s) => s.setModel]) { useChatStore(select); }`,
    'src/renderer/src/components/ForOfConstSelectorBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 遍历静态数组变量别名触发受保护 RPC',
    `const methods = ['session.setModel']; for (var m of methods) {} client.call(m, {});`,
    'mobile/src/components/ForOfAliasArrayBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：for-of 遍历静态选择器数组别名触发 S2',
    `const selectors = [(s) => s.setModel]; for (const select of selectors) { useChatStore(select); }`,
    'src/renderer/src/components/ForOfAliasSelectorBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 遍历递归 spread 静态数组触发受保护 RPC',
    `for (var m of [...['session.setModel']]) {} client.call(m, {});`,
    'mobile/src/components/ForOfSpreadArrayBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 含未知 spread 时不丢弃已有 var 或同行静态元素',
    `var m = 'session.setModel'; for (var m of [...unknownArr]) {} client.call(m, {});`,
    'mobile/src/components/ForOfUnknownSpreadKeepBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：for-of const 含未知 spread 时遮蔽外层受保护常量不误报',
    `const m = 'session.setModel'; for (const m of [...unknownArr]) { client.call(m, {}); }`,
    'mobile/src/components/ForOfUnknownSpreadConstSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：选择器内层函数参数同名遮蔽 s 时不误报',
    `const select = (s) => { const inner = (s) => s.setModel; return s.other; }; useChatStore(select);`,
    'src/renderer/src/components/SelectorParamShadowSafe.tsx',
    false,
  );
  assertCase(
    'S2 反例：选择器内层无遮蔽闭包捕获外层 s.setModel 仍检出',
    `const select = (s) => { const inner = () => s.setModel; return inner; }; useChatStore(select);`,
    'src/renderer/src/components/SelectorClosureCaptureBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：超过 16 个静态元素的数组（第 17 项及 spread 末尾）不得截断丢失受保护 RPC',
    `const methods = [${Array.from({ length: 16 }, (_, i) => `'session.safe${i}'`).join(', ')}, 'session.setModel']; for (const m of [...methods]) { client.call(m, {}); }`,
    'mobile/src/components/Over16ItemsBad.tsx',
    true,
  );
  assertCase(
    'S2/S3 反例：for-of let 绑定同样拦截选择器与受保护 RPC',
    `for (let select of [(s) => s.setModel]) { useChatStore(select); }`,
    'src/renderer/src/components/ForOfLetSelectorBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of let 绑定拦截受保护 RPC',
    `for (let m of ['session.setModel']) { client.call(m, {}); }`,
    'mobile/src/components/ForOfLetRpcBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：无条件必然非空 for-of var 覆盖既有高危方法后不再误报',
    `var m = 'session.setModel'; for (var m of ['session.list']) {} client.call(m, {});`,
    'mobile/src/components/ForOfVarOverwriteSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：无条件必然非空 for-of var 覆盖既有高危选择器后不再误报',
    `var select = (s) => s.setModel; for (var select of [(s) => s.other]) {} useChatStore(select);`,
    'src/renderer/src/components/ForOfVarSelectorOverwriteSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：for-of (var s of ...) 覆盖同名选择器参数后循环体内不误报',
    `const select = (s) => { for (var s of [other]) { s.setModel; } return s.other; }; useChatStore(select);`,
    'src/renderer/src/components/ForOfVarParamShadowSafe.tsx',
    false,
  );
  assertCase(
    'S2 反例：条件分支内 for-of (var s of ...) 循环后仍可能保留原 s 时继续检出',
    `const select = (s) => { if (cond) { for (var s of [other]) { s.setModel; } } return s.setModel; }; useChatStore(select);`,
    'src/renderer/src/components/ForOfVarParamCondBad.tsx',
    true,
  );
  assertCase(
    'S2 正例：具名函数表达式内部函数名与外层选择器参数同名时不误报',
    `const select = (s) => { const inner = function s() { return s.setModel; }; return s.other; }; useChatStore(select);`,
    'src/renderer/src/components/NamedFnExprShadowSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：let 变量与赋值表达式在条件后变更为受保护 RPC 仍拦截',
    `let m = 'session.list'; if (cond) { m = 'session.setModel'; } client.call(m, {});`,
    'mobile/src/components/LetAssignCondBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：let 变量无条件重赋值为安全方法后不误报',
    `let m = 'session.setModel'; m = 'session.list'; client.call(m, {});`,
    'mobile/src/components/LetOverwriteSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：for-of 解构同名选择器参数不误报',
    `const select = (s) => { for (const [s] of items) { s.setModel; } return s.other; }; useChatStore(select);`,
    'src/renderer/src/components/ForOfDestructShadowSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：超过 1024 个元素的静态数组第 1025 项及 spread 末尾不得丢弃受保护 RPC',
    `const methods = [${Array.from({ length: 1024 }, (_, i) => `'session.safe${i}'`).join(', ')}, 'session.setModel']; for (const m of [...methods]) { client.call(m, {}); }`,
    'mobile/src/components/Over1024ItemsBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：块内 class 声明遮蔽同名标识符，修改块内 s 不得覆盖外层选择器参数',
    `const select = (s) => { { class s {} s = other; } return s.setModel; }; useChatStore(select);`,
    'src/renderer/src/components/BlockClassDeclBad.tsx',
    true,
  );
  assertCase(
    'S2 正例：块内 class 声明遮蔽同名 s 后访问 s.setModel 不误报',
    `const select = (s) => { { class s {} s.setModel; } return s.other; }; useChatStore(select);`,
    'src/renderer/src/components/BlockClassDeclSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：for 循环 incrementor 改写不得视为必然执行',
    `let m = 'session.setModel'; for (; cond; m = 'session.list') {} client.call(m, {});`,
    'mobile/src/components/ForUpdateCondBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：for-of 迭代数组元素本身含外层选择器参数及其别名时仍检出',
    `const select = (s) => { const alias = s; for (var s of [alias]) { s.setModel; } }; useChatStore(select);`,
    'src/renderer/src/components/ForOfYieldsParamBad.tsx',
    true,
  );
  assertCase(
    'S2/S3 反例：for-of 解构元素值为受保护选择器或 RPC 时检出',
    `for (const [select] of [[(s) => s.setModel]]) { useChatStore(select); }`,
    'src/renderer/src/components/ForOfDestructSelectorBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 解构元素值为受保护 RPC 时检出',
    `for (const [method] of [['session.setModel']]) { client.call(method, {}); }`,
    'mobile/src/components/ForOfDestructRpcBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：数组解构赋值目标与 for-of 裸变量赋值目标改写为受保护 RPC 时检出',
    `let m = 'session.list'; [m] = ['session.setModel']; client.call(m, {});`,
    'mobile/src/components/ArrayDestructAssignBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 复用已声明标识符作为赋值目标传入受保护 RPC 时检出',
    `let m = 'session.list'; for (m of ['session.setModel']) { client.call(m, {}); }`,
    'mobile/src/components/ForOfBareAssignTargetBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：class 实例字段初始化赋值在未实例化时不覆盖外层受保护 RPC',
    `let m = 'session.setModel'; class C { field = (m = 'session.list'); } client.call(m, {});`,
    'mobile/src/components/ClassInstanceFieldBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：class static 块同步赋值覆盖为安全方法后不误报',
    `let m = 'session.setModel'; class C { static { m = 'session.list'; } } client.call(m, {});`,
    'mobile/src/components/ClassStaticBlockSafe.tsx',
    false,
  );
  assertCase(
    'S3 正例：数组/对象/选择器解构存在明确值时不触发高危默认值误报',
    `const [method = 'session.setModel'] = ['session.list']; const { m = 'session.setModel' } = { m: 'session.list' }; client.call(method, {}); client.call(m, {});`,
    'mobile/src/components/DefaultWithPresentValueSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：选择器解构存在安全值时不触发高危默认选择器误报',
    `const [select = (s) => s.setModel] = [(s) => s.other]; useChatStore(select);`,
    'src/renderer/src/components/DefaultSelectorPresentSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：解构赋值存在受保护值时安全默认值不得覆盖受保护值',
    `let method = 'session.list'; [method = 'session.list'] = ['session.setModel']; client.call(method, {});`,
    'mobile/src/components/DefaultAssignOverwriteRpcBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：for-of 解构赋值存在受保护值时安全默认值不得覆盖受保护值',
    `let method = 'session.list'; for ([method = 'session.list'] of [['session.setModel']]) { client.call(method, {}); }`,
    'mobile/src/components/DefaultForOfOverwriteRpcBad.tsx',
    true,
  );
  assertCase(
    'S2 反例：选择器解构赋值存在受保护选择器时安全默认值不得覆盖',
    `let select = (s) => s.other; [select = (s) => s.other] = [(s) => s.setModel]; useChatStore(select);`,
    'src/renderer/src/components/DefaultAssignOverwriteSelBad.tsx',
    true,
  );
  assertCase(
    'S3 反例：解构目标缺失或为 undefined 时高危默认值生效并检出',
    `const [m1 = 'session.setModel'] = []; const [m2 = 'session.setModel'] = [undefined]; client.call(m1, {}); client.call(m2, {});`,
    'mobile/src/components/DefaultMissingOrUndefBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：对象 spread 复制及别名属性保留 defined 状态不触发高危默认值误报',
    `const source = { method: 'session.list' }; const row = { ...source }; const { method = 'session.setModel' } = row; client.call(method, {});`,
    'mobile/src/components/ObjectSpreadDefinedSafe.tsx',
    false,
  );
  assertCase(
    'S3 正例：function/class 声明标识符已定义时不触发高危默认值误报',
    `function value() {} class Value {} const [m1 = 'session.setModel'] = [value]; const [m2 = 'session.setModel'] = [Value]; client.call(m1, {}); client.call(m2, {});`,
    'mobile/src/components/FnAndClassDefinedSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：被跳过的默认值内部副作用赋值不得执行',
    `let method = 'session.setModel'; let [slot = (method = 'session.list')] = ['session.list']; client.call(method, {});`,
    'mobile/src/components/SkippedDefaultSideEffectBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：缺失槽位触发的默认值内部副作用赋值正常生效',
    `let method = 'session.setModel'; let [slot = (method = 'session.list')] = []; client.call(method, {});`,
    'mobile/src/components/ExecutedDefaultSideEffectSafe.tsx',
    false,
  );
  assertCase(
    'S3 正例：被跳过的解构默认值中的受保护 RPC 调用不再误报',
    `const [slot = client.call('session.setModel', {})] = ['session.list'];`,
    'mobile/src/components/SkippedDefaultRpcSafe.tsx',
    false,
  );
  assertCase(
    'S2 正例：被跳过的解构默认值中的 useChatStore 受保护读取不再误报',
    `const [slot = useChatStore((s) => s.setModel)] = ['session.list'];`,
    'src/renderer/src/components/SkippedDefaultSelSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：实际执行到的解构默认值中的受保护 RPC 调用正常拦截',
    `const [slot = client.call('session.setModel', {})] = [];`,
    'mobile/src/components/ExecutedDefaultRpcBad.tsx',
    true,
  );
  assertCase(
    'S3 正例：switch case 分支中声明的 class 同一分支后续语句应视为已定义',
    `switch (kind) { case 0: class Value {} const [method = 'session.setModel'] = [Value]; client.call(method, {}); break; }`,
    'mobile/src/components/SwitchCaseClassSafe.tsx',
    false,
  );
  assertCase(
    'S3 反例：switch case 前一分支的 class 在另一独立分支不得误视为已定义',
    `switch (kind) { case 0: class Value {} break; case 1: const [method = 'session.setModel'] = [Value]; client.call(method, {}); break; }`,
    'mobile/src/components/SwitchCrossCaseClassBad.tsx',
    true,
  );

  // 接线校验 + 负例验证
  const wiringProblems = checkWiring(ROOT);
  problems.push(...wiringProblems);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-setting-write-guard-'));
  try {
    mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { 'typecheck:web': 'tsc' } }));
    writeFileSync(path.join(tmp, 'scripts/run-gates.mjs'), `const AGGREGATES = { 'ci-static': ['lint'] };`);
    const negWiring = checkWiring(tmp);
    if (negWiring.length < 3) {
      problems.push(`接线负例未被检出（仅返回 ${negWiring.length} 条）`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  if (problems.length > 0) {
    console.error(`session-setting-write-guard --selftest 失败（${problems.length}）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log('session-setting-write-guard --selftest 通过：S1-S4 正/反例与双处接线校验均符合预期。');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    cmdSelftest();
    return;
  }
  const { fileCount, violations } = scanRepo(ROOT);
  const wiringProblems = checkWiring(ROOT);
  const all = [...violations, ...wiringProblems];
  if (all.length > 0) {
    console.error(`session-setting-write-guard: 发现 ${all.length} 项违规：`);
    for (const v of all) console.error(`  ✗ ${v}`);
    process.exit(1);
  }
  console.log(`session-setting-write-guard: OK（扫描 ${fileCount} 个产品 TS/TSX 文件，S1-S4 零违规）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
