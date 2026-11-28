#!/usr/bin/env node
/**
 * engine-wire-diff — 两份引擎 wire 录制的**结构**差异报告（升级前先看变了什么）。
 *
 * 结构差（会让适配器静默丢字段）与值差（脱敏占位符/计数/id 变化）分开统计：
 * 结构差逐路径列出；值差只计数，不铺满报告。typed-dispatch 帧
 * （`extension_ui_request` 等）把 `method` 并入 label，`ask`→`select` 这类派发
 * 语义变化收成 1 条 label 差，而不是十几条路径差。
 *
 * 输入：`wire.jsonl` 或其所在目录（旧/新各一份）。
 * 输出：Markdown 报告（默认）或 `--json`；`--fail-on-verdict` 只在判定
 * `BLOCKING`（结构破坏）时退出码 1，`REVIEW` / `CLEAN` 退出 0。
 *
 * 用法：
 *   node scripts/engine-wire-diff.mjs --old test/snapshots/kimi/basic-turn --new /tmp/new
 *   node scripts/engine-wire-diff.mjs --old old/wire.jsonl --new new/wire.jsonl --json
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SCRIPT = basename(new URL(import.meta.url).pathname);

function resolveWire(input) {
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`路径不存在：${input}`);
  return statSync(path).isDirectory() ? join(path, 'wire.jsonl') : path;
}

/** 录制行 → 可分析的帧。跳过注释/空行/坏行（坏行单独计数，不让报告静默）。 */
export function readWireFrames(file) {
  const raw = readFileSync(file, 'utf8');
  const frames = [];
  let skipped = 0;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('//')) continue;
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      skipped += 1;
      continue;
    }
    const value = record.payload ?? record.frame ?? record.value ?? record;
    frames.push({
      direction: String(record.direction ?? 'unknown'),
      channel: String(record.channel ?? 'unknown'),
      label: frameLabel(record, value),
      value,
    });
  }
  return { frames, skipped };
}

/** typed-dispatch 帧：`type` 只是信封，真正的语义在 `method`（omp `extension_ui_request` 等）。 */
const TYPED_DISPATCH_TYPES = new Set(['extension_ui_request', 'extension_ui_response']);

/** 动态位（本地端口）必须归一：每次起服务的端口都不同，否则同版本重录会被判成结构化差异。 */
function normalizeDynamic(text) {
  return String(text)
    .replace(/((?:127\.0\.0\.1|localhost|\[::1\]|::1)):\d{2,5}/g, '$1:<port>')
    .replace(/session[/_-]?id=[^&]*/gi, 'session_id=<id>')
    // 会话/消息 id 每次录制都不同（opencode 的 `/api/session/<id>/...` 尤其明显），
    // 必须归一，否则「同版本重录」永远被判成结构化差异。
    .replace(/\/api\/session\/[^/?#]+/g, '/api/session/<session>')
    // 提问答案的 key 是每次交互生成的 `<q:hash>`：必须归一，否则同版本重录会把
    // `answers` 的动态键当成结构增删（实测 question run1/run3 structural=6）。
    .replace(/<q:[0-9a-f]+>/gi, '<q:id>')
    .replace(/\b(?:ses|msg|call|evt|run|child)_[A-Za-z0-9]{4,}\b/g, '<id>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
}

/** HTTP 帧的路径：`path` 字段优先；opencode 一类只给 `url` 的记录要从中取 pathname。 */
function httpPath(value) {
  const explicit = value?.path;
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  const url = value?.url;
  if (typeof url === 'string' && url !== '') {
    try {
      return new URL(url).pathname || '/';
    } catch {
      return url;
    }
  }
  return '?';
}

function frameLabel(record, value) {
  if (record.channel === 'http') {
    const method = String(record.method ?? value?.method ?? '?');
    return `${record.direction ?? '?'}:http:${method} ${normalizeDynamic(httpPath(value))}`;
  }
  const type =
    (typeof value?.type === 'string' && value.type) ||
    (typeof value?.method === 'string' && value.method) ||
    (typeof value?.event === 'string' && value.event) ||
    '?';
  const method =
    TYPED_DISPATCH_TYPES.has(type) && typeof value?.method === 'string' ? `#${value.method}` : '';
  return `${record.direction ?? '?'}:${record.channel ?? '?'}:${type}${method}`;
}

function shapeOf(value, seen = new Set()) {
  if (value === null) return { kind: 'null' };
  if (Array.isArray(value)) {
    if (seen.has(value)) return { kind: 'unknown' };
    const nextSeen = new Set(seen).add(value);
    const items = new Map();
    for (const item of value) {
      const shape = shapeOf(item, nextSeen);
      mergeShape(items, '[]', shape);
    }
    return { kind: 'array', items };
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return { kind: 'unknown' };
    const nextSeen = new Set(seen).add(value);
    const fields = new Map();
    for (const [key, child] of Object.entries(value)) {
      fields.set(key, shapeOf(child, nextSeen));
    }
    return { kind: 'object', fields };
  }
  return { kind: typeof value };
}

function mergeShape(map, key, shape) {
  const previous = map.get(key);
  if (previous === undefined) {
    map.set(key, shape);
    return;
  }
  if (previous.kind !== shape.kind) {
    map.set(key, { kind: 'mixed' });
    return;
  }
  if (shape.kind === 'object') {
    for (const [childKey, child] of shape.fields) mergeShape(previous.fields, childKey, child);
  } else if (shape.kind === 'array') {
    for (const [childKey, child] of shape.items) mergeShape(previous.items, childKey, child);
  }
}

/** 每个 label 的字段路径集合：`$.payload.ops[].toolCallId`。 */
function flatten(shape, path, out) {
  const entry = out.get(path) ?? new Set();
  entry.add(shape.kind);
  out.set(path, entry);
  if (shape.kind === 'object') {
    for (const [key, child] of shape.fields) flatten(child, `${path}.${normalizeDynamic(key)}`, out);
  } else if (shape.kind === 'array') {
    for (const [key, child] of shape.items) flatten(child, `${path}[]${key === '[]' ? '' : `.${key}`}`, out);
  }
}

export function buildStructure(frames) {
  const byLabel = new Map();
  for (const frame of frames) {
    const paths = byLabel.get(frame.label) ?? new Map();
    const root = shapeOf(frame.value);
    const flat = new Map();
    flatten(root, '$', flat);
    for (const [path, kinds] of flat) {
      const existing = paths.get(path) ?? new Set();
      for (const kind of kinds) existing.add(kind);
      paths.set(path, existing);
    }
    byLabel.set(frame.label, paths);
  }
  return byLabel;
}

/** `in:rpc:extension_ui_request#ask` → `in:rpc:extension_ui_request`；无 `#` 返回 undefined。 */
function labelBase(label) {
  const index = label.indexOf('#');
  return index < 0 ? undefined : label.slice(0, index);
}

/**
 * typed-dispatch 的 method 变化收成 1 条 label 差：同一信封下 `#ask` → `#select`
 * 若走逐路径增删，会把一次「派发语义变了」放大成十几条路径差，把最高危破坏埋进噪音。
 * 只配对「两侧各恰好一个同信封 label」的情况，多义时不猜（保持原有逐路径报告）。
 */
function pairLabelChanges(oldStructure, newStructure) {
  const collect = (structure, other) => {
    const byBase = new Map();
    for (const label of structure.keys()) {
      if (other.has(label)) continue;
      const base = labelBase(label);
      if (base === undefined) continue;
      const list = byBase.get(base) ?? [];
      list.push(label);
      byBase.set(base, list);
    }
    return byBase;
  };
  const oldOnly = collect(oldStructure, newStructure);
  const newOnly = collect(newStructure, oldStructure);
  const pairs = [];
  const pairedOld = new Set();
  const pairedNew = new Set();
  for (const [base, olds] of oldOnly) {
    const news = newOnly.get(base);
    if (olds.length !== 1 || news?.length !== 1) continue;
    pairs.push({ from: olds[0], to: news[0] });
    pairedOld.add(olds[0]);
    pairedNew.add(news[0]);
  }
  return { pairs, pairedOld, pairedNew };
}

export function diffStructures(oldStructure, newStructure) {
  const { pairs, pairedOld, pairedNew } = pairLabelChanges(oldStructure, newStructure);
  const frames = [];
  for (const { from, to } of pairs) {
    frames.push({
      label: to,
      labelFrom: from,
      changes: [{ change: 'label-changed', path: '$', before: from, after: to }],
    });
  }
  const labels = new Set([
    ...[...oldStructure.keys()].filter((label) => !pairedOld.has(label)),
    ...[...newStructure.keys()].filter((label) => !pairedNew.has(label)),
  ]);
  for (const label of [...labels].sort()) {
    const before = oldStructure.get(label) ?? new Map();
    const after = newStructure.get(label) ?? new Map();
    const changes = [];
    const removed = [];
    for (const [path, kinds] of before) {
      const next = after.get(path);
      if (next === undefined) {
        removed.push(path);
        changes.push({ change: 'removed', path, before: [...kinds].sort().join('|'), after: '' });
      } else if ([...kinds].sort().join('|') !== [...next].sort().join('|')) {
        changes.push({
          change: 'type-changed',
          path,
          before: [...kinds].sort().join('|'),
          after: [...next].sort().join('|'),
        });
      }
    }
    const added = [];
    for (const [path, kinds] of after) {
      if (before.has(path)) continue;
      added.push(path);
      changes.push({ change: 'added', path, before: '', after: [...kinds].sort().join('|') });
    }
    // 同一叶子名在一侧消失、另一侧出现 → 疑似搬家；**只提示，不判定**，
    // 且一对一消费（同一个 removed 只能给一个 added 打标）：多对一会把
    // 「同名字段删掉、在 N 处新增」误报成 0 结构变化。
    const unconsumed = new Set(removed);
    for (const path of added) {
      const leaf = path.split('.').pop();
      const candidate = [...unconsumed].find((oldPath) => oldPath.split('.').pop() === leaf);
      if (candidate === undefined) continue;
      const change = changes.find((item) => item.path === path && item.change === 'added');
      if (change !== undefined) change.movedFrom = candidate;
      unconsumed.delete(candidate);
    }
    if (changes.length > 0) frames.push({ label, changes });
  }
  frames.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return frames;
}

/**
 * 结构变化计数：增删字段、类型变化、typed-dispatch method 变化。
 *
 * `movedFrom` 只是**提示**（同一叶子名换层），绝不从 structural 里抵扣：
 * 搬家同样是适配器要改的破坏性变化，且「同名字段」无法证明两侧路径/类型等价
 * （实测反例：`$.payload.id` 删除 + `$.meta.id` 新增会被抵扣成 structural=0）。
 */
function countStructural(frame) {
  let structural = 0;
  for (const change of frame.changes) {
    if (
      change.change === 'type-changed' ||
      change.change === 'label-changed' ||
      change.change === 'added' ||
      change.change === 'removed'
    ) {
      structural += 1;
    }
  }
  return structural;
}

export function summarize(diff, valueOnly = 0) {
  const summary = {
    added: 0,
    removed: 0,
    'type-changed': 0,
    moved: 0,
    frames: diff.length,
    structural: 0,
    'value-only': valueOnly,
    'label-changed': 0,
  };
  for (const frame of diff) {
    for (const change of frame.changes) {
      if (change.change === 'label-changed') {
        summary['label-changed'] += 1;
        continue;
      }
      summary[change.change] += 1;
      if (change.movedFrom !== undefined) summary.moved += 1;
    }
    summary.structural += countStructural(frame);
  }
  return summary;
}

const SCALAR_KINDS = new Set(['string', 'number', 'boolean', 'null']);

function isScalarPath(kinds) {
  return [...kinds].every((kind) => SCALAR_KINDS.has(kind));
}

function sameKinds(left, right) {
  return [...left].sort().join('|') === [...right].sort().join('|');
}

function collectScalarValues(value, path, out, seen) {
  if (value === null) return;
  if (Array.isArray(value)) {
    if (seen.has(value)) return;
    const nextSeen = new Set(seen).add(value);
    for (const item of value) collectScalarValues(item, `${path}[]`, out, nextSeen);
    return;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return;
    const nextSeen = new Set(seen).add(value);
    for (const [key, child] of Object.entries(value)) {
      collectScalarValues(child, `${path}.${normalizeDynamic(key)}`, out, nextSeen);
    }
    return;
  }
  const bucket = out.get(path) ?? [];
  bucket.push(JSON.stringify(value));
  out.set(path, bucket);
}

/**
 * 每个 label 的标量叶子**有序值序列**（逐帧、逐数组元素保序）：只用于「仅值变化」
 * 计数，不进结构报告。必须是序列而不是集合：选项顺序、重复元素、删一项都是
 * 用户可见差异；Set 会把 `['A','B']→['B','A']` / `['A','B']→['A','A','B']`
 * 判成 0 变化（实测 CLEAN 假绿）。
 */
export function buildValueIndex(frames) {
  const byLabel = new Map();
  for (const frame of frames) {
    const paths = byLabel.get(frame.label) ?? new Map();
    const flat = new Map();
    collectScalarValues(frame.value, '$', flat, new Set());
    for (const [path, values] of flat) {
      const existing = paths.get(path) ?? [];
      existing.push(...values);
      paths.set(path, existing);
    }
    byLabel.set(frame.label, paths);
  }
  return byLabel;
}

/** 仅值变化：路径在两侧结构一致（同 kind 的标量叶子）但有序值序列不同。 */
export function countValueChanges(oldStructure, newStructure, oldValues, newValues) {
  let count = 0;
  for (const [label, paths] of oldStructure) {
    const nextPaths = newStructure.get(label);
    if (nextPaths === undefined) continue;
    const beforeValues = oldValues.get(label) ?? new Map();
    const afterValues = newValues.get(label) ?? new Map();
    for (const [path, kinds] of paths) {
      if (!isScalarPath(kinds)) continue;
      const nextKinds = nextPaths.get(path);
      if (nextKinds === undefined || !sameKinds(kinds, nextKinds)) continue;
      const before = beforeValues.get(path) ?? [];
      const after = afterValues.get(path) ?? [];
      if (before.length !== after.length || before.some((value, index) => value !== after[index])) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * census(wire)：从 wire 直接派生的确定性结构快照（无适配器、无模型）。
 * 只保留结构（帧计数、method 集、工具参数键、模型兼容位、内容类型、prompt 形态），
 * 丢掉文本/长度/usage 数字/id/时间戳等内容值。
 */
function walk(value, visit, path = '$') {
  visit(value, path);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) walk(value[index], visit, `${path}[]`);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) walk(child, visit, `${path}.${key}`);
  }
}

export function census(frames) {
  const frameCounts = new Map();
  const methods = new Set();
  const tools = new Map();
  const contentTypes = new Set();
  const compatKeys = new Set();
  const promptVia = new Set();
  let modelCount = 0;
  let promptCount = 0;
  for (const frame of frames) {
    frameCounts.set(frame.label, (frameCounts.get(frame.label) ?? 0) + 1);
    walk(frame.value, (node) => {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
      if (TYPED_DISPATCH_TYPES.has(node.type) && typeof node.method === 'string') {
        methods.add(node.method);
      }
      if (Array.isArray(node.dumpTools)) {
        for (const tool of node.dumpTools) {
          if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') continue;
          const parameters =
            tool.parameters !== null && typeof tool.parameters === 'object' ? tool.parameters : {};
          const properties =
            parameters.properties !== null && typeof parameters.properties === 'object'
              ? Object.keys(parameters.properties).sort()
              : [];
          tools.set(tool.name, { hasPath: properties.includes('path'), paramKeys: properties });
        }
      }
      if (Array.isArray(node.models)) {
        for (const model of node.models) {
          if (model === null || typeof model !== 'object') continue;
          modelCount += 1;
          for (const [key, value] of Object.entries(model)) {
            if (typeof value === 'boolean') compatKeys.add(key);
          }
        }
      }
      if (Array.isArray(node.messages)) {
        for (const message of node.messages) {
          if (message === null || typeof message !== 'object') continue;
          if (!Array.isArray(message.content)) continue;
          for (const part of message.content) {
            if (part !== null && typeof part === 'object' && typeof part.type === 'string') {
              contentTypes.add(part.type);
            }
          }
        }
      }
      if (Array.isArray(node.prompts)) {
        promptCount += node.prompts.length;
        promptVia.add(node.type === 'snapshot' ? 'snapshot.prompts' : 'prompts');
      }
    });
  }
  return {
    frames: Object.fromEntries([...frameCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    methods: [...methods].sort(),
    tools: Object.fromEntries([...tools.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    models: { count: modelCount, compatKeys: [...compatKeys].sort(), valuesDropped: true },
    contentTypes: [...contentTypes].sort(),
    prompts: { count: promptCount, via: [...promptVia].sort() },
    // 双端投影的 kind 序列来自 summary 而非 wire；wire 侧 census 不臆造。
    remote: [],
    frames_total: frames.length,
  };
}

function listDiff(before, after) {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter((item) => !beforeSet.has(item)),
    removed: before.filter((item) => !afterSet.has(item)),
  };
}

/** census 结构 diff：只报结构变化，丢内容值。 */
export function diffCensus(before, after) {
  const frameKeys = new Set([...Object.keys(before.frames), ...Object.keys(after.frames)]);
  const frames = { added: [], removed: [], changed: [] };
  for (const key of [...frameKeys].sort()) {
    const left = before.frames[key] ?? 0;
    const right = after.frames[key] ?? 0;
    if (left === right) continue;
    if (left === 0) frames.added.push(key);
    else if (right === 0) frames.removed.push(key);
    else frames.changed.push({ label: key, before: left, after: right });
  }
  const toolKeys = new Set([...Object.keys(before.tools), ...Object.keys(after.tools)]);
  const tools = { added: [], removed: [], changed: [] };
  for (const key of [...toolKeys].sort()) {
    const left = before.tools[key];
    const right = after.tools[key];
    if (left === undefined) tools.added.push(key);
    else if (right === undefined) tools.removed.push(key);
    else if (
      left.hasPath !== right.hasPath ||
      left.paramKeys.length !== right.paramKeys.length ||
      left.paramKeys.some((param, index) => param !== right.paramKeys[index])
    ) {
      tools.changed.push({ name: key, before: left.paramKeys, after: right.paramKeys });
    }
  }
  const result = {
    frames,
    methods: listDiff(before.methods, after.methods),
    tools,
    models: {
      countChanged: before.models.count !== after.models.count,
      before: before.models.count,
      after: after.models.count,
      compatKeys: listDiff(before.models.compatKeys, after.models.compatKeys),
    },
    contentTypes: listDiff(before.contentTypes, after.contentTypes),
    prompts: {
      countChanged: before.prompts.count !== after.prompts.count,
      before: before.prompts.count,
      after: after.prompts.count,
      via: listDiff(before.prompts.via, after.prompts.via),
    },
    remote: listDiff(before.remote, after.remote),
    framesTotalChanged: before.frames_total !== after.frames_total,
  };
  const changed =
    frames.added.length > 0 ||
    frames.removed.length > 0 ||
    frames.changed.length > 0 ||
    result.methods.added.length > 0 ||
    result.methods.removed.length > 0 ||
    tools.added.length > 0 ||
    tools.removed.length > 0 ||
    tools.changed.length > 0 ||
    result.models.countChanged ||
    result.models.compatKeys.added.length > 0 ||
    result.models.compatKeys.removed.length > 0 ||
    result.contentTypes.added.length > 0 ||
    result.contentTypes.removed.length > 0 ||
    result.prompts.countChanged ||
    result.prompts.via.added.length > 0 ||
    result.prompts.via.removed.length > 0 ||
    result.remote.added.length > 0 ||
    result.remote.removed.length > 0 ||
    result.framesTotalChanged;
  return { ...result, changed };
}

function extractObjectKeysFromSlice(source) {
  const keys = [];
  const trimmed = source.trim();
  if (trimmed.startsWith('[')) {
    for (const m of trimmed.matchAll(/['"]([^'"]+)['"]/g)) keys.push(m[1]);
    return keys;
  }
  for (const m of trimmed.matchAll(/^\s*(?:['"]([^'"]+)['"]|([a-zA-Z0-9_]+))\s*:/gm)) {
    keys.push(m[1] ?? m[2]);
  }
  return keys;
}

function extractBalancedBlock(text, openBraceIndex) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(openBraceIndex, i + 1);
    }
  }
  return '';
}

/** 从方言目录（`src/main/engine/<engine>/dialect*.ts`）读取已分类的 handled/ignored 帧集合。 */
export function extractDialectCatalogKnownTypes(engine, root = DEFAULT_REPO_ROOT) {
  const engineDir = join(root, 'src', 'main', 'engine', engine);
  const candidates = [];
  if (existsSync(engineDir)) {
    for (const entry of readdirSync(engineDir, { withFileTypes: true })) {
      if (entry.isFile() && /^dialect.*\.ts$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        candidates.push(join(engineDir, entry.name));
      } else if (entry.isDirectory() && entry.name === 'dialect') {
        const sub = join(engineDir, 'dialect');
        for (const subEntry of readdirSync(sub, { withFileTypes: true })) {
          if (subEntry.isFile() && subEntry.name.endsWith('.ts') && !subEntry.name.endsWith('.test.ts')) {
            candidates.push(join(sub, subEntry.name));
          }
        }
      }
    }
  }
  const handled = new Set();
  const ignored = new Set();
  for (const file of candidates) {
    const src = readFileSync(file, 'utf8');
    const callRe = /defineDialectCatalog\s*\(\s*\{/g;
    for (const match of src.matchAll(callRe)) {
      const braceIdx = match.index + match[0].length - 1;
      const block = extractBalancedBlock(src, braceIdx);
      if (!block) continue;
      for (const field of ['handled', 'ignored']) {
        const fieldRe = new RegExp(`\\b${field}\\s*:\\s*([\\{\\[])`);
        const fm = fieldRe.exec(block);
        if (!fm) continue;
        const openIdx = fm.index + fm[0].length - 1;
        const inner = extractBalancedBlock(block, openIdx);
        const keys = extractObjectKeysFromSlice(inner);
        const target = field === 'handled' ? handled : ignored;
        for (const k of keys) target.add(k);
      }
    }
  }
  if (engine === 'dsh') {
    handled.add('http:session/projections');
  }
  return { handled, ignored, all: new Set([...handled, ...ignored]) };
}

/** 提取入站帧对应的方言分类键（null = 传输层握手/HTTP/响应帧，不进方言事件目录）。 */
export function inboundClassificationKeys(engine, frame) {
  if (!frame || frame.direction !== 'in') return [];
  const v = frame.value;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return [];
  if (frame.channel === 'http') {
    if (engine === 'dsh') {
      const url = typeof v.url === 'string' ? v.url : '';
      if (/\/api\/session\/projections(?:[?#]|$)/.test(url)) {
        return ['http:session/projections'];
      }
    }
    return [];
  }
  switch (engine) {
    case 'claude': {
      const type = typeof v.type === 'string' ? v.type : '';
      if (!type) return [];
      const keys = [type];
      if (type === 'system' && typeof v.subtype === 'string') keys.push(v.subtype);
      if (type === 'control_request' && v.request && typeof v.request.subtype === 'string') {
        keys.push(v.request.subtype);
      }
      return keys;
    }
    case 'codex': {
      if (v.id !== undefined && v.method === undefined) return [];
      const method = typeof v.method === 'string' ? v.method : '';
      if (!method) return [];
      const keys = [method];
      if (v.params?.item && typeof v.params.item.type === 'string') keys.push(v.params.item.type);
      return keys;
    }
    case 'antigravity': {
      if (v.id !== undefined && v.method === undefined) return [];
      const method = typeof v.method === 'string' ? v.method : '';
      if (!method) return [];
      const keys = [method];
      if (method === 'session/update' && typeof v.params?.update?.sessionUpdate === 'string') {
        keys.push(v.params.update.sessionUpdate);
      }
      return keys;
    }
    case 'dsh': {
      const payload = v.type === 'item' && v.value && typeof v.value === 'object' ? v.value : v;
      if (payload.type === 'event' && typeof payload.event?.type === 'string') return [payload.event.type];
      if (payload.type === 'emit' && typeof payload.event === 'string') return [payload.event];
      if (payload.type === 'waterfall' && typeof payload.event === 'string') return [payload.event];
      if (payload.type === 'assistant-stream' && typeof payload.frame?.chunk?.type === 'string') {
        return [payload.frame.chunk.type];
      }
      if (payload.type === 'assistant-stream' && typeof payload.frame?.type === 'string') {
        return [payload.frame.type];
      }
      return typeof payload.type === 'string' ? [payload.type] : [];
    }
    case 'kimi': {
      if (v.type === 'ping' || v.type === 'pong' || v.type === 'ack' || v.type === 'server_hello' || v.type === 'response') return [];
      const ev = v.type === 'event' && v.payload?.event ? v.payload.event : v;
      if (typeof ev?.type === 'string') return [ev.type];
      return typeof v.type === 'string' ? [v.type] : [];
    }
    case 'omp':
    case 'pi': {
      if (v.type === 'ready' || v.type === 'response' || v.type === 'rpc_chunk') return [];
      if (typeof v.type !== 'string') return [];
      const keys = [v.type];
      if (v.type === 'extension_ui_request') {
        // 包装帧的分类真值是**方法**：有 method 时把方法一并纳入普查键；缺 method
        // （畸形/上游改名/空串）时推一个不在任何方言目录里的哨兵键 —— 只认外层
        // 类型会让「UI 请求形态坏了」的帧静默通过普查（外层类型已在 catalog.all）。
        keys.push(
          typeof v.method === 'string' && v.method !== '' ? v.method : 'extension_ui_request:<missing-method>',
        );
      }
      return keys;
    }
    case 'opencode':
      return typeof v.type === 'string' ? [v.type] : [];
    default:
      return typeof v.type === 'string' ? [v.type] : [];
  }
}

const BOUNDED_FIELD_CONTAINERS = new Set([
  'params',
  'data',
  'update',
  'properties',
  'payload',
  'message',
  'event',
  'request',
  'item',
  'turn',
  'step',
  'tool_use_result',
  'progress',
  'value',
  'projections',
  'body',
  'result',
  'values',
  'sessionStats',
  'tokenUsage',
  'subagentTiming',
  'usage',
]);

const RPC_ENVELOPE_CONTAINERS = new Set(['body', 'result', 'value', 'projections', 'values']);

export function collectObjectFieldNames(value, maxDepth = 3) {
  const fields = new Set();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fields;
  const maxTotalDepth = maxDepth + 4;
  const walk = (node, prefix, depth, totalDepth) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const keys = Object.keys(node);
    if (totalDepth > 0 && keys.length > 64) return;
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      fields.add(path);
      if (!BOUNDED_FIELD_CONTAINERS.has(key)) continue;
      if (totalDepth >= maxTotalDepth) continue;
      const nextDepth = RPC_ENVELOPE_CONTAINERS.has(key) ? depth : depth + 1;
      if (nextDepth > maxDepth) continue;
      const nested = node[key];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        walk(nested, path, nextDepth, totalDepth + 1);
      }
    }
  };
  walk(value, '', 0, 0);
  return fields;
}

export function collectFrameFieldCatalog(engine, frames) {
  const byType = new Map();
  for (const frame of frames) {
    const keys = inboundClassificationKeys(engine, frame);
    if (keys.length === 0) continue;
    const fields = collectObjectFieldNames(frame.value);
    const primaryKey = keys[keys.length - 1];
    for (const k of keys) {
      if (!byType.has(k)) byType.set(k, { count: 0, fields: new Set(), primary: k === primaryKey });
    }
    const rec = byType.get(primaryKey);
    rec.count += 1;
    for (const f of fields) rec.fields.add(f);
  }
  return byType;
}

/**
 * 帧普查差异（含每类帧字段集合差、现场独有未覆盖帧、未分类阻断项）。
 *
 * @param {{
 *   engine: string;
 *   baselineFrames: unknown[];
 *   candidateFrames: unknown[];
 *   incidentFrames?: unknown[];
 *   root?: string;
 *   knownTypes?: { handled: Set<string>; ignored: Set<string>; all: Set<string> };
 * }} opts
 */
export function buildWireCensusDiff({
  engine,
  baselineFrames,
  candidateFrames,
  incidentFrames = [],
  root = DEFAULT_REPO_ROOT,
  knownTypes = undefined,
}) {
  const catalog = knownTypes ?? extractDialectCatalogKnownTypes(engine, root);
  const baseMap = collectFrameFieldCatalog(engine, baselineFrames);
  const candMap = collectFrameFieldCatalog(engine, candidateFrames);
  const incMap = collectFrameFieldCatalog(engine, incidentFrames);

  const frameTypesAdded = [...candMap.keys()].filter((k) => !baseMap.has(k)).sort();
  const frameTypesRemoved = [...baseMap.keys()].filter((k) => !candMap.has(k)).sort();

  const fieldDiffs = {};
  const allComparableTypes = new Set([...baseMap.keys(), ...candMap.keys()]);
  for (const key of [...allComparableTypes].sort()) {
    const bFields = baseMap.get(key)?.fields ?? new Set();
    const cFields = candMap.get(key)?.fields ?? new Set();
    const addedFields = [...cFields].filter((f) => !bFields.has(f)).sort();
    const removedFields = [...bFields].filter((f) => !cFields.has(f)).sort();
    if (addedFields.length > 0 || removedFields.length > 0) {
      fieldDiffs[key] = { addedFields, removedFields };
    }
  }

  const observedInCandidateOrField = new Set([...candMap.keys(), ...incMap.keys()]);
  const unclassifiedFrames = [...observedInCandidateOrField]
    .filter((k) => !catalog.all.has(k))
    .sort();

  const fieldOnlyUncoveredFrames = [...incMap.keys()]
    .filter((k) => !baseMap.has(k))
    .sort();

  return {
    engine,
    frameTypesAdded,
    frameTypesRemoved,
    fieldDiffs,
    unclassifiedFrames,
    fieldOnlyUncoveredFrames,
    baselineFrameTypes: [...baseMap.keys()].sort(),
    candidateFrameTypes: [...candMap.keys()].sort(),
  };
}

/** 语义源分栏：派生面只“参见”，不计入结构判定。 */
function bySource(frames) {
  const counters = { tools: 0, interaction: 0, messages: 0, prompts: 0, remote: 0, catalog: 0, frames: 0 };
  for (const frame of frames) {
    for (const change of frame.changes) {
      if (change.change === 'label-changed') {
        counters.interaction += 1;
        continue;
      }
      const path = change.path ?? '';
      if (path.includes('dumpTools') || path.includes('.tools') || path.includes('tool')) {
        counters.tools += 1;
      } else if (path.includes('estension_ui') || path.includes('extension_ui') || path.includes('options')) {
        counters.interaction += 1;
      } else if (path.includes('messages') || path.includes('message')) {
        counters.messages += 1;
      } else if (path.includes('prompts')) {
        counters.prompts += 1;
      } else if (path.includes('models')) {
        counters.catalog += 1;
      } else {
        counters.frames += 1;
      }
    }
  }
  return counters;
}

export function formatMarkdown(report) {
  const verdict = report.verdict ?? classify(report);
  const lines = [
    '# 引擎 wire 结构差异',
    '',
    `- old: \`${report.oldPath}\``,
    `- new: \`${report.newPath}\``,
    `- 旧帧 ${report.oldFrames} / 新帧 ${report.newFrames}（跳过坏行 ${report.skipped}）`,
    `- 汇总：新增 ${report.summary.added} / 删除 ${report.summary.removed} / 类型变化 ${report.summary['type-changed']} / 疑似搬家 ${report.summary.moved}`,
    `- 分类：结构 ${report.summary.structural} / 仅值 ${report.summary['value-only']} / 判定 ${verdict}`,
    ...(verdict === 'INCONCLUSIVE'
      ? ['- 判定不可用：存在坏行或没有可比帧（证据不完整），不得据此下结论。']
      : []),
    '',
  ];
  const steerTrace = report.steerTrace;
  const steerStructural = Number(steerTrace?.structural ?? 0);
  if (report.frames.length === 0 && steerStructural === 0) {
    lines.push('结构一致：未发现字段新增、删除或类型变化。');
    if (report.summary['value-only'] > 0) {
      lines.push(`另有 ${report.summary['value-only']} 处仅值差异（脱敏占位符/计数变化，不构成结构破坏）。`);
    }
  }
  if (steerTrace !== undefined) {
    lines.push(
      '## steer 关键事件（相对顺序 / 关联字段）',
      '',
      `- 旧 ${steerTrace.oldCount} 条 / 新 ${steerTrace.newCount} 条；顺序变化：${steerTrace.orderChanged ? '是' : '否'}；结构差异 ${steerStructural}`,
    );
    if (steerStructural === 0) {
      lines.push('- 关键事件顺序与 prompt_ids / placement / turn_id 关联一致。');
    } else {
      lines.push('| # | 变化 | 旧 | 新 |', '| --- | --- | --- | --- |');
      for (const detail of steerTrace.details) {
        lines.push(
          `| ${detail.index} | ${detail.change}${detail.field ? `:${detail.field}` : ''} | ${detail.before} | ${detail.after} |`,
        );
      }
    }
    lines.push('');
  }
  if (report.frames.length === 0) return lines.join('\n');
  for (const frame of report.frames) {
    const from = frame.labelFrom === undefined ? '' : `（原 ${frame.labelFrom}）`;
    lines.push(`## ${frame.label}${from}`, '', '| 变化 | 路径 | 旧 | 新 |', '| --- | --- | --- | --- |');
    for (const change of frame.changes) {
      const moved = change.movedFrom === undefined ? '' : `（疑似从 ${change.movedFrom} 搬来）`;
      lines.push(
        `| ${change.change}${moved} | \`${change.path}\` | ${change.before || '-'} | ${change.after || '-'} |`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 可复用判定：doctor 等消费方直接拿 report 判级，不要在别处再写一份。
 * BLOCKING = 结构破坏（增删字段/类型变化/typed-dispatch method 变化）；
 * REVIEW = 只有值变化或疑似搬家；CLEAN = 无任何差异。
 */
export function classify(report) {
  // 证据不完整（坏行/无可比帧）优先于任何结论：INCONCLUSIVE 会阻断，不得降级。
  if (Number(report?.skipped ?? 0) > 0) return 'INCONCLUSIVE';
  if (Number(report?.oldFrames ?? 0) + Number(report?.newFrames ?? 0) === 0) return 'INCONCLUSIVE';
  const summary = report?.summary ?? {};
  const moved = Number(summary.moved ?? 0);
  const structural =
    summary.structural !== undefined
      ? Number(summary.structural)
      : Number(summary.added ?? 0) +
        Number(summary.removed ?? 0) +
        Number(summary['type-changed'] ?? 0) +
        Number(summary['label-changed'] ?? 0);
  if (structural > 0) return 'BLOCKING';
  // CLEAN 只允许「逐字节一致」：解析后值相同但字节不同（格式/顺序差异）仍归 REVIEW。
  if (report?.byteIdentical === true) return 'CLEAN';
  if (Number(summary['value-only'] ?? 0) > 0 || moved > 0) return 'REVIEW';
  return report?.byteIdentical === false ? 'REVIEW' : 'CLEAN';
}

// ---------------------------------------------------------------------------
// steer 关键事件相对顺序 + 关联字段（prompt_ids / placement / turn_id）
//
// 协议结构 diff 只能看「字段在不在」，看不出「确认早于请求 / turn_end 早于确认 /
// 确认锚错了另一条 prompt_ids」。这里把各引擎的 steer 关键帧抽成一条有序轨迹，
// 动态 id 归一为 #n 标签后逐项比对：
//   · kind 序列变化 = 相对顺序破坏（BLOCKING）；
//   · prompt_ids / placement / turn_id / state / delivery 关联字段变化 = BLOCKING；
//   · 两边都出现但只是真实 id 不同（归一后同标签）不算差异。
// ---------------------------------------------------------------------------

function firstString(value, names, depth = 4) {
  const seen = new Set();
  const visit = (current, remaining) => {
    if (current === null || typeof current !== 'object' || remaining < 0 || seen.has(current)) return undefined;
    seen.add(current);
    for (const name of names) {
      const candidate = current[name];
      if (typeof candidate === 'string' && candidate !== '') return candidate;
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    }
    for (const child of Object.values(current)) {
      const found = visit(child, remaining - 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(value, depth);
}

function firstArray(value, names, depth = 4) {
  const seen = new Set();
  const visit = (current, remaining) => {
    if (current === null || typeof current !== 'object' || remaining < 0 || seen.has(current)) return undefined;
    seen.add(current);
    for (const name of names) {
      if (Array.isArray(current[name])) return current[name];
    }
    for (const child of Object.values(current)) {
      const found = visit(child, remaining - 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(value, depth);
}

/** 抽取一段 wire 的 steer 关键事件有序轨迹（不依赖引擎 id，按帧结构识别）。 */
export function extractSteerTrace(frames) {
  const trace = [];
  for (const frame of frames) {
    const value = frame.value;
    if (value === null || typeof value !== 'object') continue;
    const direction = frame.direction;
    const url = typeof value.url === 'string' ? value.url : '';
    const method =
      (typeof value.method === 'string' && value.method) ||
      (typeof value.type === 'string' && value.type) ||
      (typeof value.event === 'string' && value.event) ||
      '';
    const body = value.body && typeof value.body === 'object' ? value.body : undefined;
    const data = value.data && typeof value.data === 'object' ? value.data : undefined;
    const params = value.params && typeof value.params === 'object' ? value.params : undefined;
    const entry = (kind, fields = {}) => {
      trace.push({ kind, ...fields });
      return true;
    };

    // ---- 出站：steer 请求 ----
    if (direction === 'out') {
      if (method === 'turn/steer' || method === 'steer') {
        entry('steer-request', {
          messageId: firstString(value, ['clientUserMessageId', 'client_user_message_id']),
          turnId: firstString(value, ['expectedTurnId', 'turnId']),
        });
        continue;
      }
      if (/\/prompts:steer(?:$|[?#])/.test(url)) {
        entry('steer-request', {
          promptIds: firstArray(body ?? value, ['prompt_ids']),
        });
        continue;
      }
      const delivery =
        (body && typeof body.delivery === 'string' && body.delivery) ||
        (body && body.request && typeof body.request.mode === 'string' && body.request.mode) ||
        (body && typeof body.mode === 'string' && body.mode);
      const nestedMode = firstString(body ?? value, ['mode', 'delivery'], 6);
      // opencode 的 `delivery` 值被脱敏成占位串：有该键即视为 steer 投递
      //（初始 prompt 不带 delivery，只有 steer/queue 语义才带）。DSH 的 `mode`
      // 嵌在 body.payload.args.request 里，用深层查找读同一语义位。
      const hasDeliveryKey = body !== undefined && Object.prototype.hasOwnProperty.call(body, 'delivery');
      if (
        /\/prompt(?:$|[?#])/.test(url) &&
        (delivery === 'steer' || nestedMode === 'steer' || hasDeliveryKey)
      ) {
        entry('steer-request', {
          messageId:
            firstString(body ?? value, ['id']) ??
            firstString(body ?? value, ['requestId']),
          ...(nestedMode === undefined ? {} : { delivery: nestedMode }),
        });
        continue;
      }
      continue;
    }

    // ---- 入站：确认 / 取消 / 队列 / 回合边界 ----
    // DSH 把业务事件包在 `{type:'item', value:{type:'event', event:{...}}}` 里。
    const nestedValue =
      value.value !== null && typeof value.value === 'object' ? value.value : undefined;
    const nestedEvent =
      nestedValue?.event !== null && typeof nestedValue?.event === 'object'
        ? nestedValue.event
        : undefined;
    if (nestedEvent !== undefined) {
      if (nestedEvent.type === 'turn/start' || nestedEvent.type === 'turn/end') {
        entry(nestedEvent.type === 'turn/start' ? 'turn-started' : 'turn-end', {
          turnId: firstString(nestedEvent, ['turn', 'turnId', 'turn_id']),
        });
        continue;
      }
      if (nestedEvent.type === 'agent/inbox/spliced') {
        const inserted = Array.isArray(nestedEvent.data?.inserted) ? nestedEvent.data.inserted : [];
        if (inserted.length > 0) {
          entry('steer-queued', {
            externalKey: firstString(inserted[0], ['rpcId', 'requestId']),
            messageId: firstString(inserted[0], ['id']),
          });
        } else if (Number(nestedEvent.data?.removedCount ?? 0) > 0) {
          entry('steer-dequeued', {
            steeringCount: 0,
            removedCount: Number(nestedEvent.data.removedCount),
          });
        }
        continue;
      }
      if (nestedEvent.type === 'user/message' && nestedEvent.data?.source?.kind === 'user') {
        entry('steer-user-message', {
          externalKey: nestedEvent.data.source.rpcId,
          messageId: nestedEvent.data.id,
        });
        continue;
      }
    }
    if (method === 'session.inbox.enqueued') {
      const item = data?.item;
      if (item?.delivery === 'steer') {
        entry('steer-queued', { externalKey: data?.inboxID, delivery: item.delivery });
      }
      continue;
    }
    if (method === 'session.inbox.delivered') {
      entry('steer-confirmed', { externalKey: data?.inboxID });
      continue;
    }
    if (method === 'session.inbox.cancelled') {
      entry('steer-cancelled', { externalKey: data?.inboxID, reason: data?.reason });
      continue;
    }
    if (method === 'queue_update' && Array.isArray(value.steering)) {
      entry('steer-queue-update', {
        steeringCount: value.steering.length,
        ...(typeof value.liveSteered === 'number' ? { liveSteered: value.liveSteered } : {}),
      });
      continue;
    }
    if (method === 'command_lifecycle') {
      const state = typeof value.state === 'string' ? value.state : undefined;
      const kind =
        state === 'queued'
          ? 'steer-queued'
          : state === 'started'
            ? 'steer-confirmed'
            : state === 'completed'
              ? 'steer-completed'
              : state === 'cancelled' || state === 'discarded' || state === 'refused'
                ? 'steer-cancelled'
                : undefined;
      if (kind !== undefined) {
        entry(kind, {
          externalKey: firstString(value, ['command_uuid', 'uuid']),
          ...(state === undefined ? {} : { state }),
        });
      }
      continue;
    }
    if (method === 'item.ended' && value.item?.type === 'user_message') {
      const promptIds = Array.isArray(value.item.prompt_ids) ? value.item.prompt_ids : undefined;
      entry('steer-user-message', {
        ...(promptIds === undefined ? {} : { promptIds }),
        placement: value.item.placement,
        turnId: value.turn_id,
        externalKey: value.item.item_id,
      });
      continue;
    }
    if (method === 'user/message' && value.data?.source?.kind === 'user') {
      entry('steer-user-message', {
        externalKey: value.data.source.rpcId,
        messageId: value.data.id,
      });
      continue;
    }
    if ((method === 'item/started' || method === 'item/completed') && params?.item?.type === 'userMessage') {
      entry('steer-user-message', {
        messageId: params.item.clientId,
        turnId: params.turnId,
      });
      continue;
    }
    if (method === 'turn.started' || method === 'turn/started') {
      entry('turn-started', {
        turnId:
          firstString(value, ['turn_id', 'turnId']) ??
          (params?.turn && (params.turn.id ?? params.turn.turn_id)),
      });
      continue;
    }
    if (method === 'turn.ended' || method === 'turn/completed' || (method === 'result' && frame.channel === 'proc')) {
      entry('turn-end', {
        turnId:
          firstString(value, ['turn_id', 'turnId']) ??
          (params?.turn && (params.turn.id ?? params.turn.turn_id)),
      });
      continue;
    }
  }
  return trace;
}

/** 动态 id 归一为 #n 标签（同一轨迹内首次出现的顺序）；语义枚举保持原值。 */
function normalizeSteerTrace(trace) {
  const labels = new Map();
  const label = (value) => {
    if (value === undefined || value === null || value === '') return value;
    if (!labels.has(value)) labels.set(value, `#${labels.size + 1}`);
    return labels.get(value);
  };
  return trace.map((entry) => ({
    kind: entry.kind,
    ...(entry.messageId === undefined ? {} : { messageId: label(entry.messageId) }),
    ...(entry.externalKey === undefined ? {} : { externalKey: label(entry.externalKey) }),
    ...(entry.turnId === undefined ? {} : { turnId: label(entry.turnId) }),
    ...(entry.promptIds === undefined ? {} : { promptIds: entry.promptIds.map(label) }),
    ...(entry.placement === undefined ? {} : { placement: entry.placement }),
    ...(entry.state === undefined ? {} : { state: entry.state }),
    ...(entry.delivery === undefined ? {} : { delivery: entry.delivery }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.steeringCount === undefined ? {} : { steeringCount: entry.steeringCount }),
    ...(entry.liveSteered === undefined ? {} : { liveSteered: entry.liveSteered }),
  }));
}

/** 比对两条 steer 轨迹：顺序/关联字段差异一律计入结构阻断。 */
export function diffSteerTraces(oldTrace, newTrace) {
  const before = normalizeSteerTrace(oldTrace);
  const after = normalizeSteerTrace(newTrace);
  const details = [];
  const length = Math.max(before.length, after.length);
  for (let index = 0; index < length; index += 1) {
    const a = before[index];
    const b = after[index];
    if (a === undefined || b === undefined) {
      details.push({
        change: 'length',
        index,
        before: a === undefined ? '-' : `${a.kind}`,
        after: b === undefined ? '-' : `${b.kind}`,
      });
      continue;
    }
    if (a.kind !== b.kind) {
      details.push({ change: 'order', index, before: a.kind, after: b.kind });
      continue;
    }
    for (const field of [
      'messageId',
      'externalKey',
      'turnId',
      'promptIds',
      'placement',
      'state',
      'delivery',
      'reason',
      'steeringCount',
      'liveSteered',
    ]) {
      const left = JSON.stringify(a[field] ?? null);
      const right = JSON.stringify(b[field] ?? null);
      if (left === right) continue;
      details.push({
        change: 'field',
        index,
        kind: a.kind,
        field,
        before: a[field] ?? '-',
        after: b[field] ?? '-',
      });
    }
  }
  return {
    oldCount: before.length,
    newCount: after.length,
    orderChanged: details.some((detail) => detail.change === 'order' || detail.change === 'length'),
    structural: details.length,
    details,
    old: before,
    new: after,
  };
}

/** 结构路径噪声过滤：只作用于结构（不是整帧），空表原样返回。 */
function filterStructurePaths(structure, noisePaths) {
  if (noisePaths.length === 0) return structure;
  const filtered = new Map();
  for (const [label, paths] of structure) {
    const kept = new Map();
    for (const [path, kinds] of paths) {
      if (!noisePaths.some((pattern) => pattern.test(path))) kept.set(path, kinds);
    }
    filtered.set(label, kept);
  }
  return filtered;
}

/**
 * 「可缺席叶子」的收窄豁免：与 `noisePaths` 的区别就是**不删路径**。
 *
 * `noisePaths` 在 diff 之前把路径从两侧结构里摘掉，因此该路径上的 `type-changed`
 * （`string → object|null|number`）也会一并消失 —— 对「适配器实际消费的字段」来说
 * 这等于把最该看见的类型退化放行。`optionalLeafPaths` 改为 diff 之后逐条裁决：
 *   · 只豁免 `added` / `removed`（同一路径一侧缺席）；
 *   · 且存在的那一侧**恰好是单个 `string`**（纯标量可选元数据）；
 *   · 两侧都出现但类型集合不同（`type-changed`）→ 照常计入结构；
 *   · 该路径之外的同帧其它变化 → 照常计入结构。
 *
 * 适用对象是「模型可选输出」的元数据：`pi` 的 `content[].thinking/thinkingSignature`、
 * omp/agy 的同类推理块字段。用 `noisePaths` 处理它们会连类型契约一起放过。
 *
 * 返回类型显式标注（而不是靠推断）：`buildReport().frames` 的元素类型会流进
 * `scripts/engine-wire-diff.test.ts` 的回调参数，退化成 `any` 会直接打红 TS7006。
 *
 * @param {Array<{
 *   label: string,
 *   labelFrom?: string,
 *   changes: Array<{ change: string, path: string, before?: string, after?: string, movedFrom?: string }>,
 * }>} frames
 * @param {RegExp[]} optionalLeafPaths
 * @returns {Array<{
 *   label: string,
 *   labelFrom?: string,
 *   changes: Array<{ change: string, path: string, before?: string, after?: string, movedFrom?: string }>,
 * }>}
 */
function dropOptionalLeafChanges(frames, optionalLeafPaths) {
  if (optionalLeafPaths.length === 0) return frames;
  const kept = [];
  for (const frame of frames) {
    const changes = (frame.changes ?? []).filter((change) => {
      if (change.change !== 'added' && change.change !== 'removed') return true;
      if (!optionalLeafPaths.some((pattern) => pattern.test(change.path))) return true;
      const present = change.change === 'added' ? change.after : change.before;
      return present !== 'string';
    });
    if (changes.length === 0) continue;
    kept.push(changes.length === frame.changes.length ? frame : { ...frame, changes });
  }
  return kept;
}

export function buildReport(oldInput, newInput, options = {}) {
  const oldPath = resolveWire(oldInput);
  const newPath = resolveWire(newInput);
  const oldBytes = readFileSync(oldPath);
  const newBytes = readFileSync(newPath);
  const ignoreChannels = new Set(options.ignoreChannels ?? []);
  const noiseLabels = (options.noiseLabels ?? []).map((pattern) =>
    pattern instanceof RegExp ? pattern : new RegExp(String(pattern)),
  );
  const noisePaths = (options.noisePaths ?? []).map((pattern) =>
    pattern instanceof RegExp ? pattern : new RegExp(String(pattern)),
  );
  const optionalLeafPaths = (options.optionalLeafPaths ?? []).map((pattern) =>
    pattern instanceof RegExp ? pattern : new RegExp(String(pattern)),
  );
  const filter = (wire) => {
    if (ignoreChannels.size === 0 && noiseLabels.length === 0) return wire;
    return {
      ...wire,
      frames: wire.frames.filter(
        (frame) =>
          !ignoreChannels.has(frame.channel) &&
          !noiseLabels.some((pattern) => pattern.test(frame.label)),
      ),
    };
  };
  const oldWire = filter(readWireFrames(oldPath));
  const newWire = filter(readWireFrames(newPath));
  const oldStructure = filterStructurePaths(buildStructure(oldWire.frames), noisePaths);
  const newStructure = filterStructurePaths(buildStructure(newWire.frames), noisePaths);
  const frames = dropOptionalLeafChanges(diffStructures(oldStructure, newStructure), optionalLeafPaths);
  const valueOnly = countValueChanges(
    oldStructure,
    newStructure,
    buildValueIndex(oldWire.frames),
    buildValueIndex(newWire.frames),
  );
  const steerTrace = diffSteerTraces(
    extractSteerTrace(oldWire.frames),
    extractSteerTrace(newWire.frames),
  );
  const summary = summarize(frames, valueOnly);
  // steer 轨迹的顺序/关联字段差异与结构删除同属适配器要改的破坏性变化。
  summary.structural += steerTrace.structural;
  const report = {
    oldPath,
    newPath,
    oldFrames: oldWire.frames.length,
    newFrames: newWire.frames.length,
    skipped: oldWire.skipped + newWire.skipped,
    byteIdentical: oldBytes.equals(newBytes),
    summary,
    frames,
    steerTrace,
  };
  // verdict 必须在字面量里出现，消费方/类型检查才看得到（动态挂属性会丢类型）。
  return { ...report, verdict: classify(report) };
}

export function parseArgs(argv) {
  const args = { json: false, failOnVerdict: false, selftest: false, classify: false, old: undefined, new: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--fail-on-verdict') args.failOnVerdict = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--classify') args.classify = true;
    else if (flag === '--old' || flag === '--new') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} 缺少路径`);
      args[flag.slice(2)] = value;
    } else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

/** 供 --classify 与 doctor 复用的分栏报告。 */
export function buildClassification(oldInput, newInput) {
  const report = buildReport(oldInput, newInput);
  const oldWire = readWireFrames(resolveWire(oldInput));
  const newWire = readWireFrames(resolveWire(newInput));
  const censusDiff = diffCensus(census(oldWire.frames), census(newWire.frames));
  const global = {
    structural: report.summary.structural,
    'value-only': report.summary['value-only'],
    verdict: report.verdict,
    frames: report.frames.length,
    byteIdentical: report.byteIdentical,
  };
  return {
    global,
    scenario: {
      oldFrames: report.oldFrames,
      newFrames: report.newFrames,
      skipped: report.skipped,
      changedFrames: report.frames.length,
    },
    bySource: bySource(report.frames),
    censusDiff,
    variance: {
      // 值差只在「同结构路径」上计数；单跑不得据此下归因结论。
      valueOnly: report.summary['value-only'],
      moved: report.summary.moved,
      note: '单次录制只能说明这次与基线不同，不能归因版本；需 n>=2 才能下 diff 结论。',
    },
    verdict: report.verdict,
  };
}

function tempWire(content) {
  const dir = mkdtempSync(join(tmpdir(), 'wire-diff-selftest-'));
  const file = join(dir, 'wire.jsonl');
  writeFileSync(file, content);
  return { dir, file };
}

function assertSelftest(condition, message) {
  if (!condition) throw new Error(`selftest 失败：${message}`);
}

/**
 * 反例自检（不依赖真实夹具/引擎）：证明「结构/仅值」判据真的会红。
 * 每个用例都对应一次实测假阴性（数组顺序、重复、method 去标签、疑似搬家抵扣）。
 */
export function runSelftest() {
  const dirs = [];
  try {
    const make = (payloads) => {
      const { dir, file } = tempWire(payloads.map((p) => `${JSON.stringify(p)}\n`).join(''));
      dirs.push(dir);
      return file;
    };
    const select = (options, method = 'select') => ({
      channel: 'rpc',
      direction: 'in',
      payload: { type: 'extension_ui_request', method, title: 'pick', options },
    });

    const order = buildReport(
      make([select(['A', 'B'])]),
      make([select(['B', 'A'])]),
    );
    assertSelftest(order.summary['value-only'] >= 1, '数组顺序变化必须计入仅值');
    assertSelftest(order.verdict === 'REVIEW', `数组顺序变化应 REVIEW，实际 ${order.verdict}`);

    const duplicate = buildReport(
      make([select(['A', 'B'])]),
      make([select(['A', 'A', 'B'])]),
    );
    assertSelftest(duplicate.summary['value-only'] >= 1, '数组重复元素必须计入仅值');

    const dropped = buildReport(
      make([select(['A', 'B'])]),
      make([select(['A'])]),
    );
    assertSelftest(dropped.summary['value-only'] >= 1, '数组删元素必须计入仅值');

    const method = buildReport(
      make([select(['A'], 'ask')]),
      make([select(['A'], 'select')]),
    );
    assertSelftest(method.summary['label-changed'] === 1, 'ask→select 必须恰好 1 条 label 差');
    assertSelftest(method.verdict === 'BLOCKING', `method 变化应 BLOCKING，实际 ${method.verdict}`);

    const movedDeletion = buildReport(
      make([{ channel: 'rpc', direction: 'in', payload: { type: 'x', payload: { id: 'a', keep: 1 } } }]),
      make([{ channel: 'rpc', direction: 'in', payload: { type: 'x', payload: { keep: 1 }, meta: { id: 'b' } } }]),
    );
    assertSelftest(movedDeletion.summary.structural > 0, '同名字段换层不得抵扣结构删除');
    assertSelftest(movedDeletion.verdict === 'BLOCKING', `真实结构删除应 BLOCKING，实际 ${movedDeletion.verdict}`);

    const multi = buildReport(
      make([{ channel: 'rpc', direction: 'in', payload: { type: 't', x: { model: 'k3' } } }]),
      make([
        {
          channel: 'rpc',
          direction: 'in',
          payload: { type: 't', a: { model: 'k3' }, b: { model: 'k3' } },
        },
      ]),
    );
    assertSelftest(multi.summary.structural > 0, '同一叶子搬到多处不得把新增分支抵扣成 0');
    assertSelftest(multi.verdict === 'BLOCKING', `新增分支应 BLOCKING，实际 ${multi.verdict}`);

    // question 答案的 key 每次交互都是新的 `<q:hash>`：归一后不得再制造结构增删，
    // 但整个 out result 帧仍要参与比较（键内新增字段必须照常阻断）。
    const answers = (qid, extra = {}) => ({
      channel: 'rpc',
      direction: 'out',
      payload: {
        id: 0,
        result: { answers: { [qid]: { answers: ['yes'], ...extra } } },
      },
    });
    const questionKeys = buildReport(
      make([answers('<q:a757c998bd5d>')]),
      make([answers('<q:fec0d3393027>')]),
    );
    assertSelftest(questionKeys.summary.structural === 0, 'question answers 动态键必须归一到同一结构路径');
    assertSelftest(questionKeys.verdict !== 'BLOCKING', `q 键归一后不得 BLOCKING，实际 ${questionKeys.verdict}`);
    const questionExtra = buildReport(
      make([answers('<q:a757c998bd5d>')]),
      make([answers('<q:fec0d3393027>', { extra: true })]),
    );
    assertSelftest(questionExtra.summary.structural > 0, 'answers 帧不得被整体忽略：键内新增字段仍须结构阻断');
    assertSelftest(questionExtra.verdict === 'BLOCKING', `answers 键内新增字段应 BLOCKING，实际 ${questionExtra.verdict}`);

    // noisePaths 只过滤目标路径（item.summary 及其 [] 叶子），邻近/同名前缀字段照常阻断。
    const codexItem = (summary, extra = {}) => ({
      channel: 'proc',
      direction: 'in',
      payload: {
        method: 'item/completed',
        params: { item: { type: 'reasoning', summary, content: [], ...extra } },
      },
    });
    const summaryNoise = { noisePaths: [/^\$\.params\.item\.summary(?:\[\].*)?$/] };
    const summaryOnly = buildReport(make([codexItem([])]), make([codexItem(['x'])]), summaryNoise);
    assertSelftest(summaryOnly.summary.structural === 0, 'noisePaths 必须过滤 item.summary 的 [] 叶子结构变化');
    const summaryNeighbor = buildReport(
      make([codexItem([], { summaryNote: 'a' })]),
      make([codexItem(['x'])]),
      summaryNoise,
    );
    assertSelftest(summaryNeighbor.summary.structural > 0, 'noisePaths 必须锚定：邻近字段增删仍须计入结构');
    assertSelftest(summaryNeighbor.verdict === 'BLOCKING', `邻近字段删除应 BLOCKING，实际 ${summaryNeighbor.verdict}`);
    const summaryObjectChild = buildReport(
      make([codexItem([], { summary: { text: 'a' } })]),
      make([codexItem(['x'])]),
      summaryNoise,
    );
    assertSelftest(summaryObjectChild.summary.structural > 0, 'noisePaths 只允许 [] 叶子：summary 对象子路径仍须阻断');
    const summaryDefault = buildReport(make([codexItem([])]), make([codexItem(['x'])]));
    assertSelftest(summaryDefault.summary.structural > 0, '默认未传 noisePaths 时 item.summary 结构变化仍须阻断');
    assertSelftest(summaryDefault.verdict === 'BLOCKING', `默认选项下 summary 结构变化应 BLOCKING，实际 ${summaryDefault.verdict}`);

    // optionalLeafPaths：只豁免「一侧缺席、另一侧是单个 string」的存在性翻转。
    const piMessage = (content) => ({
      channel: 'rpc',
      direction: 'in',
      payload: { type: 'message_end', message: { role: 'assistant', content } },
    });
    const piLeaf = { optionalLeafPaths: [/^\$\.message\.content\[\]\.(?:thinking|thinkingSignature)$/] };
    const leafMissing = buildReport(
      make([piMessage([{ type: 'text', text: 'a' }])]),
      make([piMessage([{ type: 'text', text: 'a', thinking: 'x' }])]),
      piLeaf,
    );
    assertSelftest(leafMissing.summary.structural === 0, 'optionalLeafPaths 必须豁免 thinking 的存在性翻转');
    assertSelftest(leafMissing.verdict !== 'BLOCKING', `仅可选叶子缺席不得 BLOCKING，实际 ${leafMissing.verdict}`);
    // 同路径类型退化（string → object）绝不能被豁免：适配器实际消费该字段。
    const leafTypeChanged = buildReport(
      make([piMessage([{ type: 'text', text: 'a', thinking: 'x' }])]),
      make([piMessage([{ type: 'text', text: 'a', thinking: { blocks: [] } }])]),
      piLeaf,
    );
    assertSelftest(
      leafTypeChanged.summary.structural > 0,
      'optionalLeafPaths 不得吞掉同路径 type-changed（string → object）',
    );
    assertSelftest(
      leafTypeChanged.verdict === 'BLOCKING',
      `thinking 类型退化应 BLOCKING，实际 ${leafTypeChanged.verdict}`,
    );
    // 同帧的其它新增字段必须继续阻断（豁免按路径而非按帧）。
    const neighborAdded = buildReport(
      make([{ channel: 'rpc', direction: 'in', payload: { type: 'message_end', message: { role: 'assistant', content: [], responseModel: 'm' } } }]),
      make([{ channel: 'rpc', direction: 'in', payload: { type: 'message_end', message: { role: 'assistant', content: [], responseModel: 'm', thinking: 'x' } } }]),
      piLeaf,
    );
    assertSelftest(neighborAdded.summary.structural > 0, 'optionalLeafPaths 不得放过同帧其它路径的新增');

    const identical = buildReport(make([select(['A'])]), make([select(['A'])]));
    assertSelftest(identical.verdict === 'CLEAN', `逐字节一致应 CLEAN，实际 ${identical.verdict}`);

    const dirty = buildReport(
      make([select(['A'])]),
      (() => {
        const { dir, file } = tempWire(`${JSON.stringify(select(['A']))}\nnot-json\n`);
        dirs.push(dir);
        return file;
      })(),
    );
    assertSelftest(dirty.verdict === 'INCONCLUSIVE', `坏行应 INCONCLUSIVE，实际 ${dirty.verdict}`);

    const causality = classifyCausality({ structural: false, censusChanged: true });
    assertSelftest(causality === 'runtime-only', `schema 平 + 运行期变应 runtime-only，实际 ${causality}`);
    const fakeCatalog = { handled: new Set(['known_ev']), ignored: new Set(['known_ign']), all: new Set(['known_ev', 'known_ign']) };
    const cd = buildWireCensusDiff({
      engine: 'pi',
      knownTypes: fakeCatalog,
      baselineFrames: [
        { direction: 'in', channel: 'rpc', value: { type: 'known_ev', a: 1 } },
      ],
      candidateFrames: [
        { direction: 'in', channel: 'rpc', value: { type: 'known_ev', a: 1, b: 2 } },
        { direction: 'in', channel: 'rpc', value: { type: 'brand_new_unclassified', x: 9 } },
      ],
      incidentFrames: [
        { direction: 'in', channel: 'rpc', value: { type: 'known_ign', c: 3 } },
      ],
    });
    assertSelftest(cd.frameTypesAdded.includes('brand_new_unclassified'), 'census diff 应列出新增帧类型');
    assertSelftest(cd.fieldDiffs.known_ev?.addedFields.includes('b'), 'census diff 应列出同帧新增字段');
    const nestedBigMap = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`huge_${i}`, i]));
    const codexDeep = buildWireCensusDiff({
      engine: 'codex',
      knownTypes: {
        handled: new Set(['turn/completed']),
        ignored: new Set(),
        all: new Set(['turn/completed']),
      },
      baselineFrames: [
        { direction: 'in', channel: 'proc', value: { method: 'turn/completed', params: { turn: { status: 'completed' } } } },
      ],
      candidateFrames: [
        { direction: 'in', channel: 'proc', value: { method: 'turn/completed', params: { turn: { status: 'completed', durationMs: 1200 } } } },
      ],
    });
    assertSelftest(
      codexDeep.fieldDiffs['turn/completed']?.addedFields.includes('params.turn.durationMs'),
      '有界递归必须检出 params.turn.durationMs',
    );
    const dshHttpDiff = buildWireCensusDiff({
      engine: 'dsh',
      root: DEFAULT_REPO_ROOT,
      baselineFrames: [
        {
          direction: 'in',
          channel: 'http',
          value: {
            status: 200,
            url: 'http://127.0.0.1:9/api/session/projections',
            body: { type: 'server-response', result: { ok: true, value: { values: { sessionStats: { turns: 1 }, usage: { ...nestedBigMap } } } } },
          },
        },
      ],
      candidateFrames: [
        {
          direction: 'in',
          channel: 'http',
          value: {
            status: 200,
            url: 'http://127.0.0.1:9/api/session/projections',
            body: {
              type: 'server-response',
              result: { ok: true, value: { values: { sessionStats: { turns: 1, toolCalls: 2 }, usage: { ...nestedBigMap, leaked: 1 } } } },
            },
          },
        },
      ],
    });
    assertSelftest(
      dshHttpDiff.fieldDiffs['http:session/projections']?.addedFields.includes('body.result.value.values.sessionStats.toolCalls'),
      'DSH HTTP /api/session/projections 必须检出 body.result.value.values.sessionStats.toolCalls',
    );
    assertSelftest(
      !dshHttpDiff.fieldDiffs['http:session/projections']?.addedFields.some((f) => f.includes('leaked')),
      '超大字典（>64 键）不得递归进 census',
    );
    assertSelftest(
      !dshHttpDiff.unclassifiedFrames.includes('http:session/projections'),
      'http:session/projections 应登记为已知 DSH 方言分类键',
    );
    const dshWsDiff = buildWireCensusDiff({
      engine: 'dsh',
      root: DEFAULT_REPO_ROOT,
      baselineFrames: [
        {
          direction: 'in',
          channel: 'ws',
          value: { type: 'item', streamId: 'follow:p1', value: { type: 'snapshot', projections: { asOfSeq: 1, values: { sessionStats: { turns: 1 } } } } },
        },
      ],
      candidateFrames: [
        {
          direction: 'in',
          channel: 'ws',
          value: {
            type: 'item',
            streamId: 'follow:p1',
            value: { type: 'snapshot', projections: { asOfSeq: 2, values: { sessionStats: { turns: 1, toolCalls: 4 } } } },
          },
        },
      ],
    });
    assertSelftest(
      dshWsDiff.fieldDiffs['snapshot']?.addedFields.includes('value.projections.values.sessionStats.toolCalls'),
      'DSH WS snapshot.projections.values 必须检出 value.projections.values.sessionStats.toolCalls',
    );
    assertSelftest(cd.unclassifiedFrames.includes('brand_new_unclassified'), 'census diff 应拦截未分类帧');
    assertSelftest(cd.fieldOnlyUncoveredFrames.includes('known_ign'), 'census diff 应标出现场出现过但基线未覆盖的帧');

    // 包装帧缺子派发键：外层类型已在 catalog.all 里也**不得**静默通过（哨兵键必须现身）。
    const wrapperCatalog = {
      handled: new Set(['extension_ui_request', 'select']),
      ignored: new Set(),
      all: new Set(['extension_ui_request', 'select']),
    };
    const uiFrames = (value) => ({ direction: 'in', channel: 'rpc', value });
    const wrapper = buildWireCensusDiff({
      engine: 'pi',
      knownTypes: wrapperCatalog,
      baselineFrames: [uiFrames({ type: 'extension_ui_request', method: 'select' })],
      candidateFrames: [uiFrames({ type: 'extension_ui_request', method: 'select' })],
      incidentFrames: [],
    });
    assertSelftest(
      wrapper.unclassifiedFrames.length === 0,
      `已知 UI 方法不得被判未分类，实际 ${wrapper.unclassifiedFrames.join(',')}`,
    );
    const missingMethod = buildWireCensusDiff({
      engine: 'pi',
      knownTypes: wrapperCatalog,
      baselineFrames: [uiFrames({ type: 'extension_ui_request', method: 'select' })],
      candidateFrames: [uiFrames({ type: 'extension_ui_request' })],
      incidentFrames: [],
    });
    assertSelftest(
      missingMethod.unclassifiedFrames.includes('extension_ui_request:<missing-method>'),
      '包装帧缺 method 必须由哨兵键拦下（外层类型已知不等于帧合法）',
    );

    // ---- steer 关键事件相对顺序 / prompt_ids·placement·turn_id 关联 ----
    const steerReq = (promptIds) => ({
      channel: 'http',
      direction: 'out',
      payload: { method: 'POST', url: 'http://127.0.0.1:1/api/v1/sessions/s/prompts:steer', body: { prompt_ids: promptIds } },
    });
    const steerAck = (promptIds, placement = 'steer', turnId = 't2') => ({
      channel: 'ws',
      direction: 'in',
      payload: {
        type: 'item.ended',
        turn_id: turnId,
        item: { type: 'user_message', item_id: promptIds[0], prompt_ids: promptIds, placement },
      },
    });
    const turnEnd = (turnId = 't2') => ({
      channel: 'ws',
      direction: 'in',
      payload: { type: 'turn.ended', turn: { turn_id: turnId } },
    });
    const steerSame = buildReport(
      make([steerReq(['p1']), steerAck(['p1']), turnEnd('t2')]),
      make([steerReq(['p1']), steerAck(['p1']), turnEnd('t2')]),
    );
    assertSelftest(steerSame.steerTrace.structural === 0, '同形 steer 轨迹不得有结构差异');
    assertSelftest(steerSame.steerTrace.oldCount === 3, 'steer 轨迹应抽出 request/ack/turn-end 三条关键事件');
    assertSelftest(steerSame.verdict === 'CLEAN', `同形 steer 轨迹应 CLEAN，实际 ${steerSame.verdict}`);

    const steerDynamicIds = buildReport(
      make([steerReq(['p1']), steerAck(['p1']), turnEnd('t2')]),
      make([steerReq(['p9']), steerAck(['p9'], 'steer', 't9'), turnEnd('t9')]),
    );
    assertSelftest(
      steerDynamicIds.steerTrace.structural === 0,
      '仅真实 id 变化（同一关联关系）必须归一后归零',
    );

    const steerReordered = buildReport(
      make([steerReq(['p1']), steerAck(['p1']), turnEnd('t2')]),
      make([steerAck(['p1']), steerReq(['p1']), turnEnd('t2')]),
    );
    assertSelftest(steerReordered.steerTrace.orderChanged, '确认早于请求必须判定顺序变化');
    assertSelftest(steerReordered.verdict === 'BLOCKING', `顺序变化应 BLOCKING，实际 ${steerReordered.verdict}`);

    const steerMissingPromptIds = buildReport(
      make([steerReq(['p1']), steerAck(['p1'])]),
      make([steerReq(['p1']), { ...steerAck(['p1']), payload: { type: 'item.ended', turn_id: 't2', item: { type: 'user_message', item_id: 'p1', placement: 'steer' } } }]),
    );
    assertSelftest(
      steerMissingPromptIds.steerTrace.details.some((detail) => detail.field === 'promptIds'),
      '确认帧缺 prompt_ids 必须判定关联字段变化',
    );
    assertSelftest(steerMissingPromptIds.verdict === 'BLOCKING', '缺 prompt_ids 应 BLOCKING');

    const steerPlacement = buildReport(
      make([steerReq(['p1']), steerAck(['p1'], 'opener')]),
      make([steerReq(['p1']), steerAck(['p1'], 'steer')]),
    );
    assertSelftest(
      steerPlacement.steerTrace.details.some((detail) => detail.field === 'placement'),
      'placement 语义变化必须判定关联字段变化',
    );

    const steerTurnMismatch = buildReport(
      make([steerReq(['p1']), steerAck(['p1'], 'steer', 't2'), turnEnd('t2')]),
      make([steerReq(['p1']), steerAck(['p1'], 'steer', 't2'), turnEnd('t3')]),
    );
    assertSelftest(
      steerTurnMismatch.steerTrace.details.some((detail) => detail.field === 'turnId'),
      'turn_id 关联错位（确认与 turn_end 不再指向同一回合）必须判定变化',
    );

    const opencodeSteer = buildReport(
      make([
        { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://x/api/session/s1/prompt', body: { text: 'x', delivery: '<text:length=5>', id: 'msg_1' } } },
      ]),
      make([
        { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://x/api/session/s1/prompt', body: { text: 'x', delivery: '<text:length=5>', id: 'msg_2' } } },
      ]),
    );
    assertSelftest(
      opencodeSteer.steerTrace.oldCount === 1 && opencodeSteer.steerTrace.structural === 0,
      'opencode 脱敏 delivery 占位串仍须识别为 steer 请求且动态 id 归一',
    );
    return true;
  } finally {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 因果归因（供 S1 protocol-diff 复用）：结构变化 = 版本可解释；结构平但运行期
 * census 变了 = 只能归因运行期（防「schema 假绿」）。
 */
export function classifyCausality({ structural, censusChanged }) {
  if (structural && censusChanged) return 'version-and-runtime';
  if (structural) return 'version-caused';
  if (censusChanged) return 'runtime-only';
  return 'none';
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${SCRIPT}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      runSelftest();
      console.log(`${SCRIPT}: selftest 通过`);
      process.exit(0);
    } catch (err) {
      console.error(`${SCRIPT}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (args.help || args.old === undefined || args.new === undefined) {
    console.log(
      `用法：node ${SCRIPT} --old <wire.jsonl|dir> --new <wire.jsonl|dir> [--json] [--classify] [--fail-on-verdict]\n` +
        '  --fail-on-verdict  判定 BLOCKING / INCONCLUSIVE 时退出 1；REVIEW / CLEAN 退出 0\n' +
        '  --classify         输出 global/scenario/bySource/censusDiff/variance 分栏\n' +
        '  --selftest         反例自检（不需要真实夹具）',
    );
    process.exit(args.help ? 0 : 2);
  }
  let report;
  try {
    report = args.classify ? buildClassification(args.old, args.new) : buildReport(args.old, args.new);
  } catch (err) {
    console.error(`${SCRIPT}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  // --classify 的分栏报告没有 summary/oldPath 等 markdown 需要的字段：
  // 强制 JSON 输出（否则 formatMarkdown 会在读 report.summary 时崩）。
  console.log(args.classify || args.json ? JSON.stringify(report, null, 2) : formatMarkdown(report));
  const verdict = report.verdict ?? classify(report);
  const fail = args.failOnVerdict && (verdict === 'BLOCKING' || verdict === 'INCONCLUSIVE');
  process.exit(fail ? 1 : 0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
