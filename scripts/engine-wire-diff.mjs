#!/usr/bin/env node
/**
 * engine-wire-diff — 两份引擎 wire 录制的**结构**差异报告（升级前先看变了什么）。
 *
 * 只比形状，不比值：录制器把正文/命令/路径都脱敏成 `<text:length=N>` 之类的占位符，
 * 值差异没有意义；真正会导致适配器静默丢字段的是「字段新增/删除/改名/类型变化」。
 *
 * 输入：`wire.jsonl` 或其所在目录（旧/新各一份）。
 * 输出：Markdown 报告（默认）或 `--json`；`--fail-on-change` 时存在差异退出码 1。
 *
 * 用法：
 *   node scripts/engine-wire-diff.mjs --old test/snapshots/kimi/basic-turn --new /tmp/new
 *   node scripts/engine-wire-diff.mjs --old old/wire.jsonl --new new/wire.jsonl --json
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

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

function frameLabel(record, value) {
  if (record.channel === 'http') {
    const method = String(record.method ?? value?.method ?? '?');
    const path = String(record.path ?? value?.path ?? '?');
    return `${record.direction ?? '?'}:http:${method} ${path}`;
  }
  const type =
    (typeof value?.type === 'string' && value.type) ||
    (typeof value?.method === 'string' && value.method) ||
    (typeof value?.event === 'string' && value.event) ||
    '?';
  return `${record.direction ?? '?'}:${record.channel ?? '?'}:${type}`;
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
    for (const [key, child] of shape.fields) flatten(child, `${path}.${key}`, out);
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

export function diffStructures(oldStructure, newStructure) {
  const labels = new Set([...oldStructure.keys(), ...newStructure.keys()]);
  const frames = [];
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
    // 同一叶子名在一侧消失、另一侧出现 → 疑似搬家；只提示，不判定。
    for (const path of added) {
      const leaf = path.split('.').pop();
      const candidate = removed.find((oldPath) => oldPath.split('.').pop() === leaf);
      if (candidate !== undefined) {
        const change = changes.find((item) => item.path === path && item.change === 'added');
        if (change !== undefined) change.movedFrom = candidate;
      }
    }
    if (changes.length > 0) frames.push({ label, changes });
  }
  return frames;
}

export function summarize(diff) {
  const summary = { added: 0, removed: 0, 'type-changed': 0, moved: 0, frames: diff.length };
  for (const frame of diff) {
    for (const change of frame.changes) {
      summary[change.change] += 1;
      if (change.movedFrom !== undefined) summary.moved += 1;
    }
  }
  return summary;
}

export function formatMarkdown(report) {
  const lines = [
    '# 引擎 wire 结构差异',
    '',
    `- old: \`${report.oldPath}\``,
    `- new: \`${report.newPath}\``,
    `- 旧帧 ${report.oldFrames} / 新帧 ${report.newFrames}（跳过坏行 ${report.skipped}）`,
    `- 汇总：新增 ${report.summary.added} / 删除 ${report.summary.removed} / 类型变化 ${report.summary['type-changed']} / 疑似搬家 ${report.summary.moved}`,
    '',
  ];
  if (report.frames.length === 0) {
    lines.push('结构一致：未发现字段新增、删除或类型变化。');
    return lines.join('\n');
  }
  for (const frame of report.frames) {
    lines.push(`## ${frame.label}`, '', '| 变化 | 路径 | 旧 | 新 |', '| --- | --- | --- | --- |');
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

export function buildReport(oldInput, newInput) {
  const oldPath = resolveWire(oldInput);
  const newPath = resolveWire(newInput);
  const oldWire = readWireFrames(oldPath);
  const newWire = readWireFrames(newPath);
  const frames = diffStructures(buildStructure(oldWire.frames), buildStructure(newWire.frames));
  return {
    oldPath,
    newPath,
    oldFrames: oldWire.frames.length,
    newFrames: newWire.frames.length,
    skipped: oldWire.skipped + newWire.skipped,
    summary: summarize(frames),
    frames,
  };
}

export function parseArgs(argv) {
  const args = { json: false, failOnChange: false, old: undefined, new: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--fail-on-change') args.failOnChange = true;
    else if (flag === '--old' || flag === '--new') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} 缺少路径`);
      args[flag.slice(2)] = value;
    } else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${SCRIPT}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.help || args.old === undefined || args.new === undefined) {
    console.log(`用法：node ${SCRIPT} --old <wire.jsonl|dir> --new <wire.jsonl|dir> [--json] [--fail-on-change]`);
    process.exit(args.help ? 0 : 2);
  }
  let report;
  try {
    report = buildReport(args.old, args.new);
  } catch (err) {
    console.error(`${SCRIPT}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatMarkdown(report));
  const changed = report.frames.length > 0;
  process.exit(args.failOnChange && changed ? 1 : 0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
