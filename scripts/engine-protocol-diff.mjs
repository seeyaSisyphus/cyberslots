#!/usr/bin/env node
/**
 * engine-protocol-diff — 用**上游自己生成的协议产物**回答「这次差异是不是版本导致的」。
 *
 * 三层真值里的因果层：零方差、可评审、覆盖没有 recorder 的引擎。
 *   · JSON schema：只 diff 结构（`$defs` / `required` / `properties` / 类型），
 *     **忽略** `description` / `title` / `examples` / `default` 等文本；
 *   · TS / Zod / ArkType：仍报「blob 是否逐字节相同 + 变更行数」，但会额外抽取生命周期字段
 *     （`background` / `detached` / `async` / `timeout`）的增删、required↔optional 与
 *     类型变化，输出 `lifecycleChanges` 并触发 REVIEW。支持普通对象字面量、`once(() => type({...}))`
 *     与 `doc(type, '文案')` 包装；`.describe` / `doc` 文案与注释/字符串示例不算结构。
 *   · JSON 里的生命周期 `$ref` 会解析目标类型；解析后类型不变但目标定义内部变化时，
 *     fail-closed 记入 `reviewEvidence` 并触发 REVIEW，而不是伪造 lifecycleChanges。
 *   · 结构变化（structural=true）且未能抽出任何生命周期前后态、但文件仍含生命周期字段
 *     变化 / `$ref` 目标变化 / 相关文件增删时，同样 REVIEW fail-closed（不得 CLEAR/exit 0）。
 *
 * 根目录而不是单文件清单：上游新增/删除的 schema 文件自动进入 diff；内置交互工具
 * （Kimi 的 AskUserQuestion、OMP 的 tools、Codex 的 ts-rs TypeScript schema）也在内。
 *
 * 铁律（spec S1）：本报告**不能单独证明无影响**。`notSufficient:true` 与
 * `AskUiRequest` 反例是硬约束 —— omp 18.18.6 的 schema 里 `AskUiRequest` 仍在，
 * 但运行期 `ask` 已改走 `select`；schema 平 ≠ 用户不可见。
 *
 * 用法：
 *   node scripts/engine-protocol-diff.mjs --engine kimi \
 *     --from @moonshot-ai/kimi-code@2.5.0 --to @moonshot-ai/kimi-code@2.5.2
 *   node scripts/engine-protocol-diff.mjs --engine kimi --from A --to B \
 *     --accept-structural-change "<机制理由>"   # 只把 REVIEW 标 accepted，差异保留
 *   node scripts/engine-protocol-diff.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { validateAcceptReason } from './engine-candidate-eval.mjs';

export { classifyCausality } from './engine-wire-diff.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 只声明**根**，不手抄文件清单：上游新增/删除文件自动进入 diff。 */
export const ENGINE_PROTOCOL_ROOTS = {
  kimi: {
    repo: 'kimi-code',
    roots: [
      'packages/kap-server/src/protocol',
      // 内置交互工具（AskUserQuestion 的 Zod schema 与 TS interface 都在这里）：
      // 背景提问的 `background` 是**工具入参**，不在 KAP 传输帧 schema 里。
      'packages/agent-core-v2/src/agent/tools',
    ],
  },
  omp: {
    repo: 'oh-my-pi',
    roots: [
      'packages/coding-agent/src/modes/rpc/wire',
      // 真实工具实现/schema 根（rpc/wire 只有 AskUiRequest 传输帧，看不到工具入参形状）。
      'packages/coding-agent/src/tools',
    ],
  },
  codex: {
    repo: 'codex',
    roots: [
      'codex-rs/app-server-protocol/schema/json',
      // ts-rs 生成的 TypeScript schema（ToolRequestUserInputParams 等），与 JSON 同源。
      'codex-rs/app-server-protocol/schema/typescript',
      // 上游默认以 experimental_api:false 导出 schema，#[experimental("...")] RPC 不会出现在 schema/ 中。
      'codex-rs/app-server-protocol/src/protocol',
      // 特性开关阶段与默认值（如 step_model_switching: UnderDevelopment(false) -> Stable(true)）。
      'codex-rs/features/src',
    ],
  },
};

/** 诚实缺席：本机无上游协议产物或产物不是生成物（与 ENGINE_PROTOCOL_ROOTS 共同覆盖全部 9 个引擎）。 */
export const UNSUPPORTED_PROTOCOL_ENGINES = {
  opencode: '上游协议产物不是生成物（手写 SDK 类型），不能做确定性结构 diff',
  pi: '本机无上游协议产物树',
  dsh: '本机无上游协议产物树',
  claude: '上游协议无确定性生成 Schema 产物树（Claude Code CLI / SDK 手写契约）',
  antigravity: '本机无上游协议产物树（闭源语言服务器通道）',
  acp: '引擎由用户自带任意合规 ACP v1 CLI，无固定上游协议产物树',
};

export const ASK_UI_REQUEST_COUNTEREXAMPLE =
  '反例：omp 18.18.6 的 rpc-wire.schema.json 里 AskUiRequest 仍原样存在，' +
  '但运行期 `ask` 工具已改走 HTML form，RPC 宿主没有 formDialog → 实际下发 select。' +
  '因此「schema 未变 / 未删除」不能推出「用户不可见」。';

/** schema 文本字段：结构 diff 必须忽略（只改描述不算结构变化）。 */
const TEXT_KEYS = new Set(['description', 'title', 'examples', '$comment', 'summary', 'default']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueKind(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** 去掉文本字段后的规范 JSON（数组保序，对象键排序）。 */
export function stripSchemaText(value) {
  if (Array.isArray(value)) return value.map((item) => stripSchemaText(item));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (TEXT_KEYS.has(key)) continue;
    out[key] = stripSchemaText(value[key]);
  }
  return out;
}

function canonical(value) {
  return JSON.stringify(stripSchemaText(value));
}

/**
 * 生命周期字段：决定「一问是否阻塞回合」的工具入参。
 * 只看结构（增删 / required↔optional / 类型），不看 description/default 等文案。
 */
const LIFECYCLE_FIELD_RE = /^(?:background|detached|async|timeout)(?:$|[A-Z_]|[_-][a-z0-9])/i;
const LIFECYCLE_FIELD_ALIASES = new Set([
  'run_in_background',
  'runinbackground',
  'waitmsbeforeasync',
]);

export function isLifecycleField(name) {
  return (
    typeof name === 'string' &&
    (LIFECYCLE_FIELD_RE.test(name) || LIFECYCLE_FIELD_ALIASES.has(name.toLowerCase()))
  );
}

/** RFC 6901 JSON Pointer（只支持文档内 `#/...`）；解析不到时返回 undefined。 */
function resolveJsonPointer(root, pointer) {
  if (typeof pointer !== 'string' || !pointer.startsWith('#')) return undefined;
  const pointerPath = pointer.slice(1);
  if (pointerPath === '') return root;
  if (!pointerPath.startsWith('/')) return undefined;
  let current = root;
  for (const rawToken of pointerPath.slice(1).split('/')) {
    const token = rawToken.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) return undefined;
      const index = Number(token);
      if (index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, token)) {
      return undefined;
    }
    current = current[token];
  }
  return current;
}

function jsonTypeLabel(schema, root, depth = 0, seenRefs = new Set()) {
  if (!isPlainObject(schema)) return valueKind(schema);
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (depth >= 16 || seenRefs.has(ref)) return `ref:${ref}(cycle)`;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    const target = resolveJsonPointer(root, ref);
    const resolved =
      target === undefined ? 'unresolved' : jsonTypeLabel(target, root, depth + 1, nextSeen);
    // 目标类型写进 state：ref 字符串不变、目标 boolean→string 时仍能报出类型变化。
    return `ref:${ref}(${resolved})`;
  }
  if (Array.isArray(schema.type)) {
    return [...new Set(schema.type.map(String))].sort().join('|');
  }
  if (typeof schema.type === 'string') return schema.type;
  for (const union of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(schema[union])) {
      const labels = [...new Set(schema[union].map((item) => jsonTypeLabel(item, root, depth, seenRefs)))]
        .sort()
        .join('|');
      return `${union}(${labels})`;
    }
  }
  if (Array.isArray(schema.enum)) return 'enum';
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return `const:${valueKind(schema.const)}`;
  return 'untyped';
}

function jsonLifecycleState(property, required, root) {
  return `${required ? 'required' : 'optional'}:${jsonTypeLabel(property, root)}`;
}

/**
 * 递归找生命周期字段的结构变化（JSON Schema：`properties` + `required` 是唯一真值）。
 * 单侧缺席（新增/删除整个文件）按空对象处理，避免「整份 schema 新增」时漏掉生命周期字段。
 */
function collectJsonLifecycleChanges(before, after, path, out, docs) {
  if (Array.isArray(before) || Array.isArray(after)) {
    const beforeItems = Array.isArray(before) ? before : [];
    const afterItems = Array.isArray(after) ? after : [];
    const max = Math.max(beforeItems.length, afterItems.length);
    for (let index = 0; index < max; index += 1) {
      collectJsonLifecycleChanges(
        beforeItems[index],
        afterItems[index],
        `${path || '$'}[${index}]`,
        out,
        docs,
      );
    }
    return;
  }
  if (!isPlainObject(before) && !isPlainObject(after)) return;
  const beforeObject = isPlainObject(before) ? before : {};
  const afterObject = isPlainObject(after) ? after : {};
  const beforeProps = isPlainObject(beforeObject.properties) ? beforeObject.properties : {};
  const afterProps = isPlainObject(afterObject.properties) ? afterObject.properties : {};
  const beforeRequired = new Set(Array.isArray(beforeObject.required) ? beforeObject.required : []);
  const afterRequired = new Set(Array.isArray(afterObject.required) ? afterObject.required : []);
  const lifecycleKeys = [...new Set([...Object.keys(beforeProps), ...Object.keys(afterProps)])]
    .filter(isLifecycleField)
    .sort();
  for (const key of lifecycleKeys) {
    const inBefore = Object.prototype.hasOwnProperty.call(beforeProps, key);
    const inAfter = Object.prototype.hasOwnProperty.call(afterProps, key);
    const beforeState = inBefore
      ? jsonLifecycleState(beforeProps[key], beforeRequired.has(key), docs.before)
      : '<absent>';
    const afterState = inAfter
      ? jsonLifecycleState(afterProps[key], afterRequired.has(key), docs.after)
      : '<absent>';
    if (beforeState !== afterState) {
      const propertyPath = path === '' ? 'properties' : `${path}.properties`;
      out.push({ path: `${propertyPath}.${key}`, before: beforeState, after: afterState });
    }
  }
  const childKeys = [
    ...new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)]),
  ]
    .filter((key) => !TEXT_KEYS.has(key) && key !== 'properties' && key !== 'required')
    .sort();
  for (const key of childKeys) {
    collectJsonLifecycleChanges(
      beforeObject[key],
      afterObject[key],
      path === '' ? key : `${path}.${key}`,
      out,
      docs,
    );
  }
}

/**
 * `$ref` 目标变化但解析出的类型标签不变（例如目标对象内部字段改了）时，
 * 生命周期字段的前后态看起来一样 —— 这里单独留 fail-closed 证据，不伪造 lifecycleChange。
 */
function collectJsonRefTargetEvidence(before, after, path, out, docs) {
  if (Array.isArray(before) || Array.isArray(after)) {
    const beforeItems = Array.isArray(before) ? before : [];
    const afterItems = Array.isArray(after) ? after : [];
    const max = Math.max(beforeItems.length, afterItems.length);
    for (let index = 0; index < max; index += 1) {
      collectJsonRefTargetEvidence(
        beforeItems[index],
        afterItems[index],
        `${path || '$'}[${index}]`,
        out,
        docs,
      );
    }
    return;
  }
  if (!isPlainObject(before) && !isPlainObject(after)) return;
  const beforeObject = isPlainObject(before) ? before : {};
  const afterObject = isPlainObject(after) ? after : {};
  const beforeProps = isPlainObject(beforeObject.properties) ? beforeObject.properties : {};
  const afterProps = isPlainObject(afterObject.properties) ? afterObject.properties : {};
  const beforeRequired = new Set(Array.isArray(beforeObject.required) ? beforeObject.required : []);
  const afterRequired = new Set(Array.isArray(afterObject.required) ? afterObject.required : []);
  const lifecycleKeys = [...new Set([...Object.keys(beforeProps), ...Object.keys(afterProps)])]
    .filter(isLifecycleField)
    .sort();
  for (const key of lifecycleKeys) {
    const inBefore = Object.prototype.hasOwnProperty.call(beforeProps, key);
    const inAfter = Object.prototype.hasOwnProperty.call(afterProps, key);
    const beforeProperty = beforeProps[key];
    const afterProperty = afterProps[key];
    const beforeRef =
      isPlainObject(beforeProperty) && typeof beforeProperty.$ref === 'string'
        ? beforeProperty.$ref
        : undefined;
    const afterRef =
      isPlainObject(afterProperty) && typeof afterProperty.$ref === 'string'
        ? afterProperty.$ref
        : undefined;
    if (beforeRef === undefined && afterRef === undefined) continue;
    const beforeState = inBefore
      ? jsonLifecycleState(beforeProperty, beforeRequired.has(key), docs.before)
      : '<absent>';
    const afterState = inAfter
      ? jsonLifecycleState(afterProperty, afterRequired.has(key), docs.after)
      : '<absent>';
    // 状态已变化时 lifecycleChanges 已覆盖；这里只补「标签相同、目标内部变了」。
    if (beforeState !== afterState) continue;
    const beforeTarget =
      beforeRef === undefined ? beforeProperty : resolveJsonPointer(docs.before, beforeRef);
    const afterTarget =
      afterRef === undefined ? afterProperty : resolveJsonPointer(docs.after, afterRef);
    if (canonical(beforeTarget) === canonical(afterTarget)) continue;
    const propertyPath = path === '' ? 'properties' : `${path}.properties`;
    out.push({
      path: `${propertyPath}.${key}`,
      reason: 'ref-target-changed',
      before: beforeRef ?? '<inline>',
      after: afterRef ?? '<inline>',
    });
  }
  const childKeys = [
    ...new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)]),
  ]
    .filter((key) => !TEXT_KEYS.has(key) && key !== 'properties' && key !== 'required')
    .sort();
  for (const key of childKeys) {
    collectJsonRefTargetEvidence(
      beforeObject[key],
      afterObject[key],
      path === '' ? key : `${path}.${key}`,
      out,
      docs,
    );
  }
}

/** 去掉 `.describe('...')` 调用段（括号/引号按平衡扫描，文案里出现 `)` 也不会截断）。 */
function stripDescribeCalls(raw) {
  const text = String(raw ?? '');
  let out = '';
  let index = 0;
  while (index < text.length) {
    const match = /\.describe\s*\(/.exec(text.slice(index));
    if (match === null) {
      out += text.slice(index);
      break;
    }
    const start = index + match.index;
    out += text.slice(index, start);
    let depth = 0;
    let cursor = start + match[0].length - 1;
    let quote;
    let escaped = false;
    for (; cursor < text.length; cursor += 1) {
      const char = text[cursor];
      if (quote !== undefined) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = undefined;
        continue;
      }
      if (char === '"' || char === "'" || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    index = cursor + 1;
  }
  return out;
}

function normalizeTsType(raw) {
  let text = stripDescribeCalls(raw).trim().replace(/^readonly\s+/i, '');
  text = text.replace(/\s+/g, ' ');
  text = text.replace(/\s*\|\s*/g, '|').replace(/\s*&\s*/g, '&');
  text = text.replace(/\s*<\s*/g, '<').replace(/\s*>\s*/g, '>');
  text = text.replace(/^\((.*)\)$/, '$1').trim();
  // ArkType 的标量值写成字符串字面量（`"boolean"`）；比较类型时不带引号。
  text = text.replace(/^(['"])(.*)\1$/, '$2');
  if (text.endsWith('[]')) text = `Array<${text.slice(0, -2)}>`;
  return text;
}

function tsLifecycleState(expr, optionalMark) {
  let type = normalizeTsType(expr);
  let optional = optionalMark === true;
  const parts = type.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.includes('undefined')) {
    optional = true;
    type = parts.filter((part) => part !== 'undefined').join('|');
  }
  return `${optional ? 'optional' : 'required'}:${type || 'unparsed-ts'}`;
}

function isZodExpression(expr) {
  return /^\s*z\s*(?:\.|$)/.test(expr);
}

/** 去掉字符串字面量（`.describe('...')` 里的 `.default(` 不得被误判成可选）。 */
function stripStringLiterals(text) {
  return text.replace(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g, '""');
}

function zodLifecycleState(expr) {
  const text = stripStringLiterals(expr.trim().replace(/\bz\s+\./g, 'z.'));
  const optional = /\.(?:optional|nullish|default)\s*\(/.test(text);
  const constructors = [...text.matchAll(/z\.((?:coerce\.)?[A-Za-z_$][\w$]*)\s*\(/g)].map(
    (match) => match[1],
  );
  const base = constructors[0];
  let type = base ?? 'unparsed-zod';
  if (base === 'union' || base === 'discriminatedUnion') {
    const inner = [...new Set(constructors.slice(1))].sort();
    type = `${base}(${inner.join('|')})`;
  } else if (base === 'array') {
    const inner = [...new Set(constructors.slice(1))].sort();
    type = `array<${inner.join('|') || 'unknown'}>`;
  } else if (base !== undefined && /\.array\s*\(\s*\)/.test(text)) {
    type = `array<${base}>`;
  }
  if (/\.nullable\s*\(/.test(text)) type = `${type}|null`;
  return `${optional ? 'optional' : 'required'}:${type}`;
}

function unwrapTsExpression(node) {
  let current = node;
  for (;;) {
    if (current === undefined) return undefined;
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current) || ts.isTypeAssertionExpression(current)) {
      current = current.expression;
    } else if (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (ts.isNonNullExpression(current)) current = current.expression;
    else return current;
  }
}

function tsPropertyName(node) {
  const name = node.name;
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

/**
 * 从 TS / Zod / ArkType 源里抽生命周期字段的规范化状态。
 * 支持 interface/type、普通对象字面量（`export const frameDefs = {...}`）、
 * `type({...})`、`once(() => type({...}))`、`doc(type, '文案')` 与 `.describe('文案')`。
 */
export function extractTsLifecycleFields(text) {
  const source = ts.createSourceFile(
    'schema.ts',
    String(text ?? ''),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const fields = new Map();
  const occurrences = new Map();

  /** 只保留类型 token：剥 `doc(type, '文案')` / `absentAs(type, value)` 包装与 `.describe` 文案。 */
  const expressionText = (node) => {
    const current = unwrapTsExpression(node);
    if (current === undefined) return '';
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'describe') {
        return expressionText(callee.expression);
      }
      const calleeText = callee.getText(source).replace(/\s+/g, '');
      if (calleeText === 'doc' || calleeText === 'absentAs') {
        return current.arguments[0] === undefined ? '' : expressionText(current.arguments[0]);
      }
      if (calleeText === 'type') {
        const argument = unwrapTsExpression(current.arguments[0]);
        if (argument !== undefined) {
          if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
            return argument.getText(source);
          }
          if (ts.isCallExpression(argument) && argument.expression.getText(source) === 'type') {
            return expressionText(argument);
          }
        }
      }
    }
    return stripDescribeCalls(current.getText(source));
  };

  const isAbsentAsCall = (node) => {
    const current = unwrapTsExpression(node);
    return (
      current !== undefined &&
      ts.isCallExpression(current) &&
      current.expression.getText(source).replace(/\s+/g, '') === 'absentAs'
    );
  };

  const addField = (container, name, optionalMark, node) => {
    if (!isLifecycleField(name)) return;
    const typeText = expressionText(node);
    const optional = optionalMark === true || isAbsentAsCall(node);
    const state = isZodExpression(typeText)
      ? zodLifecycleState(typeText)
      : tsLifecycleState(typeText, optional);
    const key = `${container}.${name}`;
    const count = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, count);
    fields.set(count === 1 ? key : `${key}#${count}`, state);
  };

  /** 剥掉 `type(...)` / `doc(...)` / `once(() => ...)` 包装，取内部对象字面量。 */
  const variantObjectLiteral = (node) => {
    let current = unwrapTsExpression(node);
    for (let guard = 0; guard < 4 && current !== undefined && ts.isCallExpression(current); guard += 1) {
      const calleeText = current.expression.getText(source).replace(/\s+/g, '');
      if (calleeText === 'type' || calleeText === 'doc') {
        current = unwrapTsExpression(current.arguments[0]);
        continue;
      }
      if (calleeText === 'once') {
        current = unwrapTsExpression(current.arguments[0]);
        if (current !== undefined && (ts.isArrowFunction(current) || ts.isFunctionExpression(current))) {
          current = unwrapTsExpression(current.body);
          continue;
        }
      }
      break;
    }
    return current !== undefined && ts.isObjectLiteralExpression(current) ? current : undefined;
  };

  /** `.or({...})` / `.and({...})` 变体用字面量判别字段做稳定路径段，避免序号漂移。 */
  const variantSegment = (node) => {
    const current = variantObjectLiteral(node);
    if (current === undefined) return undefined;
    for (const prop of current.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = tsPropertyName(prop);
      if (!['type', 'method', 'action', 'kind', 'op'].includes(name)) continue;
      let value = unwrapTsExpression(prop.initializer);
      if (
        value !== undefined &&
        ts.isCallExpression(value) &&
        value.expression.getText(source).replace(/\s+/g, '') === 'type'
      ) {
        value = unwrapTsExpression(value.arguments[0]);
      }
      if (value !== undefined && ts.isStringLiteral(value)) {
        const literal = value.text.replace(/^['"]+|['"]+$/g, '');
        if (/^[A-Za-z0-9_.-]+$/.test(literal)) return `${name}=${literal}`;
      }
    }
    return undefined;
  };

  const visitMembers = (members, container) => {
    for (const member of members) {
      if (!ts.isPropertySignature(member)) continue;
      let name = tsPropertyName(member);
      if (name === undefined) continue;
      let optionalMark = member.questionToken !== undefined;
      if (name.endsWith('?')) {
        optionalMark = true;
        name = name.slice(0, -1);
      }
      addField(container, name, optionalMark, member.type);
      if (member.type !== undefined) visitTypeNode(member.type, `${container}.${name}`);
    }
  };

  const visitObjectLiteral = (objectLiteral, container) => {
    for (const prop of objectLiteral.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      let name = tsPropertyName(prop);
      if (name === undefined) continue;
      let optionalMark = false;
      if (name.endsWith('?')) {
        optionalMark = true;
        name = name.slice(0, -1);
      }
      addField(container, name, optionalMark, prop.initializer);
      visitDefinitionNode(prop.initializer, `${container}.${name}`, true);
    }
  };

  /**
   * `allowPlainObjectLiteral` 只在 schema 上下文为 true：普通对象字面量（如 `frameDefs`）
   * 要支持，但函数内的运行时结果对象（如 `const details = { async: ... }`）不能当 schema。
   */
  const visitDefinitionNode = (node, container, allowPlainObjectLiteral = false) => {
    const current = unwrapTsExpression(node);
    if (current === undefined) return;
    if (ts.isObjectLiteralExpression(current)) {
      if (allowPlainObjectLiteral) visitObjectLiteral(current, container);
      return;
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      const body = current.body;
      if (body === undefined) return;
      if (ts.isBlock(body)) {
        for (const statement of body.statements) {
          if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
            visitDefinitionNode(statement.expression, container, true);
          }
        }
        return;
      }
      visitDefinitionNode(body, container, true);
      return;
    }
    if (ts.isBlock(current)) {
      for (const statement of current.statements) {
        if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
          visitDefinitionNode(statement.expression, container, true);
        }
      }
      return;
    }
    if (ts.isArrayLiteralExpression(current)) {
      for (const element of current.elements) visitDefinitionNode(element, container, true);
      return;
    }
    if (!ts.isCallExpression(current)) return;
    const callee = current.expression;
    const calleeText = callee.getText(source).replace(/\s+/g, '');
    if (ts.isPropertyAccessExpression(callee)) {
      if (/^z\.(?:object|strictObject|looseObject)$/.test(calleeText)) {
        for (const argument of current.arguments) visitDefinitionNode(argument, container, true);
        return;
      }
      const method = callee.name.text;
      if (method === 'or' || method === 'and' || method === 'extend' || method === 'merge') {
        const receiverSegment =
          method === 'or' || method === 'and' ? variantSegment(callee.expression) : undefined;
        visitDefinitionNode(
          callee.expression,
          receiverSegment === undefined ? container : `${container}.${receiverSegment}`,
          true,
        );
        let variant = 0;
        for (const argument of current.arguments) {
          const segment =
            method === 'or' || method === 'and' ? (variantSegment(argument) ?? `variant${variant}`) : undefined;
          variant += 1;
          visitDefinitionNode(
            argument,
            segment === undefined ? container : `${container}.${segment}`,
            true,
          );
        }
        return;
      }
      // `.describe(...)` / `.array()` / `.optional()` 等方法链：只回到 receiver，文案参数不参与。
      visitDefinitionNode(callee.expression, container, true);
      return;
    }
    if (
      /^z\.(?:object|strictObject|looseObject)$/.test(calleeText) ||
      calleeText === 'type' ||
      calleeText === 'doc' ||
      calleeText === 'absentAs' ||
      calleeText === 'once'
    ) {
      for (const argument of current.arguments) visitDefinitionNode(argument, container, true);
    }
  };

  const visitTypeNode = (node, container) => {
    if (node === undefined) return;
    if (ts.isTypeLiteralNode(node)) {
      visitMembers(node.members, container);
      return;
    }
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
      for (const type of node.types) visitTypeNode(type, container);
      return;
    }
    if (ts.isParenthesizedTypeNode(node)) visitTypeNode(node.type, container);
  };

  const hasTypeAssertionWrapper = (node) => {
    let current = node;
    while (current !== undefined && ts.isParenthesizedExpression(current)) {
      current = current.expression;
    }
    return (
      current !== undefined &&
      ((typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current)) ||
        ts.isAsExpression(current) ||
        ts.isTypeAssertionExpression(current))
    );
  };

  // 普通对象字面量只认 schema 命名的容器（`frameDefs` / `askSchema` / `toolDefinitions` …）
  // 或 `satisfies` / `as` 断言过的声明；函数内的运行时结果对象不算 schema。
  const SCHEMA_CONTAINER_NAME_RE =
    /(?:schema|schemas|defs|definitions|frames|params|payload|payloads|events|commands|tools?)$/i;

  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node)) {
      visitMembers(node.members, node.name.text);
    } else if (ts.isTypeAliasDeclaration(node)) {
      visitTypeNode(node.type, node.name.text);
    } else if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const name = declaration.name.text;
        const allowPlainObjectLiteral =
          hasTypeAssertionWrapper(declaration.initializer) || SCHEMA_CONTAINER_NAME_RE.test(name);
        visitDefinitionNode(declaration.initializer, name, allowPlainObjectLiteral);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return fields;
}

export function diffTsLifecycle(oldText, newText) {
  const before = extractTsLifecycleFields(oldText);
  const after = extractTsLifecycleFields(newText);
  const changes = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const beforeState = before.get(key);
    const afterState = after.get(key);
    if (beforeState === afterState) continue;
    changes.push({
      path: key,
      before: beforeState ?? '<absent>',
      after: afterState ?? '<absent>',
    });
  }
  return changes;
}

const LIFECYCLE_TOKEN_RE = /(?:background|detached|async|timeout)/i;

/** 变更行里的生命周期字段声明：只在 structural=true 且抽不出前后态时做 fail-closed 证据。 */
const LIFECYCLE_DECLARATION_LINE_RE =
  /(?:^\s*|[,{]\s*)(?:"|')?(?:background|detached|async|timeout)(?:[A-Z_][\w$]*)?\??(?:"|')?\s*:/i;

/** 判断下标是否落在字符串字面量内部（用于排除 `"timeout?: number"` 这类示例）。 */
function isIndexInsideString(text, index) {
  let quote;
  let escaped = false;
  for (let cursor = 0; cursor < index; cursor += 1) {
    const char = text[cursor];
    if (quote !== undefined) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
  }
  return quote !== undefined;
}

function textLines(text) {
  const value = String(text ?? '');
  const withoutFinalNewline = value.endsWith('\n') ? value.slice(0, -1) : value;
  return withoutFinalNewline.split(/\r?\n/);
}

/** 注释里的示例不参与：按字符串状态剥掉行/块注释（保留字符串与换行结构）。 */
function stripComments(text) {
  const value = String(text ?? '');
  let out = '';
  let quote;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const next = value[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
        out += char;
      } else out += ' ';
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        out += '  ';
        index += 1;
      } else out += char === '\n' ? '\n' : ' ';
      continue;
    }
    if (quote !== undefined) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      out += '  ';
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      out += '  ';
      index += 1;
      continue;
    }
    out += char;
  }
  return out;
}

function hasLifecycleDeclarationInChangedLines(oldText, newText) {
  const before = textLines(oldText);
  const after = textLines(newText);
  const beforeCode = textLines(stripComments(oldText));
  const afterCode = textLines(stripComments(newText));
  const max = Math.max(before.length, after.length);
  for (let index = 0; index < max; index += 1) {
    if (before[index] === after[index]) continue;
    for (const code of [afterCode[index], beforeCode[index]]) {
      if (code === undefined) continue;
      const match = LIFECYCLE_DECLARATION_LINE_RE.exec(code);
      if (match === null) continue;
      // 冒号必须在字符串外：`"timeout?: number"` 是示例，`"timeout?": ...` 才是字段。
      const colonIndex = match.index + match[0].lastIndexOf(':');
      if (!isIndexInsideString(code, colonIndex)) return true;
    }
  }
  return false;
}

function filePathLooksLifecycleRelevant(path) {
  return LIFECYCLE_TOKEN_RE.test(String(path ?? ''));
}

/**
 * 结构 diff：只比较非文本字段。
 * `schemaDelta` 的条目是**路径**（不含文件前缀），调用方按文件聚合。
 */
export function diffJsonSchema(oldSchema, newSchema) {
  const delta = {
    defsAdded: [],
    defsRemoved: [],
    requiredAdded: [],
    requiredRemoved: [],
    propertiesAdded: [],
    propertiesRemoved: [],
    typeChanged: [],
    otherAdded: [],
    otherRemoved: [],
  };

  const beforeDefs = isPlainObject(oldSchema?.$defs) ? oldSchema.$defs : {};
  const afterDefs = isPlainObject(newSchema?.$defs) ? newSchema.$defs : {};
  const defNames = new Set([...Object.keys(beforeDefs), ...Object.keys(afterDefs)]);
  for (const name of [...defNames].sort()) {
    if (!(name in beforeDefs)) delta.defsAdded.push(name);
    else if (!(name in afterDefs)) delta.defsRemoved.push(name);
    else {
      walk(beforeDefs[name], afterDefs[name], `$defs.${name}`, delta);
    }
  }
  // 顶层（非 $defs）结构同样要 diff：codex 的部分 schema 直接在根上声明 properties。
  if (!('$defs' in (oldSchema ?? {})) && !('$defs' in (newSchema ?? {}))) {
    walk(oldSchema, newSchema, '$', delta);
  } else {
    const beforeRoot = { ...oldSchema };
    const afterRoot = { ...newSchema };
    delete beforeRoot.$defs;
    delete afterRoot.$defs;
    walk(beforeRoot, afterRoot, '$', delta);
  }

  const schemaDelta = {
    defsAdded: delta.defsAdded.length,
    defsRemoved: delta.defsRemoved.length,
    requiredAdded: delta.requiredAdded,
    requiredRemoved: delta.requiredRemoved,
    propertiesAdded: delta.propertiesAdded,
    propertiesRemoved: delta.propertiesRemoved,
    typeChanged: delta.typeChanged,
    details: {
      defsAdded: delta.defsAdded,
      defsRemoved: delta.defsRemoved,
      otherAdded: delta.otherAdded,
      otherRemoved: delta.otherRemoved,
    },
  };
  const lifecycleChanges = [];
  const docs = { before: oldSchema, after: newSchema };
  collectJsonLifecycleChanges(oldSchema, newSchema, '', lifecycleChanges, docs);
  const reviewEvidence = [];
  collectJsonRefTargetEvidence(oldSchema, newSchema, '', reviewEvidence, docs);
  const structural =
    delta.defsAdded.length > 0 ||
    delta.defsRemoved.length > 0 ||
    delta.requiredAdded.length > 0 ||
    delta.requiredRemoved.length > 0 ||
    delta.propertiesAdded.length > 0 ||
    delta.propertiesRemoved.length > 0 ||
    delta.typeChanged.length > 0 ||
    delta.otherAdded.length > 0 ||
    delta.otherRemoved.length > 0 ||
    lifecycleChanges.length > 0;
  return { structural, schemaDelta, changed: structural, lifecycleChanges, reviewEvidence };
}

function walk(before, after, path, delta) {
  if (canonical(before) === canonical(after)) return;
  const beforeKind = valueKind(before);
  const afterKind = valueKind(after);

  if (beforeKind !== afterKind) {
    delta.typeChanged.push({ path, before: beforeKind, after: afterKind });
    return;
  }
  if (beforeKind === 'array') {
    // 数组按**多重集**比较：schema 里 required/enum 的顺序不是契约，但元素的
    // 增删/重复是结构变化（用 sorted canonical 计数）。
    const beforeItems = before.map(canonical).sort();
    const afterItems = after.map(canonical).sort();
    const max = Math.max(beforeItems.length, afterItems.length);
    for (let index = 0; index < max; index += 1) {
      if (beforeItems[index] === afterItems[index]) continue;
      if (beforeItems[index] === undefined) delta.otherAdded.push(`${path}[]`);
      else if (afterItems[index] === undefined) delta.otherRemoved.push(`${path}[]`);
      else {
        delta.otherAdded.push(`${path}[]`);
        delta.otherRemoved.push(`${path}[]`);
      }
      break;
    }
    // required 数组单独归类（S1 负例：删 required 命中 requiredRemoved）。
    if (path.endsWith('.required')) {
      const beforeSet = new Set(beforeItems);
      const afterSet = new Set(afterItems);
      for (const item of afterItems) {
        if (!beforeSet.has(item)) {
          delta.requiredAdded.push(`${path}:${JSON.parse(item)}`);
        }
      }
      for (const item of beforeItems) {
        if (!afterSet.has(item)) {
          delta.requiredRemoved.push(`${path}:${JSON.parse(item)}`);
        }
      }
      // required 是专用分类，别在 other* 里重复计数。
      const removed = delta.otherRemoved.filter((item) => item === `${path}[]`).length;
      const added = delta.otherAdded.filter((item) => item === `${path}[]`).length;
      if (removed > 0) delta.otherRemoved.splice(delta.otherRemoved.indexOf(`${path}[]`), 1);
      if (added > 0) delta.otherAdded.splice(delta.otherAdded.indexOf(`${path}[]`), 1);
    }
    return;
  }
  if (beforeKind === 'object') {
    // properties 的键增删单独归类（S1 负例），但仍递归比较同名属性的结构。
    const beforeProperties = isPlainObject(before.properties) ? before.properties : undefined;
    const afterProperties = isPlainObject(after.properties) ? after.properties : undefined;
    if (beforeProperties !== undefined || afterProperties !== undefined) {
      const beforeKeys = new Set(Object.keys(beforeProperties ?? {}));
      const afterKeys = new Set(Object.keys(afterProperties ?? {}));
      for (const key of [...afterKeys].sort()) {
        if (!beforeKeys.has(key)) delta.propertiesAdded.push(`${path}.properties.${key}`);
      }
      for (const key of [...beforeKeys].sort()) {
        if (!afterKeys.has(key)) delta.propertiesRemoved.push(`${path}.properties.${key}`);
      }
      for (const key of [...beforeKeys].sort()) {
        if (afterKeys.has(key)) {
          walk(beforeProperties[key], afterProperties[key], `${path}.properties.${key}`, delta);
        }
      }
    }
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      if (TEXT_KEYS.has(key) || key === 'properties') continue;
      if (!(key in before)) {
        delta.otherAdded.push(`${path}.${key}`);
        continue;
      }
      if (!(key in after)) {
        delta.otherRemoved.push(`${path}.${key}`);
        continue;
      }
      if (key === 'required') {
        walk(before[key], after[key], `${path}.required`, delta);
        continue;
      }
      if (key === 'type') {
        if (canonical(before[key]) !== canonical(after[key])) {
          delta.typeChanged.push({ path: `${path}.type`, before: before[key], after: after[key] });
        }
        continue;
      }
      walk(before[key], after[key], `${path}.${key}`, delta);
    }
    return;
  }
  // 标量值变化：不当作结构（schema 里的 enum 值属于值面，由 census 管）。
}

/** TS / 任意文本：只报 blob 相同性与变更行数，不做语义推断。 */
export function diffTextBlob(oldText, newText) {
  if (oldText === newText) return { identical: true, changedLines: 0 };
  // 末尾换行不算“多一行”；是否逐字节相同已由 identical 单独给出。
  const stripFinalNewline = (text) => (text.endsWith('\n') ? text.slice(0, -1) : text);
  const before = stripFinalNewline(oldText).split(/\r?\n/);
  const after = stripFinalNewline(newText).split(/\r?\n/);
  const max = Math.max(before.length, after.length);
  let changedLines = 0;
  for (let index = 0; index < max; index += 1) {
    if (before[index] !== after[index]) changedLines += 1;
  }
  return { identical: false, changedLines };
}

/** 识别 Rust 字符字面量 `'x'` / `'"'` / `'\n'` / `'\u{...}'`，避免把 `'a` 生命周期误判成引号。 */
function rustCharLiteralLength(code, index) {
  if (code[index] !== "'") return 0;
  const charLit = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/.exec(code.slice(index));
  return charLit ? charLit[0].length : 0;
}

/** 剥离 Rust 行注释、嵌套块注释，同时保留普通字符串、raw 字符串与字符字面量（不把生命周期 `'a` 误判成字符串）。 */
export function stripRustComments(text) {
  const value = String(text ?? '');
  let out = '';
  let index = 0;
  let blockDepth = 0;
  while (index < value.length) {
    const ch = value[index];
    const next = value[index + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth += 1;
        out += '  ';
        index += 2;
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1;
        out += '  ';
        index += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        index += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (index < value.length && value[index] !== '\n') {
        out += ' ';
        index += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      out += '  ';
      index += 2;
      continue;
    }
    const rawEnd = isRawStringStart(value, index);
    if (rawEnd !== undefined) {
      out += value.slice(index, rawEnd);
      index = rawEnd;
      continue;
    }
    if (ch === '"') {
      const endIdx = skipRustStringEnd(value, index);
      out += value.slice(index, endIdx);
      index = endIdx;
      continue;
    }
    const charLen = rustCharLiteralLength(value, index);
    if (charLen > 0) {
      out += value.slice(index, index + charLen);
      index += charLen;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

/** 跳过代码中的普通字符串、raw 字符串与字符字面量，把外层字符串体替换为空格，仅保留语法骨架与目标字面量。 */
function isRawStringStart(code, index) {
  const ch = code[index];
  const next = code[index + 1];
  if (ch !== 'r' && !(ch === 'b' && next === 'r')) return undefined;
  if (index > 0 && /[A-Za-z0-9_]/.test(code[index - 1])) return undefined;
  let cursor = ch === 'b' ? index + 2 : index + 1;
  let hashes = 0;
  while (code[cursor] === '#') {
    hashes += 1;
    cursor += 1;
  }
  if (code[cursor] !== '"') return undefined;
  const closer = `"${'#'.repeat(hashes)}`;
  const endIdx = code.indexOf(closer, cursor + 1);
  return endIdx < 0 ? code.length : endIdx + closer.length;
}

function skipRustStringEnd(code, index) {
  let cursor = index + 1;
  let escaped = false;
  while (cursor < code.length) {
    const sc = code[cursor];
    cursor += 1;
    if (escaped) escaped = false;
    else if (sc === '\\') escaped = true;
    else if (sc === '"') return cursor;
  }
  return code.length;
}

/** 抽取 Rust 协议源中的 `#[experimental("...")]` 字符串字面量注解（跳过注释、字符串字面量与宏参数 `$reason:expr`）。 */
export function extractRustExperimentalAnnotations(text) {
  const code = stripRustComments(text);
  const found = new Set();
  let index = 0;
  while (index < code.length) {
    const rawEnd = isRawStringStart(code, index);
    if (rawEnd !== undefined) {
      index = rawEnd;
      continue;
    }
    const charLen = rustCharLiteralLength(code, index);
    if (charLen > 0) {
      index += charLen;
      continue;
    }
    if (code[index] === '"') {
      index = skipRustStringEnd(code, index);
      continue;
    }
    if (code[index] === '#') {
      const m = /^#\s*\[\s*experimental\s*\(\s*"([^"]+)"\s*,?\s*\)\s*\]/.exec(code.slice(index));
      if (m) {
        const symbol = m[1].trim();
        if (symbol) found.add(symbol);
        index += m[0].length;
        continue;
      }
    }
    index += 1;
  }
  return [...found].sort();
}

/** 比对两版 Rust 协议源中的 `#[experimental("...")]` 增删（删除多为转正毕业或移除）。 */
export function diffRustExperimental(oldText, newText) {
  const before = new Set(extractRustExperimentalAnnotations(oldText));
  const after = new Set(extractRustExperimentalAnnotations(newText));
  const added = [...after].filter((symbol) => !before.has(symbol)).sort();
  const removed = [...before].filter((symbol) => !after.has(symbol)).sort();
  return { added, removed };
}

function normalizeRustFeatureStage(stageName) {
  return String(stageName ?? '')
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

const FEATURE_STAGE_RANK = Object.freeze({
  'under-development': 1,
  experimental: 2,
  beta: 3,
  stable: 4,
  deprecated: 0,
  removed: 0,
});

function isRustFeaturePromoted(before, after) {
  if (!after) return false;
  if (!before) {
    return after.defaultEnabled === true || after.stage === 'stable' || after.stage === 'beta';
  }
  if (!before.defaultEnabled && after.defaultEnabled) return true;
  if (
    (before.stage === 'removed' || before.stage === 'deprecated') &&
    (after.stage === 'beta' || after.stage === 'stable')
  ) {
    return true;
  }
  const prevRank = FEATURE_STAGE_RANK[before.stage] ?? 0;
  const nextRank = FEATURE_STAGE_RANK[after.stage] ?? 0;
  return prevRank > 0 && nextRank > prevRank;
}

/**
 * 在 `FeatureSpec { ... }` 的顶层字段作用域内解析 `key` / `stage` / `default_enabled`，
 * 跳过任意字符串字面量与嵌套 `{ ... }`（如 `Stage::Experimental { menu_description: "default_enabled: true" }`），
 * 防止描述文本里的伪字段名造成误匹配。
 */
function parseRustFeatureSpecBody(body) {
  let key;
  let stage;
  let defaultEnabled;
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const rawEnd = isRawStringStart(body, i);
    if (rawEnd !== undefined) {
      i = rawEnd;
      continue;
    }
    const charLen = rustCharLiteralLength(body, i);
    if (charLen > 0) {
      i += charLen;
      continue;
    }
    if (body[i] === '"') {
      i = skipRustStringEnd(body, i);
      continue;
    }
    if (body[i] === '{' || body[i] === '(' || body[i] === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (body[i] === '}' || body[i] === ')' || body[i] === ']') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth === 0 && (i === 0 || !/[A-Za-z0-9_]/.test(body[i - 1]))) {
      const rest = body.slice(i);
      const km = /^key\s*:\s*"([^"]+)"/.exec(rest);
      if (km) {
        key = km[1].trim();
        i += km[0].length;
        continue;
      }
      const sm = /^stage\s*:\s*Stage::([A-Za-z0-9_]+)/.exec(rest);
      if (sm) {
        stage = normalizeRustFeatureStage(sm[1]);
        i += sm[0].length;
        continue;
      }
      const em = /^default_enabled\s*:\s*(true|false)\b/.exec(rest);
      if (em) {
        defaultEnabled = em[1] === 'true';
        i += em[0].length;
        continue;
      }
    }
    i += 1;
  }
  if (key && stage && typeof defaultEnabled === 'boolean') {
    return { key, stage, defaultEnabled };
  }
  return undefined;
}

/** 从 Rust 源抽取 `FeatureSpec { key, stage, default_enabled }`（跳过字符串字面量，支持多行 `Stage::Experimental { ... }` 嵌套花括号）。 */
export function extractRustFeatureSpecs(text) {
  const code = stripRustComments(text);
  const specs = new Map();
  let index = 0;
  while (index < code.length) {
    const rawEnd = isRawStringStart(code, index);
    if (rawEnd !== undefined) {
      index = rawEnd;
      continue;
    }
    const charLen = rustCharLiteralLength(code, index);
    if (charLen > 0) {
      index += charLen;
      continue;
    }
    if (code[index] === '"') {
      index = skipRustStringEnd(code, index);
      continue;
    }
    if (
      code[index] === 'F' &&
      (index === 0 || !/[A-Za-z0-9_]/.test(code[index - 1]))
    ) {
      const head = /^FeatureSpec\s*\{/.exec(code.slice(index));
      if (head) {
        const openIdx = index + head[0].length - 1;
        let depth = 0;
        let cursor = openIdx;
        while (cursor < code.length) {
          const innerRawEnd = isRawStringStart(code, cursor);
          if (innerRawEnd !== undefined) {
            cursor = innerRawEnd;
            continue;
          }
          const innerCharLen = rustCharLiteralLength(code, cursor);
          if (innerCharLen > 0) {
            cursor += innerCharLen;
            continue;
          }
          if (code[cursor] === '"') {
            cursor = skipRustStringEnd(code, cursor);
            continue;
          }
          if (code[cursor] === '{') depth += 1;
          else if (code[cursor] === '}') {
            depth -= 1;
            if (depth === 0) break;
          }
          cursor += 1;
        }
        if (depth === 0) {
          const body = code.slice(openIdx + 1, cursor);
          const parsed = parseRustFeatureSpecBody(body);
          if (parsed) specs.set(parsed.key, parsed);
          index = cursor + 1;
          continue;
        }
      }
    }
    index += 1;
  }
  return specs;
}

/** 比对两版 Rust `FeatureSpec` 表的增删与阶段/默认值变更。 */
export function diffRustFeatureSpecs(oldText, newText) {
  const beforeMap = extractRustFeatureSpecs(oldText);
  const afterMap = extractRustFeatureSpecs(newText);
  const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  const changes = [];
  for (const key of keys) {
    const before = beforeMap.get(key);
    const after = afterMap.get(key);
    const beforeLabel = before ? `${before.stage}(${before.defaultEnabled})` : '<absent>';
    const afterLabel = after ? `${after.stage}(${after.defaultEnabled})` : '<absent>';
    if (beforeLabel === afterLabel) continue;
    changes.push({
      key,
      status: !before ? 'added' : !after ? 'removed' : 'changed',
      before: beforeLabel,
      after: afterLabel,
      promoted: isRustFeaturePromoted(before, after),
    });
  }
  return changes;
}

/**
 * 汇总一次协议产物比对。`files` 的每项：
 * `{path, kind:'json'|'rust'|'text'|'binary', status:'added'|'removed'|'changed'|'same',
 *   oldContent?, newContent?}`。
 */
export function buildProtocolReport({ engine, from, to, files, unsupported = undefined }) {
  if (unsupported !== undefined) {
    return {
      engine,
      from,
      to,
      supported: false,
      unsupported,
      structural: false,
      schemaDelta: undefined,
      blobs: [],
      files: { added: 0, removed: 0, changed: 0, same: 0 },
      lifecycleChanges: [],
      experimentalChanges: [],
      featureFlagChanges: [],
      reviewEvidence: [],
      review: {
        triggered: false,
        verdict: 'CLEAR',
        lifecycleChangeCount: 0,
        evidenceCount: 0,
        failClosed: false,
      },
      notSufficient: true,
      counterexample: ASK_UI_REQUEST_COUNTEREXAMPLE,
    };
  }
  const schemaDelta = {
    defsAdded: 0,
    defsRemoved: 0,
    requiredAdded: [],
    requiredRemoved: [],
    propertiesAdded: [],
    propertiesRemoved: [],
    typeChanged: [],
    details: { defsAdded: [], defsRemoved: [], otherAdded: [], otherRemoved: [] },
  };
  const blobs = [];
  const counts = { added: 0, removed: 0, changed: 0, same: 0 };
  const lifecycleChanges = [];
  const experimentalChanges = [];
  const featureFlagChanges = [];
  const evidenceCandidates = [];
  let structural = false;
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    counts[file.status] += 1;
    if (file.kind === 'rust') {
      if (file.status === 'same') {
        blobs.push({ path: file.path, status: 'same', kind: 'rust', identical: true, changedLines: 0 });
        continue;
      }
      const oldText = file.status === 'added' ? '' : (file.oldContent ?? '');
      const newText = file.status === 'removed' ? '' : (file.newContent ?? '');
      const textDiff = diffTextBlob(oldText, newText);
      const expDiff = diffRustExperimental(oldText, newText);
      for (const symbol of expDiff.added) {
        experimentalChanges.push({ file: file.path, symbol, status: 'added' });
      }
      for (const symbol of expDiff.removed) {
        experimentalChanges.push({ file: file.path, symbol, status: 'removed' });
      }
      const featDiff = diffRustFeatureSpecs(oldText, newText);
      for (const change of featDiff) {
        featureFlagChanges.push({ file: file.path, ...change });
      }
      const expCount = expDiff.added.length + expDiff.removed.length;
      const promotedCount = featDiff.filter((change) => change.promoted).length;
      structural ||= expCount > 0 || promotedCount > 0;
      blobs.push({
        path: file.path,
        status: file.status,
        kind: 'rust',
        identical: textDiff.identical,
        changedLines: textDiff.changedLines,
        experimentalChangeCount: expCount,
        featureFlagChangeCount: featDiff.length,
      });
      continue;
    }
    if (file.status === 'added' || file.status === 'removed') {
      structural = true;
      const added = file.status === 'added';
      const oldText = added ? '' : (file.oldContent ?? '');
      const newText = added ? (file.newContent ?? '') : '';
      const content = added ? file.newContent : file.oldContent;
      const fileChanges = [];
      let jsonParsed = false;
      if (typeof content === 'string') {
        if (file.kind === 'json') {
          try {
            const document = JSON.parse(content);
            const empty = {};
            const beforeDocument = added ? empty : document;
            const afterDocument = added ? document : empty;
            collectJsonLifecycleChanges(beforeDocument, afterDocument, '', fileChanges, {
              before: beforeDocument,
              after: afterDocument,
            });
            jsonParsed = true;
          } catch {
            // 解析失败仍由下面的路径/内容判据兜底，不重复记证据。
          }
        } else if (LIFECYCLE_TOKEN_RE.test(content)) {
          fileChanges.push(...diffTsLifecycle(oldText, newText));
        }
      }
      for (const change of fileChanges) {
        lifecycleChanges.push({ file: file.path, ...change });
      }
      const parseFailedRelevant =
        file.kind === 'json' &&
        typeof content === 'string' &&
        !jsonParsed &&
        LIFECYCLE_TOKEN_RE.test(content);
      const textDeclarationEvidence =
        file.kind !== 'json' && hasLifecycleDeclarationInChangedLines(oldText, newText);
      if (
        fileChanges.length === 0 &&
        (filePathLooksLifecycleRelevant(file.path) ||
          parseFailedRelevant ||
          textDeclarationEvidence)
      ) {
        evidenceCandidates.push({
          file: file.path,
          path: file.path,
          reason: added ? 'relevant-file-added' : 'relevant-file-removed',
        });
      }
      blobs.push({
        path: file.path,
        status: file.status,
        identical: false,
        lifecycleChangeCount: fileChanges.length,
      });
      continue;
    }
    if (file.status === 'same') {
      blobs.push({ path: file.path, status: 'same', identical: true, changedLines: 0 });
      continue;
    }
    const oldText = file.oldContent ?? '';
    const newText = file.newContent ?? '';
    if (file.kind === 'json') {
      let before;
      let after;
      try {
        before = JSON.parse(oldText);
        after = JSON.parse(newText);
      } catch (err) {
        if (LIFECYCLE_TOKEN_RE.test(`${oldText}\n${newText}`)) {
          evidenceCandidates.push({
            file: file.path,
            path: file.path,
            reason: 'json-parse-failed',
          });
        }
        blobs.push({
          path: file.path,
          status: 'changed',
          identical: false,
          parseError: err instanceof Error ? err.message : String(err),
        });
        structural = true;
        continue;
      }
      const diff = diffJsonSchema(before, after);
      structural ||= diff.structural;
      for (const change of diff.lifecycleChanges ?? []) {
        lifecycleChanges.push({ file: file.path, ...change });
      }
      for (const evidence of diff.reviewEvidence ?? []) {
        evidenceCandidates.push({ file: file.path, ...evidence });
      }
      schemaDelta.defsAdded += diff.schemaDelta.defsAdded;
      schemaDelta.defsRemoved += diff.schemaDelta.defsRemoved;
      schemaDelta.requiredAdded.push(...diff.schemaDelta.requiredAdded);
      schemaDelta.requiredRemoved.push(...diff.schemaDelta.requiredRemoved);
      schemaDelta.propertiesAdded.push(...diff.schemaDelta.propertiesAdded);
      schemaDelta.propertiesRemoved.push(...diff.schemaDelta.propertiesRemoved);
      schemaDelta.typeChanged.push(...diff.schemaDelta.typeChanged);
      schemaDelta.details.defsAdded.push(...diff.schemaDelta.details.defsAdded);
      schemaDelta.details.defsRemoved.push(...diff.schemaDelta.details.defsRemoved);
      schemaDelta.details.otherAdded.push(...diff.schemaDelta.details.otherAdded);
      schemaDelta.details.otherRemoved.push(...diff.schemaDelta.details.otherRemoved);
      blobs.push({
        path: file.path,
        status: 'changed',
        kind: 'json',
        identical: false,
        structural: diff.structural,
        lifecycleChangeCount: (diff.lifecycleChanges ?? []).length,
        evidenceCount: (diff.reviewEvidence ?? []).length,
      });
      continue;
    }
    const textDiff = diffTextBlob(oldText, newText);
    // 便宜的前置过滤：两边都没有生命周期关键词时不必启动 TS parser。
    const tsLifecycleChanges = LIFECYCLE_TOKEN_RE.test(`${oldText}\n${newText}`)
      ? diffTsLifecycle(oldText, newText)
      : [];
    for (const change of tsLifecycleChanges) {
      lifecycleChanges.push({ file: file.path, ...change });
    }
    if (
      tsLifecycleChanges.length === 0 &&
      hasLifecycleDeclarationInChangedLines(oldText, newText)
    ) {
      evidenceCandidates.push({
        file: file.path,
        path: file.path,
        reason: 'lifecycle-declaration-changed',
      });
    }
    // TS/Zod 只有生命周期字段的结构变化算结构；普通文案/实现改动仍只报 blob 差异。
    structural ||= tsLifecycleChanges.length > 0;
    blobs.push({
      path: file.path,
      status: 'changed',
      kind: file.kind,
      identical: textDiff.identical,
      changedLines: textDiff.changedLines,
      lifecycleChangeCount: tsLifecycleChanges.length,
    });
    // TS 文本变化本身不算结构（只报 blob 相同性 + 行数）；是否影响语义交给运行层。
  }
  // fail-closed 只在结构变化成立时生效：TS 文案改动本身不算结构，不能靠它触发 REVIEW。
  const reviewEvidence = structural ? evidenceCandidates : [];
  const failClosed = reviewEvidence.length > 0 && lifecycleChanges.length === 0;
  const triggered = lifecycleChanges.length > 0 || reviewEvidence.length > 0;
  return {
    engine,
    from,
    to,
    supported: true,
    structural,
    schemaDelta,
    blobs,
    files: counts,
    lifecycleChanges,
    experimentalChanges,
    featureFlagChanges,
    reviewEvidence,
    review: {
      triggered,
      verdict: triggered ? 'REVIEW' : 'CLEAR',
      lifecycleChangeCount: lifecycleChanges.length,
      evidenceCount: reviewEvidence.length,
      failClosed,
    },
    notSufficient: true,
    counterexample: ASK_UI_REQUEST_COUNTEREXAMPLE,
  };
}

/**
 * 接受结构变化审阅：**只**把 REVIEW 标为 accepted 并留理由，lifecycleChanges 原样保留。
 * 没有待审阅变化时拒绝（避免「先盖章、后出差异」的审计失真）。
 */
export function applyStructuralAcceptance(report, reason) {
  if (!report || report.supported === false) {
    throw new Error('不能接受不支持/未采集的协议报告的 STRUCTURAL REVIEW');
  }
  if (report.review?.verdict !== 'REVIEW') {
    throw new Error('没有待接受的 STRUCTURAL REVIEW（lifecycleChanges 与 fail-closed 证据均为空）');
  }
  const validated = validateAcceptReason('structural-change', reason);
  report.review = {
    ...report.review,
    verdict: 'accepted',
    reason: validated,
    acceptedAt: new Date().toISOString(),
  };
  return report;
}

// ------------------------------------------------------------------ CLI

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function listFilesAt(repo, ref, roots) {
  const out = git(repo, ['ls-tree', '-r', '--name-only', ref, '--', ...roots]);
  return new Set(
    out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

function readBlob(repo, ref, path) {
  return git(repo, ['show', `${ref}:${path}`]);
}

function fileKindForPath(path) {
  if (path.endsWith('.json')) return 'json';
  if (path.endsWith('.rs')) return 'rust';
  return 'text';
}

/** 采集一次 ref→ref 的协议产物比对（只读 git）。 */
export function collectProtocolFiles({ repo, from, to, roots }) {
  const before = listFilesAt(repo, from, roots);
  const after = listFilesAt(repo, to, roots);
  const files = [];
  const paths = new Set([...before, ...after]);
  for (const path of [...paths].sort()) {
    const kind = fileKindForPath(path);
    if (!before.has(path)) {
      files.push({
        path,
        kind,
        status: 'added',
        newContent: readBlob(repo, to, path),
      });
      continue;
    }
    if (!after.has(path)) {
      files.push({
        path,
        kind,
        status: 'removed',
        oldContent: readBlob(repo, from, path),
      });
      continue;
    }
    const oldContent = readBlob(repo, from, path);
    const newContent = readBlob(repo, to, path);
    files.push({
      path,
      kind,
      status: oldContent === newContent ? 'same' : 'changed',
      oldContent,
      newContent,
    });
  }
  return files;
}

export function parseArgs(argv) {
  const args = {
    json: false,
    selftest: false,
    engine: undefined,
    from: undefined,
    to: undefined,
    enginesRoot: '../engines',
    acceptStructuralChange: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--json') args.json = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--accept-structural-change') {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} 缺少值`);
      args.acceptStructuralChange = value;
    } else if (flag === '--engine' || flag === '--from' || flag === '--to' || flag === '--engines-root') {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} 缺少值`);
      if (flag === '--engines-root') args.enginesRoot = value;
      else args[flag.slice(2)] = value;
    } else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

/** 从 engineTiers.ts 原文提取规范引擎名列表（单一真源，避免静默漂移）。 */
export function parseEngineTiersFromSource(source) {
  const block = /export const ENGINE_TIER[^=]*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(source);
  if (!block) throw new Error('无法从 engineTiers.ts 解析 ENGINE_TIER');
  return [...block[1].matchAll(/^\s*([a-z0-9_-]+)\s*:\s*\d+/gm)].map((m) => m[1]);
}

/** 断言 ENGINE_PROTOCOL_ROOTS 与 UNSUPPORTED_PROTOCOL_ENGINES 不重不漏覆盖全部引擎。 */
export function assertFullEngineCoverage(roots, unsupported, knownEngines) {
  const supportedIds = new Set(Object.keys(roots));
  const unsupportedIds = new Set(Object.keys(unsupported));
  const overlap = [...supportedIds].filter((id) => unsupportedIds.has(id));
  if (overlap.length > 0) {
    throw new Error(`引擎同时出现在 supported 与 unsupported：${overlap.join(', ')}`);
  }
  const covered = new Set([...supportedIds, ...unsupportedIds]);
  const missing = knownEngines.filter((id) => !covered.has(id));
  if (missing.length > 0) {
    throw new Error(`以下引擎未在 protocol-diff 中声明（既非 roots 也非 unsupported）：${missing.join(', ')}`);
  }
  const extra = [...covered].filter((id) => !knownEngines.includes(id));
  if (extra.length > 0) {
    throw new Error(`protocol-diff 声明了未知引擎：${extra.join(', ')}`);
  }
}

function assertThrowsWith(fn, fragment, label) {
  let caught = false;
  try {
    fn();
  } catch (err) {
    caught = String(err instanceof Error ? err.message : err).includes(fragment);
    if (!caught) throw new Error(`${label}：抛错不含「${fragment}」，实际：${err}`);
  }
  if (!caught) throw new Error(`${label}：期望抛错但未抛出`);
}

function runSelftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`selftest 失败：${message}`);
  };
  const base = {
    type: 'object',
    $defs: {
      AskUiRequest: {
        type: 'object',
        required: ['a', 'b'],
        properties: { a: { type: 'string' }, b: { type: 'number' } },
      },
    },
  };
  const textOnly = {
    ...base,
    $defs: {
      AskUiRequest: {
        ...base.$defs.AskUiRequest,
        description: 'changed words only',
        properties: {
          a: { type: 'string', description: 'changed' },
          b: { type: 'number', title: 'changed' },
        },
      },
    },
  };
  const textDiff = diffJsonSchema(base, textOnly);
  assert(!textDiff.structural, '只改 description/title 时不得判结构变化');

  const requiredRemoved = JSON.parse(JSON.stringify(base));
  requiredRemoved.$defs.AskUiRequest.required = ['a'];
  const requiredDiff = diffJsonSchema(base, requiredRemoved);
  assert(requiredDiff.structural, '删除 required 必须判结构变化');
  assert(
    requiredDiff.schemaDelta.requiredRemoved.length === 1,
    '删除 required 必须命中 requiredRemoved',
  );

  const propertyRemoved = JSON.parse(JSON.stringify(base));
  delete propertyRemoved.$defs.AskUiRequest.properties.b;
  const propertyDiff = diffJsonSchema(base, propertyRemoved);
  assert(propertyDiff.structural, '删除 properties 必须判结构变化');
  assert(propertyDiff.schemaDelta.propertiesRemoved.length === 1, '应命中 propertiesRemoved');

  const typeChanged = JSON.parse(JSON.stringify(base));
  typeChanged.$defs.AskUiRequest.properties.a.type = 'number';
  assert(diffJsonSchema(base, typeChanged).schemaDelta.typeChanged.length === 1, '类型变化必须命中');

  // ---- 生命周期字段（background/detached/async/timeout）：JSON Schema 正反例 ----
  const askBase = {
    type: 'object',
    $defs: {
      AskUserQuestion: {
        type: 'object',
        required: ['questions'],
        properties: { questions: { type: 'array' } },
      },
    },
  };
  const askWithBackground = JSON.parse(JSON.stringify(askBase));
  askWithBackground.$defs.AskUserQuestion.properties.background = { type: 'boolean' };
  const addedBackground = diffJsonSchema(askBase, askWithBackground);
  assert(addedBackground.structural, 'JSON 新增 AskUserQuestion.background 必须判结构变化');
  assert(
    addedBackground.lifecycleChanges.length === 1 &&
      addedBackground.lifecycleChanges[0].path === '$defs.AskUserQuestion.properties.background' &&
      addedBackground.lifecycleChanges[0].before === '<absent>' &&
      addedBackground.lifecycleChanges[0].after === 'optional:boolean',
    `JSON 新增 background 的 lifecycleChanges 不符：${JSON.stringify(addedBackground.lifecycleChanges)}`,
  );

  const backgroundString = JSON.parse(JSON.stringify(askWithBackground));
  backgroundString.$defs.AskUserQuestion.properties.background.type = 'string';
  const backgroundTypeChange = diffJsonSchema(askWithBackground, backgroundString);
  assert(
    backgroundTypeChange.lifecycleChanges.length === 1 &&
      backgroundTypeChange.lifecycleChanges[0].before === 'optional:boolean' &&
      backgroundTypeChange.lifecycleChanges[0].after === 'optional:string',
    'JSON background boolean→string 必须显式给出类型变化',
  );

  const backgroundRequired = JSON.parse(JSON.stringify(askWithBackground));
  backgroundRequired.$defs.AskUserQuestion.required = ['questions', 'background'];
  const backgroundRequiredChange = diffJsonSchema(askWithBackground, backgroundRequired);
  assert(
    backgroundRequiredChange.lifecycleChanges.some(
      (change) => change.after === 'required:boolean',
    ),
    'JSON background optional→required 必须显式给出 required/optional 变化',
  );

  const backgroundDescribed = JSON.parse(JSON.stringify(askWithBackground));
  backgroundDescribed.$defs.AskUserQuestion.properties.background.description = 'rewritten words';
  backgroundDescribed.$defs.AskUserQuestion.properties.background.default = false;
  const backgroundTextOnly = diffJsonSchema(askWithBackground, backgroundDescribed);
  assert(
    !backgroundTextOnly.structural && backgroundTextOnly.lifecycleChanges.length === 0,
    'JSON 只改 background 的 description/default 不得报结构变化',
  );

  // ---- TS / Zod：同一条判据，不依赖上游是否生成 JSON Schema ----
  const tsAskBase = 'export interface AskUserQuestionInput {\n  questions: string[];\n}\n';
  const tsAskBackground =
    'export interface AskUserQuestionInput {\n  background?: boolean;\n  questions: string[];\n}\n';
  const tsAdded = diffTsLifecycle(tsAskBase, tsAskBackground);
  assert(
    tsAdded.length === 1 &&
      tsAdded[0].path === 'AskUserQuestionInput.background' &&
      tsAdded[0].before === '<absent>' &&
      tsAdded[0].after === 'optional:boolean',
    `TS interface 新增 background 未命中：${JSON.stringify(tsAdded)}`,
  );
  const tsTypeChanged = diffTsLifecycle(
    tsAskBackground,
    tsAskBackground.replace('background?: boolean', 'background?: string'),
  );
  assert(
    tsTypeChanged.length === 1 &&
      tsTypeChanged[0].before === 'optional:boolean' &&
      tsTypeChanged[0].after === 'optional:string',
    'TS background boolean→string 必须显式给出类型变化',
  );
  const tsRequired = diffTsLifecycle(
    tsAskBackground,
    tsAskBackground.replace('background?: boolean', 'background: boolean'),
  );
  assert(
    tsRequired.length === 1 && tsRequired[0].after === 'required:boolean',
    'TS background optional→required 必须显式给出 required/optional 变化',
  );
  const tsCommentOnly = diffTsLifecycle(
    tsAskBackground,
    `/** background?: string; 只是注释里的例子 */\n${tsAskBackground}`,
  );
  assert(tsCommentOnly.length === 0, 'TS 注释里的 background 示例不得当结构变化');

  // OMP 的 tools 用 ArkType：带引号的键（`"async?"`）也必须能识别。
  const arkBase = 'const BashSchema = type({\n  "async?": "boolean",\n});\n';
  const arkAdded = diffTsLifecycle('const BashSchema = type({\n});\n', arkBase);
  assert(
    arkAdded.length === 1 &&
      arkAdded[0].path === 'BashSchema.async' &&
      arkAdded[0].after === 'optional:boolean',
    `ArkType 引号键新增 async 未命中：${JSON.stringify(arkAdded)}`,
  );
  const arkTypeChanged = diffTsLifecycle(arkBase, arkBase.replace('"boolean"', '"string"'));
  assert(
    arkTypeChanged.length === 1 &&
      arkTypeChanged[0].before === 'optional:boolean' &&
      arkTypeChanged[0].after === 'optional:string',
    'ArkType async boolean→string 必须显式给出类型变化',
  );

  const zodAskBase =
    'const AskUserQuestionInputSchema = z.object({\n  questions: z.array(z.string()),\n});\n';
  const zodAskBackground =
    'const AskUserQuestionInputSchema = z.object({\n' +
    '  background: z\n' +
    '    .boolean()\n' +
    '    .default(false)\n' +
    "    .describe('Set true to ask in the background; do not poll with TaskOutput.'),\n" +
    '  questions: z.array(z.string()),\n' +
    '});\n';
  const zodAdded = diffTsLifecycle(zodAskBase, zodAskBackground);
  assert(
    zodAdded.length === 1 &&
      zodAdded[0].path === 'AskUserQuestionInputSchema.background' &&
      zodAdded[0].before === '<absent>' &&
      zodAdded[0].after === 'optional:boolean',
    `Zod 新增 background 未命中：${JSON.stringify(zodAdded)}`,
  );
  const zodDescriptionOnly = diffTsLifecycle(
    zodAskBackground,
    zodAskBackground.replace('do not poll with TaskOutput', 'never poll with TaskOutput'),
  );
  assert(zodDescriptionOnly.length === 0, 'Zod 只改 .describe 文案不得报结构变化');
  const zodTypeChanged = diffTsLifecycle(
    zodAskBackground,
    zodAskBackground.replace('.boolean()', '.string()'),
  );
  assert(
    zodTypeChanged.length === 1 &&
      zodTypeChanged[0].before === 'optional:boolean' &&
      zodTypeChanged[0].after === 'optional:string',
    'Zod background boolean→string 必须显式给出类型变化',
  );
  const zodRequired = diffTsLifecycle(
    zodAskBackground,
    zodAskBackground.replace('    .default(false)\n', ''),
  );
  assert(
    zodRequired.length === 1 && zodRequired[0].after === 'required:boolean',
    'Zod 去掉 .default 必须显式给出 required/optional 变化',
  );

  // ---- 真实 OMP wire 形状：普通对象字面量 frameDefs（doc 包装 + 嵌套定义） ----
  const framesBase =
    'export const frameDefs = {\n' +
    "  ReadyEvent: doc({ type: \"'ready'\", \"protocolVersion?\": \"number.integer\" }, \"First frame after startup.\"),\n" +
    '  SubagentLifecyclePayload: {\n' +
    '    id: "string",\n' +
    '    "detached?": doc("boolean", "The subagent runs as a detached background job."),\n' +
    '  },\n' +
    '  SelectUiRequest: {\n' +
    "    type: UI, id: \"string\", method: \"'select'\",\n" +
    '    "timeout?": "number.integer",\n' +
    '  },\n' +
    "  AskUiRequest: doc({ type: UI, id: \"string\", method: \"'ask'\", questions: \"AskQuestion[]\", \"timeout?\": \"number.integer\" }, \"Every question of one extension ui.askDialog call.\"),\n" +
    '} satisfies WireDefs;\n';
  const framesDetached = diffTsLifecycle(
    framesBase,
    framesBase.replace(/    "detached\?"[^\n]*\n/, ''),
  );
  assert(
    framesDetached.length === 1 &&
      framesDetached[0].path === 'frameDefs.SubagentLifecyclePayload.detached' &&
      framesDetached[0].before === 'optional:boolean' &&
      framesDetached[0].after === '<absent>',
    `frameDefs 删除 detached 未命中：${JSON.stringify(framesDetached)}`,
  );
  const framesDetachedAdded = diffTsLifecycle(
    framesBase.replace(/    "detached\?"[^\n]*\n/, ''),
    framesBase,
  );
  assert(
    framesDetachedAdded.length === 1 && framesDetachedAdded[0].after === 'optional:boolean',
    `frameDefs 新增 detached 未命中：${JSON.stringify(framesDetachedAdded)}`,
  );
  const framesDetachedType = diffTsLifecycle(
    framesBase,
    framesBase.replace('"boolean", "The subagent runs', '"string", "The subagent runs'),
  );
  assert(
    framesDetachedType.length === 1 &&
      framesDetachedType[0].before === 'optional:boolean' &&
      framesDetachedType[0].after === 'optional:string',
    `frameDefs detached boolean→string 未命中：${JSON.stringify(framesDetachedType)}`,
  );
  const framesDetachedRequired = diffTsLifecycle(
    framesBase,
    framesBase.replace('"detached?":', '"detached":'),
  );
  assert(
    framesDetachedRequired.length === 1 && framesDetachedRequired[0].after === 'required:boolean',
    `frameDefs detached optional→required 未命中：${JSON.stringify(framesDetachedRequired)}`,
  );
  const framesTextOnly = diffTsLifecycle(
    framesBase,
    framesBase
      .replace('The subagent runs as a detached background job.', 'Rewritten doc text.')
      .replace('Every question of one extension ui.askDialog call.', 'Rewritten doc text.'),
  );
  assert(framesTextOnly.length === 0, 'frameDefs 只改 doc 文案不得报结构变化');
  const framesTimeoutType = diffTsLifecycle(
    framesBase,
    framesBase.replaceAll('"timeout?": "number.integer"', '"timeout?": "string"'),
  );
  assert(
    framesTimeoutType.length === 2 &&
      framesTimeoutType.some((change) => change.path === 'frameDefs.SelectUiRequest.timeout') &&
      framesTimeoutType.some((change) => change.path === 'frameDefs.AskUiRequest.timeout') &&
      framesTimeoutType.every(
        (change) => change.before === 'optional:number.integer' && change.after === 'optional:string',
      ),
    `frameDefs timeout 类型变化未命中：${JSON.stringify(framesTimeoutType)}`,
  );

  // ---- once(() => type(...)) / doc(type, '文案') / .describe 文案 ----
  const onceBase =
    'const getComputerParamsSchema = once(() =>\n' +
    '  type({\n' +
    "    action: \"'run'\",\n" +
    '    "timeout?": type("number").describe("run budget in seconds"),\n' +
    '    "+": "reject",\n' +
    '  })\n' +
    "    .or({ action: \"'call'\", \"timeout?\": type(\"number\").describe(\"run budget in seconds\"), \"+\": \"reject\" })\n" +
    "    .or({ action: \"'capabilities'\", \"+\": \"reject\" }),\n" +
    ');\n';
  const onceTextOnly = diffTsLifecycle(
    onceBase,
    onceBase.replace(/run budget in seconds/g, 'rewritten budget words'),
  );
  assert(onceTextOnly.length === 0, 'once(type)/.describe 只改文案不得报结构变化');
  const onceType = diffTsLifecycle(onceBase, onceBase.replace('type("number")', 'type("string")'));
  assert(
    onceType.length === 1 &&
      onceType[0].path === 'getComputerParamsSchema.action=run.timeout' &&
      onceType[0].before === 'optional:number' &&
      onceType[0].after === 'optional:string',
    `once(type) timeout 类型变化未命中：${JSON.stringify(onceType)}`,
  );
  const onceRemoved = diffTsLifecycle(
    onceBase,
    onceBase.replace(/    "timeout\?"[^\n]*\n/, ''),
  );
  assert(
    onceRemoved.length === 1 &&
      onceRemoved[0].path === 'getComputerParamsSchema.action=run.timeout' &&
      onceRemoved[0].after === '<absent>',
    `once(type) 删除 timeout 未命中：${JSON.stringify(onceRemoved)}`,
  );
  const onceAdded = diffTsLifecycle(
    onceBase,
    onceBase.replace(
      `{ action: "'capabilities'", "+": "reject" }`,
      `{ action: "'capabilities'", "timeout?": type("boolean"), "+": "reject" }`,
    ),
  );
  assert(
    onceAdded.length === 1 &&
      onceAdded[0].path === 'getComputerParamsSchema.action=capabilities.timeout' &&
      onceAdded[0].after === 'optional:boolean',
    `once(type) 新增 timeout 未命中：${JSON.stringify(onceAdded)}`,
  );

  const docWrappedBase =
    'const bashSchema = doc(\n' +
    '  type({\n' +
    '    command: "string",\n' +
    '    "timeout?": type("number").describe("seconds to wait"),\n' +
    '  }),\n' +
    '  "bash tool definition",\n' +
    ');\n';
  const docWrappedTextOnly = diffTsLifecycle(
    docWrappedBase,
    docWrappedBase.replace('seconds to wait', 'rewritten words').replace('bash tool definition', 'rewritten'),
  );
  assert(docWrappedTextOnly.length === 0, 'doc(type)/.describe 只改文案不得报结构变化');
  const docWrappedType = diffTsLifecycle(
    docWrappedBase,
    docWrappedBase.replace('type("number")', 'type("string")'),
  );
  assert(
    docWrappedType.length === 1 &&
      docWrappedType[0].path === 'bashSchema.timeout' &&
      docWrappedType[0].before === 'optional:number' &&
      docWrappedType[0].after === 'optional:string',
    `doc(type) timeout 类型变化未命中：${JSON.stringify(docWrappedType)}`,
  );
  const docWrappedAdded = diffTsLifecycle(
    docWrappedBase,
    docWrappedBase.replace('    command: "string",\n', '    command: "string",\n    "background?": "boolean",\n'),
  );
  assert(
    docWrappedAdded.length === 1 && docWrappedAdded[0].after === 'optional:boolean',
    `doc(type) 新增 background 未命中：${JSON.stringify(docWrappedAdded)}`,
  );

  // 字符串示例 / 注释不参与：数组字面量里的字段示例不是 schema。
  const stringExample = 'const examples = ["detached?: boolean", "timeout?: number"];\n';
  assert(
    diffTsLifecycle(stringExample, stringExample.replace('detached?: boolean', 'detached?: string'))
      .length === 0,
    '字符串示例里的生命周期字段不得当结构变化',
  );

  // 普通运行时对象（函数内 results / 顶层 defaults）不是 schema，不得被强写成 lifecycle。
  const runtimeObjectBefore =
    'function runBash() {\n' +
    '  const details: BashToolDetails = { async: { state: "running", jobId } };\n' +
    '  return details;\n' +
    '}\n' +
    'const defaults = { timeout: 30 };\n';
  const runtimeObjectAfter = runtimeObjectBefore
    .replace('state: "running"', 'state: "done"')
    .replace('timeout: 30', 'timeout: 60');
  assert(
    diffTsLifecycle(runtimeObjectBefore, runtimeObjectAfter).length === 0,
    '运行时结果对象/普通常量里的 lifecycle 字段不得当 schema',
  );

  // 收窄 LIFECYCLE_FIELD_RE（例如只剩 background|async）必须让本段变红。
  for (const name of [
    'background',
    'detached',
    'async',
    'timeout',
    'timeoutMs',
    'detachedAt',
    'run_in_background',
    'waitMsBeforeAsync',
  ]) {
    assert(isLifecycleField(name), `生命周期字段 ${name} 未被识别（LIFECYCLE_FIELD_RE 被收窄）`);
  }
  assert(!isLifecycleField('question'), '非生命周期字段不得误判');

  // ---- JSON Schema 生命周期字段的 $ref：解析目标类型 + 目标内部变化的 fail-closed ----
  const refBase = {
    type: 'object',
    $defs: {
      AskUiRequest: {
        type: 'object',
        required: ['timeout'],
        properties: { timeout: { $ref: '#/$defs/TimeoutMs' } },
      },
      TimeoutMs: { type: 'number' },
    },
  };
  const refTypeChanged = JSON.parse(JSON.stringify(refBase));
  refTypeChanged.$defs.TimeoutMs.type = 'string';
  const refDiff = diffJsonSchema(refBase, refTypeChanged);
  assert(
    refDiff.lifecycleChanges.length === 1 &&
      refDiff.lifecycleChanges[0].path === '$defs.AskUiRequest.properties.timeout' &&
      refDiff.lifecycleChanges[0].before === 'required:ref:#/$defs/TimeoutMs(number)' &&
      refDiff.lifecycleChanges[0].after === 'required:ref:#/$defs/TimeoutMs(string)',
    `$ref 目标类型变化未解析：${JSON.stringify(refDiff.lifecycleChanges)}`,
  );

  const objectRefBase = {
    type: 'object',
    $defs: {
      AskUiRequest: {
        type: 'object',
        required: ['timeout'],
        properties: { timeout: { $ref: '#/$defs/TimeoutPolicy' } },
      },
      TimeoutPolicy: { type: 'object', properties: { value: { type: 'number' } } },
    },
  };
  const objectRefChanged = JSON.parse(JSON.stringify(objectRefBase));
  objectRefChanged.$defs.TimeoutPolicy.properties.value.type = 'string';
  const objectRefDiff = diffJsonSchema(objectRefBase, objectRefChanged);
  assert(objectRefDiff.structural, '$ref 目标内部变化必须判结构变化');
  assert(
    objectRefDiff.lifecycleChanges.length === 0,
    '$ref 目标内部变化不伪造 lifecycle before/after',
  );
  assert(
    objectRefDiff.reviewEvidence.length === 1 &&
      objectRefDiff.reviewEvidence[0].path === '$defs.AskUiRequest.properties.timeout' &&
      objectRefDiff.reviewEvidence[0].reason === 'ref-target-changed',
    `$ref 目标内部变化未留 fail-closed 证据：${JSON.stringify(objectRefDiff.reviewEvidence)}`,
  );
  const objectRefReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'rpc-wire.schema.json',
        kind: 'json',
        status: 'changed',
        oldContent: JSON.stringify(objectRefBase),
        newContent: JSON.stringify(objectRefChanged),
      },
    ],
  });
  assert(
    objectRefReport.structural &&
      objectRefReport.lifecycleChanges.length === 0 &&
      objectRefReport.review.verdict === 'REVIEW' &&
      objectRefReport.review.failClosed === true,
    `$ref 目标变化必须 REVIEW fail-closed：${JSON.stringify(objectRefReport.review)}`,
  );
  const acceptedRefReport = applyStructuralAcceptance(
    objectRefReport,
    'omp TimeoutPolicy.value 由 number 改为 string，属生命周期目标类型内部变化，已逐条核对 select/ask 链路',
  );
  assert(
    acceptedRefReport.review.verdict === 'accepted' &&
      acceptedRefReport.review.failClosed === true &&
      acceptedRefReport.reviewEvidence.length === 1,
    'fail-closed REVIEW 必须可被显式接受且证据不得消失',
  );

  // 相关文件增删：新增/删除文件里的生命周期字段必须进 lifecycleChanges（不得 CLEAR）。
  const addedJsonReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'schema/NewTimeout.json',
        kind: 'json',
        status: 'added',
        newContent: JSON.stringify({ type: 'object', properties: { timeout: { type: 'number' } } }),
      },
    ],
  });
  assert(
    addedJsonReport.lifecycleChanges.length === 1 &&
      addedJsonReport.lifecycleChanges[0].path === 'properties.timeout' &&
      addedJsonReport.lifecycleChanges[0].before === '<absent>' &&
      addedJsonReport.lifecycleChanges[0].after === 'optional:number' &&
      addedJsonReport.review.verdict === 'REVIEW',
    `新增 JSON 文件的生命周期字段未命中：${JSON.stringify(addedJsonReport.lifecycleChanges)}`,
  );
  const addedTextReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'tools/timeout-policy.ts',
        kind: 'text',
        status: 'added',
        newContent: 'export interface TimeoutPolicy {\n  timeout?: number;\n}\n',
      },
    ],
  });
  assert(
    addedTextReport.lifecycleChanges.length === 1 &&
      addedTextReport.lifecycleChanges[0].path === 'TimeoutPolicy.timeout' &&
      addedTextReport.review.verdict === 'REVIEW',
    `新增 TS 文件的生命周期字段未命中：${JSON.stringify(addedTextReport.lifecycleChanges)}`,
  );
  const pathOnlyReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [{ path: 'tools/timeout-policy.ts', kind: 'text', status: 'added' }],
  });
  assert(
    pathOnlyReport.review.verdict === 'REVIEW' && pathOnlyReport.review.failClosed === true,
    '相关文件增删（内容不可读）必须 fail-closed REVIEW',
  );

  // 结构变化 + 抽不出生命周期前后态，但变更行确实改了生命周期字段声明 → REVIEW fail-closed。
  const classBefore = 'export class Runner {\n  timeout?: number;\n}\n';
  const classAfter = classBefore.replace('timeout?: number', 'timeout?: string');
  const failClosedReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'schema/unrelated.json',
        kind: 'json',
        status: 'changed',
        oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
        newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
      },
      {
        path: 'tools/runner.ts',
        kind: 'text',
        status: 'changed',
        oldContent: classBefore,
        newContent: classAfter,
      },
    ],
  });
  assert(failClosedReport.structural, '无关 JSON 类型变化必须判结构变化');
  assert(
    failClosedReport.lifecycleChanges.length === 0,
    '抽取不到前后态时不得伪造 lifecycleChanges',
  );
  assert(
    failClosedReport.review.verdict === 'REVIEW' && failClosedReport.review.failClosed === true,
    '结构变化且变更行含生命周期字段声明时必须 fail-closed REVIEW',
  );

  // 普通无关结构变化不得被强写成 lifecycle（也不得因证据机制误触发 REVIEW）。
  const unrelatedReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'schema/unrelated.json',
        kind: 'json',
        status: 'changed',
        oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
        newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
      },
    ],
  });
  assert(
    unrelatedReport.structural &&
      unrelatedReport.lifecycleChanges.length === 0 &&
      unrelatedReport.review.verdict === 'CLEAR' &&
      unrelatedReport.reviewEvidence.length === 0,
    '普通无关结构变化不得被判成生命周期 REVIEW',
  );
  const stringLineBefore =
    'export const examples = [\n  "timeout?: number",\n];\n/*\ntimeout?: number\n*/\n';
  const stringLineReport = buildProtocolReport({
    engine: 'omp',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'schema/unrelated.json',
        kind: 'json',
        status: 'changed',
        oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
        newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
      },
      {
        path: 'tools/examples.ts',
        kind: 'text',
        status: 'changed',
        oldContent: stringLineBefore,
        newContent: stringLineBefore.replaceAll('timeout?: number', 'timeout?: string'),
      },
    ],
  });
  assert(
    stringLineReport.structural &&
      stringLineReport.lifecycleChanges.length === 0 &&
      stringLineReport.reviewEvidence.length === 0 &&
      stringLineReport.review.verdict === 'CLEAR',
    '字符串示例行不得成为 fail-closed 证据',
  );

  // 真实报告链路：buildProtocolReport 必须消费 lifecycleChanges 并触发 REVIEW。
  const lifecycleFiles = [
    {
      path: 'schema/AskUserQuestion.json',
      kind: 'json',
      status: 'changed',
      oldContent: JSON.stringify(askBase),
      newContent: JSON.stringify(askWithBackground),
    },
    {
      path: 'tools/ask-user-question.ts',
      kind: 'text',
      status: 'changed',
      oldContent: zodAskBase,
      newContent: zodAskBackground,
    },
  ];
  const lifecycleReport = buildProtocolReport({
    engine: 'kimi',
    from: 'v1',
    to: 'v2',
    files: lifecycleFiles,
  });
  assert(lifecycleReport.structural, '生命周期字段变化必须判结构变化');
  assert(lifecycleReport.review.verdict === 'REVIEW', '生命周期字段变化必须触发 REVIEW');
  assert(
    lifecycleReport.lifecycleChanges.length === 2 &&
      lifecycleReport.lifecycleChanges.every((change) => typeof change.file === 'string'),
    `报告生命周变化未按文件聚合：${JSON.stringify(lifecycleReport.lifecycleChanges)}`,
  );
  const typeChangeReport = buildProtocolReport({
    engine: 'kimi',
    from: 'v2',
    to: 'v3',
    files: [
      {
        path: 'schema/AskUserQuestion.json',
        kind: 'json',
        status: 'changed',
        oldContent: JSON.stringify(askWithBackground),
        newContent: JSON.stringify(backgroundString),
      },
    ],
  });
  assert(typeChangeReport.review.verdict === 'REVIEW', 'boolean→string 类型变化必须触发 REVIEW');
  assert(
    typeChangeReport.lifecycleChanges.length === 1 &&
      typeChangeReport.lifecycleChanges[0].before === 'optional:boolean' &&
      typeChangeReport.lifecycleChanges[0].after === 'optional:string',
    'boolean→string 类型变化必须以 before/after 显式输出',
  );
  const acceptedReport = applyStructuralAcceptance(
    lifecycleReport,
    'kimi AskUserQuestion.background 新增可选布尔字段，属上游后台提问能力扩展，已逐条核对 K6 延迟作答路径',
  );
  assert(acceptedReport.review.verdict === 'accepted', '--accept-structural-change 必须把 REVIEW 标为 accepted');
  assert(
    acceptedReport.review.reason.includes('AskUserQuestion.background'),
    '接受理由必须留痕',
  );
  assert(
    acceptedReport.lifecycleChanges.length === 2 &&
      acceptedReport.lifecycleChanges.some(
        (change) => change.after === 'optional:boolean' && change.path.endsWith('.background'),
      ),
    '接受审阅不得让差异消失',
  );
  assertThrowsWith(
    () => applyStructuralAcceptance({ ...lifecycleReport, review: { triggered: false, verdict: 'CLEAR' } }, 'kimi AskUserQuestion.background 已审阅'),
    '没有待接受',
    '无变化时接受审阅反例',
  );
  assertThrowsWith(
    () => applyStructuralAcceptance(buildProtocolReport({ engine: 'kimi', from: 'v1', to: 'v2', files: lifecycleFiles }), 'ok'),
    '过短或为空洞套话',
    '空洞接受理由反例',
  );
  const textOnlyReport = buildProtocolReport({
    engine: 'kimi',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'tools/ask-user-question.ts',
        kind: 'text',
        status: 'changed',
        oldContent: zodAskBackground,
        newContent: zodAskBackground.replace('do not poll with TaskOutput', 'never poll with TaskOutput'),
      },
    ],
  });
  assert(!textOnlyReport.structural, 'Zod 只改文案不得判结构变化');
  assert(textOnlyReport.review.verdict === 'CLEAR', '只改文案不得触发 REVIEW');

  // 根目录纪律：新增文件必须自动进入 diff，不得退化成单文件清单。
  assert(
    ENGINE_PROTOCOL_ROOTS.kimi.roots.includes('packages/agent-core-v2/src/agent/tools'),
    'kimi 未纳入内置交互工具 Schema 根',
  );
  assert(
    ENGINE_PROTOCOL_ROOTS.omp.roots.includes('packages/coding-agent/src/tools'),
    'omp 未纳入真实 tools 根',
  );
  assert(
    ENGINE_PROTOCOL_ROOTS.codex.roots.includes('codex-rs/app-server-protocol/schema/typescript') &&
      ENGINE_PROTOCOL_ROOTS.codex.roots.includes('codex-rs/app-server-protocol/src/protocol') &&
      ENGINE_PROTOCOL_ROOTS.codex.roots.includes('codex-rs/features/src'),
    'codex 未纳入 TypeScript schema、protocol 源码与 features 源码根',
  );
  // ---- Rust #[experimental("...")] 与 FeatureSpec 提取正反例 ----
  const rustProtoBefore =
    'macro_rules! exp { (#[experimental($reason:expr)] => $w:literal) => {}; }\n' +
    "fn lifetime<'a>(s: &'a str) -> &'a str { s }\n" +
    '// #[experimental("comment/ignored")]\n' +
    '#[experimental("thread/settings/update")]\n' +
    '#[experimental("turn/settings/update")]\n' +
    'enum Req {}\n';
  const rustProtoAfter = rustProtoBefore
    .replace('#[experimental("turn/settings/update")]\n', '')
    .concat('#[experimental("thread/queue/add")]\n');
  const expDiff = diffRustExperimental(rustProtoBefore, rustProtoAfter);
  assert(
    expDiff.added.length === 1 &&
      expDiff.added[0] === 'thread/queue/add' &&
      expDiff.removed.length === 1 &&
      expDiff.removed[0] === 'turn/settings/update',
    `Rust #[experimental] 差异提取不符：${JSON.stringify(expDiff)}`,
  );
  const rustFeatBefore =
    'const FEATURES: &[FeatureSpec] = &[\n' +
    '    FeatureSpec {\n' +
    '        id: Feature::StepModelSwitching,\n' +
    '        key: "step_model_switching",\n' +
    '        stage: Stage::UnderDevelopment,\n' +
    '        default_enabled: false,\n' +
    '    },\n' +
    '    FeatureSpec {\n' +
    '        id: Feature::MultiLine,\n' +
    '        key: "multi_line_exp",\n' +
    '        stage: Stage::Experimental {\n' +
    '            name: "Multi line {brace}",\n' +
    '        },\n' +
    '        default_enabled: false,\n' +
    '    },\n' +
    '];\n';
  const rustFeatAfter = rustFeatBefore
    .replace('stage: Stage::UnderDevelopment,\n        default_enabled: false,', 'stage: Stage::Stable,\n        default_enabled: true,');
  const featDiff = diffRustFeatureSpecs(rustFeatBefore, rustFeatAfter);
  assert(
    featDiff.length === 1 &&
      featDiff[0].key === 'step_model_switching' &&
      featDiff[0].before === 'under-development(false)' &&
      featDiff[0].after === 'stable(true)' &&
      featDiff[0].promoted === true,
    `Rust FeatureSpec 差异提取不符：${JSON.stringify(featDiff)}`,
  );
  const rustReport = buildProtocolReport({
    engine: 'codex',
    from: 'rust-v0.177.4',
    to: 'rust-v0.180.0',
    files: [
      {
        path: 'codex-rs/app-server-protocol/src/protocol/common.rs',
        kind: 'rust',
        status: 'changed',
        oldContent: rustProtoBefore,
        newContent: rustProtoAfter,
      },
      {
        path: 'codex-rs/features/src/lib.rs',
        kind: 'rust',
        status: 'changed',
        oldContent: rustFeatBefore,
        newContent: rustFeatAfter,
      },
    ],
  });
  assert(
    rustReport.structural === true &&
      rustReport.experimentalChanges.length === 2 &&
      rustReport.featureFlagChanges.length === 1 &&
      rustReport.lifecycleChanges.length === 0,
    `Rust 协议报告聚合不符：${JSON.stringify({ s: rustReport.structural, e: rustReport.experimentalChanges, f: rustReport.featureFlagChanges, l: rustReport.lifecycleChanges })}`,
  );
  // 仅新增 UnderDevelopment(false) 特性开关且无 experimental 变更时，不得误标 structural=true。
  const underDevOnlyReport = buildProtocolReport({
    engine: 'codex',
    from: 'v1',
    to: 'v2',
    files: [
      {
        path: 'codex-rs/features/src/lib.rs',
        kind: 'rust',
        status: 'changed',
        oldContent: 'const F: &[FeatureSpec] = &[];\n',
        newContent:
          'const F: &[FeatureSpec] = &[FeatureSpec { id: Feature::X, key: "wip_flag", stage: Stage::UnderDevelopment, default_enabled: false }];\n',
      },
    ],
  });
  assert(
    underDevOnlyReport.structural === false && underDevOnlyReport.featureFlagChanges.length === 1,
    '仅新增 UnderDevelopment(false) 特性开关应记录在 featureFlagChanges 但不误报 structural=true',
  );
  for (const [engine, declaration] of Object.entries(ENGINE_PROTOCOL_ROOTS)) {
    for (const root of declaration.roots) {
      assert(
        !/\.(?:ts|tsx|js|json|md)$/i.test(root),
        `${engine} 的协议产物根不得是单文件：${root}`,
      );
    }
  }

  // 真实 collect：临时 git 仓两个 ref，只声明根也能自动收集新增/变化文件。
  const collectRoot = mkdtempSync(join(tmpdir(), 'protocol-diff-selftest-'));
  try {
    const gitRun = (args) =>
      execFileSync(
        'git',
        ['-C', collectRoot, '-c', 'user.name=protocol-diff-selftest', '-c', 'user.email=selftest@example.invalid', ...args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    execFileSync('git', ['-C', collectRoot, 'init', '-q'], { stdio: 'ignore' });
    mkdirSync(join(collectRoot, 'tools'), { recursive: true });
    writeFileSync(join(collectRoot, 'tools', 'ask-user-question.ts'), zodAskBase);
    writeFileSync(join(collectRoot, 'outside.ts'), 'const outside = 1;\n');
    gitRun(['add', '-A']);
    gitRun(['commit', '-q', '-m', 'before']);
    writeFileSync(join(collectRoot, 'tools', 'ask-user-question.ts'), zodAskBackground);
    writeFileSync(join(collectRoot, 'outside.ts'), 'const outside = 2;\n');
    gitRun(['add', '-A']);
    gitRun(['commit', '-q', '-m', 'after']);
    const collected = collectProtocolFiles({
      repo: collectRoot,
      from: 'HEAD~1',
      to: 'HEAD',
      roots: ['tools'],
    });
    assert(
      collected.length === 1 && collected[0].path === 'tools/ask-user-question.ts',
      `真实 collect 应只收根内文件：${JSON.stringify(collected.map((file) => file.path))}`,
    );
    const collectedReport = buildProtocolReport({
      engine: 'kimi',
      from: 'HEAD~1',
      to: 'HEAD',
      files: collected,
    });
    assert(collectedReport.review.verdict === 'REVIEW', '真实 collect 链路必须触发 REVIEW');
    assert(
      collectedReport.lifecycleChanges.length === 1 &&
        collectedReport.lifecycleChanges[0].file === 'tools/ask-user-question.ts' &&
        collectedReport.lifecycleChanges[0].after === 'optional:boolean',
      `真实 collect 的 lifecycleChanges 不符：${JSON.stringify(collectedReport.lifecycleChanges)}`,
    );
  } finally {
    rmSync(collectRoot, { recursive: true, force: true });
  }

  assert(diffTextBlob('a\nb', 'a\nb').identical, '相同文本必须 identical');
  assert(diffTextBlob('a\nb', 'a\nc').changedLines === 1, '变更行数必须是 1');

  const report = buildProtocolReport({
    engine: 'omp',
    from: 'a',
    to: 'b',
    files: [{ path: 'x.json', kind: 'json', status: 'changed', oldContent: JSON.stringify(base), newContent: JSON.stringify(textOnly) }],
  });
  assert(report.notSufficient === true, '报告必须自带 notSufficient:true');
  assert(report.counterexample.includes('AskUiRequest'), '报告必须带 AskUiRequest 反例指针');

  const unsupported = buildProtocolReport({
    engine: 'dsh',
    from: 'a',
    to: 'b',
    files: [],
    unsupported: '本机无上游协议产物树',
  });
  assert(unsupported.supported === false, 'unsupported 必须显式');
  assert(unsupported.notSufficient === true, 'unsupported 也不得冒充充分证据');

  const tiersSource = readFileSync(join(ROOT, 'src', 'shared', 'engineTiers.ts'), 'utf8');
  const knownEngines = parseEngineTiersFromSource(tiersSource);
  assert(knownEngines.length === 9, `期望 9 引擎，实际解析出 ${knownEngines.length}`);
  assertFullEngineCoverage(ENGINE_PROTOCOL_ROOTS, UNSUPPORTED_PROTOCOL_ENGINES, knownEngines);

  // 反例自检：漏报任意引擎（例如 pi）或重复申报（supported ∩ unsupported 非空）必须抛错。
  const missingPi = { ...UNSUPPORTED_PROTOCOL_ENGINES };
  delete missingPi.pi;
  assertThrowsWith(
    () => assertFullEngineCoverage(ENGINE_PROTOCOL_ROOTS, missingPi, knownEngines),
    'pi',
    '漏声明引擎反例',
  );
  assertThrowsWith(
    () =>
      assertFullEngineCoverage(
        ENGINE_PROTOCOL_ROOTS,
        { ...UNSUPPORTED_PROTOCOL_ENGINES, kimi: '重复声明' },
        knownEngines,
      ),
    'kimi',
    '重复声明引擎反例',
  );
  return true;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-protocol-diff: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      runSelftest();
      console.log('engine-protocol-diff: selftest 通过');
      process.exit(0);
    } catch (err) {
      console.error(`engine-protocol-diff: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (args.help || !args.engine || !args.from || !args.to) {
    console.log(
      '用法：node scripts/engine-protocol-diff.mjs --engine <engine> --from <ref> --to <ref> [--engines-root ../engines] [--json]\n' +
        '       [--accept-structural-change "<机制理由>"]\n' +
        '  --selftest  反例自检（不需要上游仓）',
    );
    process.exit(args.help ? 0 : 2);
  }
  const declaration = ENGINE_PROTOCOL_ROOTS[args.engine];
  if (declaration === undefined) {
    const reason =
      UNSUPPORTED_PROTOCOL_ENGINES[args.engine] ?? `引擎 ${args.engine} 未声明协议产物根`;
    console.error(`engine-protocol-diff: unsupported（${args.engine}）：${reason}`);
    process.exit(3);
  }
  const repo = resolve(args.enginesRoot, declaration.repo);
  if (!existsSync(join(repo, '.git'))) {
    console.error(
      `engine-protocol-diff: unsupported（${args.engine}）：协议产物根不存在（${repo}）。` +
        '不会把「读不到上游」伪装成「无变化」。',
    );
    process.exit(3);
  }
  let from;
  let to;
  try {
    from = git(repo, ['rev-parse', '--verify', `${args.from}^{commit}`]).trim();
    to = git(repo, ['rev-parse', '--verify', `${args.to}^{commit}`]).trim();
  } catch {
    console.error(
      `engine-protocol-diff: unsupported（${args.engine}）：ref 不存在（${args.from} / ${args.to}）`,
    );
    process.exit(3);
  }
  let files;
  try {
    files = collectProtocolFiles({ repo, from, to, roots: declaration.roots });
  } catch (err) {
    console.error(`engine-protocol-diff: 读取协议产物失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(3);
  }
  const report = buildProtocolReport({ engine: args.engine, from: args.from, to: args.to, files });
  let acceptanceError;
  if (args.acceptStructuralChange !== undefined) {
    try {
      applyStructuralAcceptance(report, args.acceptStructuralChange);
    } catch (err) {
      acceptanceError = err;
    }
  }
  console.log(args.json ? JSON.stringify({ ...report, resolved: { from, to } }, null, 2) : formatMarkdown(report));
  if (acceptanceError !== undefined) {
    console.error(`engine-protocol-diff: ${acceptanceError instanceof Error ? acceptanceError.message : String(acceptanceError)}`);
    process.exitCode = 2;
    return;
  }
  if (report.review?.verdict === 'REVIEW') {
    const evidence = report.reviewEvidence?.length ?? 0;
    console.error(
      `engine-protocol-diff: STRUCTURAL REVIEW（${report.lifecycleChanges.length} 处生命周期字段变化` +
        `${evidence > 0 ? `；${evidence} 条 fail-closed 证据` : ''}）；` +
        '审阅后如可接受，用 --accept-structural-change "<机制理由>" 留痕（差异不会因此消失）。',
    );
    process.exitCode = 1;
  }
}

function formatMarkdown(report) {
  if (report.supported === false) {
    return [`# 协议产物 diff（${report.engine} ${report.from} → ${report.to}）`, '', `- 不支持：${report.unsupported}`].join('\n');
  }
  const lines = [
    `# 协议产物 diff（${report.engine} ${report.from} → ${report.to}）`,
    '',
    `- 结构变化：${report.structural ? '有' : '无'}`,
    `- 文件：新增 ${report.files.added} / 删除 ${report.files.removed} / 变化 ${report.files.changed} / 相同 ${report.files.same}`,
    `- $defs：+${report.schemaDelta.defsAdded} / -${report.schemaDelta.defsRemoved}`,
    `- required 删除：${report.schemaDelta.requiredRemoved.length}；属性删除：${report.schemaDelta.propertiesRemoved.length}`,
  ];
  const changes = report.lifecycleChanges ?? [];
  const expChanges = report.experimentalChanges ?? [];
  const featChanges = report.featureFlagChanges ?? [];
  const evidence = report.reviewEvidence ?? [];
  if (changes.length > 0) {
    lines.push('', `## 生命周期字段变化（${changes.length}）`);
    for (const change of changes) {
      lines.push(`- \`${change.file}:${change.path}\` ${change.before} → ${change.after}`);
    }
  }
  if (expChanges.length > 0) {
    lines.push('', `## 实验性协议面变化（#[experimental]，${expChanges.length}）`);
    for (const change of expChanges) {
      lines.push(`- \`${change.symbol}\`（${change.status}，${change.file}）`);
    }
  }
  if (featChanges.length > 0) {
    const sortedFeat = [...featChanges].sort((a, b) => Number(b.promoted) - Number(a.promoted));
    lines.push('', `## 特性开关变化（FeatureSpec，${featChanges.length}）`);
    for (const change of sortedFeat) {
      const badge = change.promoted ? '★ [promoted] ' : '';
      lines.push(`- ${badge}\`${change.key}\`：${change.before} → ${change.after}（${change.status}，${change.file}）`);
    }
  }
  if (evidence.length > 0) {
    lines.push('', `## Fail-closed 审阅证据（${evidence.length}）`);
    for (const item of evidence) {
      const range =
        item.before === undefined ? '' : `（${item.before} → ${item.after}）`;
      lines.push(`- \`${item.file}:${item.path}\` ${item.reason}${range}`);
    }
  }
  if (changes.length > 0 || evidence.length > 0) {
    lines.push(
      '',
      report.review?.verdict === 'accepted'
        ? `- 审阅：accepted（${report.review.reason}）`
        : '- 审阅：REVIEW（未接受；差异保留，需人工判断是否可接受）',
    );
  }
  lines.push('', `> notSufficient:true —— ${report.counterexample}`);
  for (const blob of report.blobs.filter((item) => item.status !== 'same')) {
    const lifecycle =
      blob.lifecycleChangeCount > 0 ? `；生命周期字段变化 ${blob.lifecycleChangeCount}` : '';
    lines.push(
      `- \`${blob.path}\` ${blob.status}${blob.changedLines === undefined ? '' : ` (${blob.changedLines} 行)`}${lifecycle}`,
    );
  }
  return lines.join('\n');
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
