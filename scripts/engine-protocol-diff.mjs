#!/usr/bin/env node
/**
 * engine-protocol-diff — 用**上游自己生成的协议产物**回答「这次差异是不是版本导致的」。
 *
 * 三层真值里的因果层：零方差、可评审、覆盖没有 recorder 的引擎。
 *   · JSON schema：只 diff 结构（`$defs` / `required` / `properties` / 类型），
 *     **忽略** `description` / `title` / `examples` 等文本；
 *   · TS：只报「blob 是否逐字节相同 + 变更行数」，不做语义推断。
 *
 * 铁律（spec S1）：本报告**不能单独证明无影响**。`notSufficient:true` 与
 * `AskUiRequest` 反例是硬约束 —— omp 18.18.6 的 schema 里 `AskUiRequest` 仍在，
 * 但运行期 `ask` 已改走 `select`；schema 平 ≠ 用户不可见。
 *
 * 用法：
 *   node scripts/engine-protocol-diff.mjs --engine kimi \
 *     --from @moonshot-ai/kimi-code@2.5.0 --to @moonshot-ai/kimi-code@2.5.2
 *   node scripts/engine-protocol-diff.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export { classifyCausality } from './engine-wire-diff.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 只声明**根**，不手抄文件清单：上游新增/删除文件自动进入 diff。 */
export const ENGINE_PROTOCOL_ROOTS = {
  kimi: {
    repo: 'kimi-code',
    roots: [
      'packages/kap-server/src/protocol',
      'packages/transcript/src/contract',
      'packages/transcript/src/ops',
    ],
  },
  omp: {
    repo: 'oh-my-pi',
    roots: ['packages/coding-agent/src/modes/rpc/wire'],
  },
  codex: {
    repo: 'codex',
    roots: ['codex-rs/app-server-protocol/schema/json'],
  },
};

/** 诚实缺席：本机无上游协议产物或产物不是生成物（与 ENGINE_PROTOCOL_ROOTS 共同覆盖全部 9 个引擎）。 */
export const UNSUPPORTED_PROTOCOL_ENGINES = {
  opencode: '上游协议产物不是生成物（手写 SDK 类型），不能做确定性结构 diff',
  pi: '本机无上游协议产物树',
  dsh: '本机无上游协议产物树',
  claude: '上游协议无确定性生成 Schema 产物树（Claude Code CLI / SDK 手写契约）',
  antigravity: '本机无上游协议产物树（闭源语言服务器通道）',
  qoder: '本机无上游协议产物树（闭源 CLI 通道）',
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
  const structural =
    delta.defsAdded.length > 0 ||
    delta.defsRemoved.length > 0 ||
    delta.requiredAdded.length > 0 ||
    delta.requiredRemoved.length > 0 ||
    delta.propertiesAdded.length > 0 ||
    delta.propertiesRemoved.length > 0 ||
    delta.typeChanged.length > 0 ||
    delta.otherAdded.length > 0 ||
    delta.otherRemoved.length > 0;
  return { structural, schemaDelta, changed: structural };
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

/**
 * 汇总一次协议产物比对。`files` 的每项：
 * `{path, kind:'json'|'text'|'binary', status:'added'|'removed'|'changed'|'same',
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
  let structural = false;
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    counts[file.status] += 1;
    if (file.status === 'added' || file.status === 'removed') {
      structural = true;
      blobs.push({ path: file.path, status: file.status, identical: false });
      continue;
    }
    if (file.status === 'same') {
      blobs.push({ path: file.path, status: 'same', identical: true, changedLines: 0 });
      continue;
    }
    if (file.kind === 'json') {
      let before;
      let after;
      try {
        before = JSON.parse(file.oldContent ?? '');
        after = JSON.parse(file.newContent ?? '');
      } catch (err) {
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
      });
      continue;
    }
    const textDiff = diffTextBlob(file.oldContent ?? '', file.newContent ?? '');
    blobs.push({
      path: file.path,
      status: 'changed',
      kind: file.kind,
      identical: textDiff.identical,
      changedLines: textDiff.changedLines,
    });
    // TS 文本变化不算结构（只报 blob 相同性 + 行数）；是否影响语义交给运行层。
  }
  return {
    engine,
    from,
    to,
    supported: true,
    structural,
    schemaDelta,
    blobs,
    files: counts,
    notSufficient: true,
    counterexample: ASK_UI_REQUEST_COUNTEREXAMPLE,
  };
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

function isJsonPath(path) {
  return path.endsWith('.json');
}

/** 采集一次 ref→ref 的协议产物比对（只读 git）。 */
export function collectProtocolFiles({ repo, from, to, roots }) {
  const before = listFilesAt(repo, from, roots);
  const after = listFilesAt(repo, to, roots);
  const files = [];
  const paths = new Set([...before, ...after]);
  for (const path of [...paths].sort()) {
    if (!before.has(path)) {
      files.push({ path, kind: isJsonPath(path) ? 'json' : 'text', status: 'added' });
      continue;
    }
    if (!after.has(path)) {
      files.push({ path, kind: isJsonPath(path) ? 'json' : 'text', status: 'removed' });
      continue;
    }
    const oldContent = readBlob(repo, from, path);
    const newContent = readBlob(repo, to, path);
    files.push({
      path,
      kind: isJsonPath(path) ? 'json' : 'text',
      status: oldContent === newContent ? 'same' : 'changed',
      oldContent,
      newContent,
    });
  }
  return files;
}

export function parseArgs(argv) {
  const args = { json: false, selftest: false, engine: undefined, from: undefined, to: undefined, enginesRoot: '../engines' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--json') args.json = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--engine' || flag === '--from' || flag === '--to' || flag === '--engines-root') {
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

  // 反例自检：漏报任意引擎（例如 qoder）或重复申报（supported ∩ unsupported 非空）必须抛错。
  const missingQoder = { ...UNSUPPORTED_PROTOCOL_ENGINES };
  delete missingQoder.qoder;
  assertThrowsWith(
    () => assertFullEngineCoverage(ENGINE_PROTOCOL_ROOTS, missingQoder, knownEngines),
    'qoder',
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
  console.log(args.json ? JSON.stringify({ ...report, resolved: { from, to } }, null, 2) : formatMarkdown(report));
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
    '',
    `> notSufficient:true —— ${report.counterexample}`,
  ];
  for (const blob of report.blobs.filter((item) => item.status !== 'same')) {
    lines.push(`- \`${blob.path}\` ${blob.status}${blob.changedLines === undefined ? '' : ` (${blob.changedLines} 行)`}`);
  }
  return lines.join('\n');
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
