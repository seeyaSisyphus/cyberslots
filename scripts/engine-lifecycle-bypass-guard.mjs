#!/usr/bin/env node
/**
 * engine-lifecycle-bypass-guard — G6「生命周期内核旁路棘轮」。
 *
 * 架构文档 §3 G6：适配器不得绕过 `ToolCardRegistry` 直接构造生命周期事件；
 * 工具卡只能经 `buildToolCard` 产出，终态必须先 `settle/openAndSettle`。
 *
 * 为什么需要它：registry 的 `settle` 只做逐键 merge，能结构性地防止「终态帧把
 * 开卡时写入的 diff/locations 冲掉」（kimi 7b50f10b、dsh/omp 同族事故）。但只要
 * 适配器自己拼一张 `status: 'completed'` 的卡，registry 就被绕过，回归锚点仍在
 * 单测里，线上照样丢字段。本门禁把「终态只能经 registry」从口头约定变成可执行论断。
 *
 * 七条规则：
 *   1. **零容忍**：引擎目录下不得出现 `type: 'tool.upsert'` 事件字面量构造
 *      （注释/测试不算；共享件 `toolCard.ts` 不在扫描面）。
 *   2. **棘轮**：`buildToolCard({... status: <终态字面量 / as const / 三元 / && / ||> })`
 *      属旁路，存量记基线（`scripts/engine-lifecycle-bypass-baseline.json`），只减不增；
 *      baseline 之外新增即红，减少则提示收紧基线；同文件等量替换构造点按指纹判红。
 *   3. **棘轮**：引擎子目录内直接调用非终态 `buildToolCard(...)` 同理记基线只减不增。
 *   4. **棘轮**：引擎子目录内裸构 `{ type: 'turn.ended', ... }`（绕过 `CanonicalLifecycleKernel` / `decode*Frame`）存量记基线，只减不增（pi/dsh/antigravity 等核驱引擎为零基准）。
 *   5. **棘轮**：引擎子目录内裸构 `{ type: 'session.status', ... }` 存量记基线，只减不增。
 *   6. **棘轮（P1.2）**：引擎子目录内裸构其余任意 `IR_FRAME_KINDS` 的 `EngineEvent` 字面量
 *      （`{ type: '<irKind>', ... }`；`'error'` 需带 `source` 属性以排除 wire 错误帧），只减不增。
 *   7. **棘轮（P1.2）**：引擎子目录内直调 `compatAudit.record(..., 'unknown-event', ...)` /
 *      `TurnLifecycleKernel.applyDecodeResult`）只减不增（当前零存量）。
 *   8. **棘轮（P1.2）**：引擎子目录内直调 `*.ingest(...)`（`direct-kernel-ingest`），只减不增（P2 迁移上收时逐引擎清退）。
 *   9. **棘轮（P1.2）**：方言目录外读取 raw wire（`asRecord(...)` / `isRecord(...)` / `JSON.parse(...)`；排除 `dialect/`、`dialect*.ts`、`*WireDecoder.ts`、`dsh/{dshNormalize,protocol}.ts`），只减不增。
 *      基线由**提交树**生成（HEAD），避免并发会话的脏工作区把存量算错。
 * 明示局限（避免「结构上做不到」的过度宣称）：变量/简写/spread 传入终态、别名
 * import 包装不在静态判据内；它们由 G6 的后续棘轮或 code review 兜底。
 *
 * 扫描面：`src/main/engine/<engine>/`（含 *Adapter.ts 的目录）下所有 `.ts`，
 * 排除 `*.test.ts` / `*.spec.ts` / `fixtures/`。必须包含引擎内 helper
 * （omp/compactCard.ts 等），否则可从 helper 旁路。
 *
 * 命令：
 *   node scripts/engine-lifecycle-bypass-guard.mjs
 *   node scripts/engine-lifecycle-bypass-guard.mjs --json
 *   node scripts/engine-lifecycle-bypass-guard.mjs --selftest
 *   node scripts/engine-lifecycle-bypass-guard.mjs --update-baseline --reason <理由>
 *
 * 退出码：0 通过 / 1 违规 / 2 用法或环境错误。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = 'scripts/engine-lifecycle-bypass-baseline.json';
const TERMINAL = new Set(['completed', 'failed', 'canceled']);

const TEST_FILE_RE = /\.(test|spec)\.tsx?$/u;
const SPECIALIZED_IR_EVENT_KINDS = new Set(['tool.upsert', 'turn.ended', 'session.status']);
const DEFAULT_EXTRA_IR_FRAME_KINDS = new Set([
  'session.meta',
  'session.contextLost',
  'turn.started',
  'user.echo',
  'steer.confirmed',
  'steer.cancelled',
  'text.delta',
  'thinking.delta',
  'thinking.promote',
  'plan.update',
  'plan.document',
  'permission.request',
  'permission.resolved',
  'commands.update',
  'models.update',
  'subagents.update',
  'subagents.conflict',
  'modes.update',
  'thinking.update',
  'usage.update',
  'usage.subagent-duration',
  'swarm.update',
  'tower.update',
  'tower.members',
  'goal.update',
  'background.status',
  'background.task.upsert',
  'background.task.settled',
  'background.task.lost',
  'background.task.reset',
  'turn.retry.scheduled',
  'turn.retry.started',
  'turn.retry.recovered',
  'turn.retry.exhausted',
  'turn.retry.cancelled',
  'system.notice',
  'error',
]);

function loadExtraIrFrameKinds(root) {
  try {
    const typesSrc = readFileSync(join(root, 'src', 'main', 'engine', 'ir', 'types.ts'), 'utf8');
    const match = typesSrc.match(/export const IR_FRAME_KINDS\s*=\s*\[([\s\S]*?)\]\s*as const/u);
    if (!match) return DEFAULT_EXTRA_IR_FRAME_KINDS;
    const kinds = new Set();
    for (const m of match[1].matchAll(/'([^']+)'/gu)) {
      if (!SPECIALIZED_IR_EVENT_KINDS.has(m[1])) kinds.add(m[1]);
    }
    return kinds.size > 0 ? kinds : DEFAULT_EXTRA_IR_FRAME_KINDS;
  } catch {
    return DEFAULT_EXTRA_IR_FRAME_KINDS;
  }
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function isDialectFile(filePath) {
  return /(?:^|\/)(?:dialect(?:\/|Inbound\.ts$|\.ts$)|[a-z]+WireDecoder\.ts$|dsh\/(?:dshNormalize|protocol)\.ts$)/u.test(
    toPosix(filePath),
  );
}

function listEngineDirs(root) {
  const base = join(root, 'src', 'main', 'engine');
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const engines = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const files = readdirSync(join(base, entry.name));
      if (files.some((file) => file.endsWith('Adapter.ts'))) engines.push(join(base, entry.name));
    } catch {
      /* 读不到的目录由空扫描拒绝兜底 */
    }
  }
  return engines.sort();
}

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'fixtures' || entry.name === '__fixtures__') continue;
      out.push(...collectFiles(full));
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    if (entry.name.endsWith('.d.ts')) continue;
    if (TEST_FILE_RE.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

function propName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return undefined;
}

function findProperty(objectLiteral, name) {
  for (const prop of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (propName(prop.name) === name) return prop;
  }
  return undefined;
}

function isStringLiteral(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/** 去掉括号 / `as const` / 类型断言 / 非空断言，拿到真实表达式。 */
function unwrap(node) {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function stringValue(node) {
  const cur = unwrap(node);
  return isStringLiteral(cur) ? cur.text : undefined;
}

/** 初始化表达式是否直接/经三元/逻辑表达式携带终态字面量。 */
function hasTerminalLiteral(node) {
  const cur = unwrap(node);
  if (stringValue(cur) !== undefined && TERMINAL.has(stringValue(cur))) return true;
  if (ts.isConditionalExpression(cur)) {
    return hasTerminalLiteral(cur.whenTrue) || hasTerminalLiteral(cur.whenFalse);
  }
  if (ts.isBinaryExpression(cur)) {
    return hasTerminalLiteral(cur.left) || hasTerminalLiteral(cur.right);
  }
  return false;
}

/** `buildToolCard(...)` 与 `x.buildToolCard(...)` 都算同一构造器。 */
function calleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function normalizeSource(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

/** 扫描单个文件，返回旁路清单（不抛错，便于 selftest 直接喂源码）。 */
export function scanSource(filePath, text, extraIrKinds = DEFAULT_EXTRA_IR_FRAME_KINDS) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const inDialect = isDialectFile(filePath);
  const violations = [];
  const visit = (node) => {
    // 规则 1 / 4 / 5 / 6：裸生命周期事件字面量（tool.upsert 零容忍；turn.ended / session.status / 其余 IR_FRAME_KINDS 棘轮收敛）。
    if (ts.isObjectLiteralExpression(node)) {
      const typeProp = findProperty(node, 'type');
      const kindVal = typeProp ? stringValue(typeProp.initializer) : undefined;
      if (kindVal === 'tool.upsert') {
        violations.push({
          kind: 'raw-tool-upsert',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal === 'turn.ended') {
        violations.push({
          kind: 'raw-turn-ended',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal === 'session.status') {
        violations.push({
          kind: 'raw-session-status',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal !== undefined && extraIrKinds.has(kindVal)) {
        const isWireError = kindVal === 'error' && findProperty(node, 'source') === undefined;
        if (!isWireError) {
          violations.push({
            kind: 'raw-ir-event',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      }
    }
    // 规则 2 & 3：
    //   · 规则 2（terminal-build）：buildToolCard 首参里直接给终态（含 as const / 三元 / &&）
    //   · 规则 3（raw-build-tool-card）：引擎子目录内直接调用 buildToolCard(...)（零基线，须走 ToolCardController / CanonicalLifecycleKernel）
    if (ts.isCallExpression(node)) {
      const fnName = calleeName(node.expression);
      if (fnName === 'buildToolCard') {
        const first = node.arguments[0];
        const statusProp = first && ts.isObjectLiteralExpression(first) ? findProperty(first, 'status') : undefined;
        if (statusProp && hasTerminalLiteral(statusProp.initializer)) {
          violations.push({
            kind: 'terminal-build',
            line: lineOf(source, statusProp.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        } else {
          violations.push({
            kind: 'raw-build-tool-card',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      } else if (
        (fnName === 'record' && node.arguments.length >= 2 && stringValue(node.arguments[1]) === 'unknown-event') ||
        (fnName === 'ompAudit' && node.arguments.length >= 1 && stringValue(node.arguments[0]) === 'unknown-event')
      ) {
        // 规则 7：引擎子目录内不得直接 record(..., 'unknown-event', ...) 绕过 DialectFrameCatalog / reportProtocolIssue。
        violations.push({
          kind: 'raw-unknown-event-audit',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (fnName === 'ingest') {
        violations.push({
          kind: 'direct-kernel-ingest',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (
        !inDialect &&
        (fnName === 'asRecord' ||
          fnName === 'isRecord' ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'JSON' &&
            fnName === 'parse'))
      ) {
        violations.push({
          kind: 'raw-wire-outside-dialect',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations.sort((a, b) => a.line - b.line);
}

function lineOf(source, pos) {
  const { line } = source.getLineAndCharacterOfPosition(pos);
  return line + 1;
}

/** 读基线；缺失 = 空基线（零容忍存量）。 */
export function readBaseline(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8'));
    const files = parsed && typeof parsed.files === 'object' && parsed.files !== null ? parsed.files : {};
    return { version: 1, ...parsed, files };
  } catch {
    return { version: 1, files: {} };
  }
}

/** 扫描整个仓库，返回按文件聚合的计数与违规。 */
export function evaluate(root, baseline = readBaseline(root)) {
  const engines = listEngineDirs(root);
  const extraIrKinds = loadExtraIrFrameKinds(root);
  const counts = new Map();
  const violations = [];
  let scanned = 0;
  for (const engineDir of engines) {
    for (const file of collectFiles(engineDir)) {
      scanned += 1;
      const rel = toPosix(relative(root, file));
      const findings = scanSource(file, readFileSync(file, 'utf8'), extraIrKinds);
      const raw = findings.filter((item) => item.kind === 'raw-tool-upsert').length;
      const terminal = findings.filter((item) => item.kind === 'terminal-build').length;
      const rawBuild = findings.filter((item) => item.kind === 'raw-build-tool-card').length;
      const rawTurnEnded = findings.filter((item) => item.kind === 'raw-turn-ended').length;
      const rawSessionStatus = findings.filter((item) => item.kind === 'raw-session-status').length;
      const rawIrEvent = findings.filter((item) => item.kind === 'raw-ir-event').length;
      const rawUnknownEventAudit = findings.filter((item) => item.kind === 'raw-unknown-event-audit').length;
      const directIngest = findings.filter((item) => item.kind === 'direct-kernel-ingest').length;
      const rawWireRead = findings.filter((item) => item.kind === 'raw-wire-outside-dialect').length;
      const fingerprint = findings.length
        ? createHash('sha256')
            .update(findings.map((item) => item.text).sort().join('\n'))
            .digest('hex')
            .slice(0, 16)
        : '';
      const currentTotal =
        raw +
        terminal +
        rawBuild +
        rawTurnEnded +
        rawSessionStatus +
        rawIrEvent +
        rawUnknownEventAudit +
        directIngest +
        rawWireRead;
      if (currentTotal > 0) {
        counts.set(rel, {
          raw,
          terminal,
          rawBuild,
          rawTurnEnded,
          rawSessionStatus,
          rawIrEvent,
          rawUnknownEventAudit,
          directIngest,
          rawWireRead,
          fingerprint,
        });
      }
      if (raw > 0) {
        for (const finding of findings.filter((item) => item.kind === 'raw-tool-upsert')) {
          violations.push({ file: rel, ...finding, rule: 'raw-tool-upsert' });
        }
      }
      const allowed = baseline.files[rel] ?? {
        raw: 0,
        terminal: 0,
        rawBuild: 0,
        rawTurnEnded: 0,
        rawSessionStatus: 0,
        rawIrEvent: 0,
        rawUnknownEventAudit: 0,
        directIngest: 0,
        rawWireRead: 0,
      };
      if (terminal > (allowed.terminal ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'terminal-build')) {
          violations.push({ file: rel, ...finding, rule: 'terminal-build' });
        }
      }
      if (rawBuild > (allowed.rawBuild ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-build-tool-card')) {
          violations.push({ file: rel, ...finding, rule: 'raw-build-tool-card' });
        }
      }
      if (rawTurnEnded > (allowed.rawTurnEnded ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-turn-ended')) {
          violations.push({ file: rel, ...finding, rule: 'raw-turn-ended' });
        }
      }
      if (rawSessionStatus > (allowed.rawSessionStatus ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-session-status')) {
          violations.push({ file: rel, ...finding, rule: 'raw-session-status' });
        }
      }
      if (rawIrEvent > (allowed.rawIrEvent ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-ir-event')) {
          violations.push({ file: rel, ...finding, rule: 'raw-ir-event' });
        }
      }
      if (rawUnknownEventAudit > (allowed.rawUnknownEventAudit ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-unknown-event-audit')) {
          violations.push({ file: rel, ...finding, rule: 'raw-unknown-event-audit' });
        }
      }
      if (directIngest > (allowed.directIngest ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'direct-kernel-ingest')) {
          violations.push({ file: rel, ...finding, rule: 'direct-kernel-ingest' });
        }
      }
      if (rawWireRead > (allowed.rawWireRead ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-wire-outside-dialect')) {
          violations.push({ file: rel, ...finding, rule: 'raw-wire-outside-dialect' });
        }
      }
      // 等量替换：计数相同但构造点指纹不同，说明用一处新旁路抵掉了一处旧旁路。
      const allowedTotal =
        (allowed.raw ?? 0) +
        (allowed.terminal ?? 0) +
        (allowed.rawBuild ?? 0) +
        (allowed.rawTurnEnded ?? 0) +
        (allowed.rawSessionStatus ?? 0) +
        (allowed.rawIrEvent ?? 0) +
        (allowed.rawUnknownEventAudit ?? 0) +
        (allowed.directIngest ?? 0) +
        (allowed.rawWireRead ?? 0);
      if (
        allowedTotal === currentTotal &&
        allowed.fingerprint !== undefined &&
        allowed.fingerprint !== fingerprint &&
        currentTotal > 0
      ) {
        violations.push({ file: rel, line: 0, rule: 'site-drift' });
      }
    }
  }
  const tighten = [];
  for (const [file, count] of Object.entries(baseline.files)) {
    const current = counts.get(file) ?? {
      raw: 0,
      terminal: 0,
      rawBuild: 0,
      rawTurnEnded: 0,
      rawSessionStatus: 0,
      rawIrEvent: 0,
      rawUnknownEventAudit: 0,
      directIngest: 0,
      rawWireRead: 0,
    };
    if (
      (count.raw ?? 0) > current.raw ||
      (count.terminal ?? 0) > current.terminal ||
      (count.rawBuild ?? 0) > current.rawBuild ||
      (count.rawTurnEnded ?? 0) > current.rawTurnEnded ||
      (count.rawSessionStatus ?? 0) > current.rawSessionStatus ||
      (count.rawIrEvent ?? 0) > current.rawIrEvent ||
      (count.rawUnknownEventAudit ?? 0) > current.rawUnknownEventAudit ||
      (count.directIngest ?? 0) > current.directIngest ||
      (count.rawWireRead ?? 0) > current.rawWireRead
    ) {
      tighten.push({ file, baseline: count, current });
    }
  }
  return { scanned, engines: engines.length, counts, violations, tighten };
}

export function formatReport(result) {
  if (result.scanned === 0) {
    return '[engine-lifecycle-guard] 违规：扫描面为空（引擎目录未发现，拒绝空转通过）';
  }
  if (result.violations.length === 0) {
    const tighten = result.tighten.length
      ? `\n  · 可收紧：${result.tighten.map((item) => item.file).join(', ')}`
      : '';
    return `[engine-lifecycle-guard] OK：${result.engines} 个引擎 / ${result.scanned} 文件，无新增生命周期旁路。${tighten}`;
  }
  return [
    '[engine-lifecycle-guard] 违规：适配器绕过了生命周期内核（G6）',
    ...result.violations.map((item) => `  · ${item.file}:${item.line} [${item.rule}]`),
    '',
    '补救：',
    '  · 引擎内请走 ToolCardController / CanonicalLifecycleKernel / reportProtocolIssue，不得直调 buildToolCard(...)、裸拼 IR 事件或直调 unknown-event 审计；',
    '  · 确属无法归 registry 的合成卡，才用 --update-baseline --accept-increase 并写机制级理由。',
  ].join('\n');
}

export function writeBaseline(root, result, reason, options = {}) {
  const previous = readBaseline(root);
  const files = {};
  for (const [file, count] of [...result.counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    files[file] = {
      raw: count.raw,
      terminal: count.terminal,
      ...(count.rawBuild ? { rawBuild: count.rawBuild } : {}),
      ...(count.rawTurnEnded ? { rawTurnEnded: count.rawTurnEnded } : {}),
      ...(count.rawSessionStatus ? { rawSessionStatus: count.rawSessionStatus } : {}),
      ...(count.rawIrEvent ? { rawIrEvent: count.rawIrEvent } : {}),
      ...(count.rawUnknownEventAudit ? { rawUnknownEventAudit: count.rawUnknownEventAudit } : {}),
      ...(count.directIngest ? { directIngest: count.directIngest } : {}),
      ...(count.rawWireRead ? { rawWireRead: count.rawWireRead } : {}),
      fingerprint: count.fingerprint,
    };
  }
  // 棘轮只许收紧：已有基线里的文件计数不得上涨；空基线才允许首次 seed。
  const seeded = Object.keys(previous.files).length === 0;
  if (!seeded && options.allowIncrease !== true) {
    for (const [file, next] of Object.entries(files)) {
      const before = previous.files[file] ?? {
        raw: 0,
        terminal: 0,
        rawBuild: 0,
        rawTurnEnded: 0,
        rawSessionStatus: 0,
        rawIrEvent: 0,
        rawUnknownEventAudit: 0,
        directIngest: 0,
        rawWireRead: 0,
      };
      const grew =
        next.raw > (before.raw ?? 0) ||
        next.terminal > (before.terminal ?? 0) ||
        (next.rawBuild ?? 0) > (before.rawBuild ?? 0) ||
        (next.rawTurnEnded ?? 0) > (before.rawTurnEnded ?? 0) ||
        (next.rawSessionStatus ?? 0) > (before.rawSessionStatus ?? 0) ||
        (next.rawIrEvent ?? 0) > (before.rawIrEvent ?? 0) ||
        (next.rawUnknownEventAudit ?? 0) > (before.rawUnknownEventAudit ?? 0) ||
        (next.directIngest ?? 0) > (before.directIngest ?? 0) ||
        (next.rawWireRead ?? 0) > (before.rawWireRead ?? 0);
      const nextTotal =
        next.raw +
        next.terminal +
        (next.rawBuild ?? 0) +
        (next.rawTurnEnded ?? 0) +
        (next.rawSessionStatus ?? 0) +
        (next.rawIrEvent ?? 0) +
        (next.rawUnknownEventAudit ?? 0) +
        (next.directIngest ?? 0) +
        (next.rawWireRead ?? 0);
      const replaced =
        !grew &&
        nextTotal > 0 &&
        next.raw === (before.raw ?? 0) &&
        next.terminal === (before.terminal ?? 0) &&
        (next.rawBuild ?? 0) === (before.rawBuild ?? 0) &&
        (next.rawTurnEnded ?? 0) === (before.rawTurnEnded ?? 0) &&
        (next.rawSessionStatus ?? 0) === (before.rawSessionStatus ?? 0) &&
        (next.rawIrEvent ?? 0) === (before.rawIrEvent ?? 0) &&
        (next.rawUnknownEventAudit ?? 0) === (before.rawUnknownEventAudit ?? 0) &&
        (next.directIngest ?? 0) === (before.directIngest ?? 0) &&
        (next.rawWireRead ?? 0) === (before.rawWireRead ?? 0) &&
        before.fingerprint !== undefined &&
        before.fingerprint !== next.fingerprint;
      if (grew || replaced) {
        throw new Error(
          `基线只许收紧：${file}（${replaced ? '等量替换构造点' : '计数上涨'}）；新增旁路请先修代码，不许放宽基线`,
        );
      }
    }
  }
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString().slice(0, 10),
    reason,
    files,
  };
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

// ------------------------------------------------------------------- selftest

function initTree() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-engine-lifecycle-'));
  const write = (rel, body) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body, 'utf8');
  };
  write('src/main/engine/fake/FakeAdapter.ts', 'export const a = 1;\n');
  write('src/main/engine/toolCard.ts', 'export const b = 2;\n');
  write('README.md', 'seed\n');
  return { dir, write };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function runSelftest() {
  const { dir, write } = initTree();
  try {
    const adapter = 'src/main/engine/fake/FakeAdapter.ts';
    const evaluateNow = () => evaluate(dir, readBaseline(dir));

    // ① 裸 tool.upsert 事件 → 红（零容忍）。
    write(adapter, "export const e = { type: 'tool.upsert', toolCallId: 'x' };\n");
    let out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-tool-upsert'), '裸 tool.upsert 必须红');

    // ② buildToolCard 直接终态 → 红（基线为空）。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), 'buildToolCard 直接终态必须红');

    // ③ 三元里的终态也算。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: ok ? 'completed' : 'failed' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), '三元终态必须红');

    // ④ ToolCardController / kernel 正常路径 → 绿；直接调用非终态 buildToolCard → 红（raw-build-tool-card）。
    write(
      adapter,
      "toolCards.emitSettle({ turnId: 1, toolCallId: 'x', mode: 'patch', status: 'completed' });\n",
    );
    out = evaluateNow();
    assert(out.violations.length === 0, 'ToolCardController 路径必须绿');
    write(
      adapter,
      "const state = toolCards.settle('x', 1, { status: 'completed' });\nbuildToolCard({ turnId: 1, toolCallId: 'x', status: state.status });\n",
    );
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-build-tool-card'), '非终态直调 buildToolCard 必须红（raw-build-tool-card）');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'in_progress' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-build-tool-card'), '开卡直调 buildToolCard 必须红（raw-build-tool-card）');

    // ⑤ 测试文件与共享件不扫。
    write(adapter, 'export const a = 1;\n');
    write('src/main/engine/fake/FakeAdapter.test.ts', "const e = { type: 'tool.upsert' };\nbuildToolCard({ turnId: 1, toolCallId: 'x' });\n");
    write('src/main/engine/toolCard.ts', "const e = { type: 'tool.upsert' };\nbuildToolCard({ turnId: 1, toolCallId: 'x' });\n");
    out = evaluateNow();
    assert(out.violations.length === 0, '测试文件与共享件不得误报');

    // ⑥ 基线棘轮：冻结 1 处后新增第 2 处 → 红；回到 1 处 → 绿。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), 'selftest 冻结');
    write(
      adapter,
      "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\nbuildToolCard({ turnId: 2, toolCallId: 'y', status: 'failed' });\n",
    );
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), '基线外新增旁路必须红');
    let refused = false;
    try {
      writeBaseline(dir, out, '试图放宽基线');
    } catch {
      refused = true;
    }
    assert(refused, '新增旁路时 update-baseline 必须拒绝（只许收紧）');
    writeBaseline(dir, out, '显式接受合成卡', { allowIncrease: true });
    assert(evaluateNow().violations.length === 0, '显式 accept-increase 后基线应覆盖新增旁路');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), '收紧回 1', { allowIncrease: true });
    out = evaluateNow();
    assert(out.violations.length === 0, '回到基线数量必须绿');

    // ⑦ 形态扩展：as const / && / 属性访问都要抓（先清基线，排除 site-drift 干扰）。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' as const });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), 'as const 终态必须红');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: ok && 'completed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), '&& 终态必须红');
    write(adapter, "toolCard.buildToolCard({ turnId: 1, toolCallId: 'x', status: 'failed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), '属性访问 buildToolCard 必须红');

    // ⑧ 等量替换：构造点换了一个但数量不变 → 红（site-drift）。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), 'selftest 站点指纹', { allowIncrease: true });
    write(adapter, "buildToolCard({ turnId: 9, toolCallId: 'z', status: 'failed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'site-drift'), '等量替换构造点必须红');

    // ⑨ 减少 → 绿（只提示收紧）。
    write(adapter, 'export const a = 1;\n');
    out = evaluateNow();
    assert(out.violations.length === 0 && out.tighten.length === 1, '减少必须绿并提示收紧');

    // ⑩ 裸 turn.ended / session.status 事件字面量（绕过 CanonicalLifecycleKernel）→ 红。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    write(adapter, "emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-turn-ended'), '裸 turn.ended 必须红');
    write(adapter, "emit({ type: 'session.status', status: 'idle' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-session-status'), '裸 session.status 必须红');

    // ⑪ 裸其余 IR_FRAME_KINDS 事件字面量 → 红；wire { type: 'error', streamId } 与 kernel.ingest({ kind: ... }) → 绿。
    write(adapter, "emit({ type: 'text.delta', turnId: 1, text: 'hi' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-ir-event'), '裸 text.delta 必须红');
    write(adapter, "emit({ type: 'error', turnId: 1, source: 'provider', message: 'boom' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-ir-event'), '裸 IR error 必须红');
    write(adapter, "const wire = { type: 'error', streamId: 's1', code: 'x' };\nkernel.applyDecodeResult(res);\n");
    assert(evaluateNow().violations.length === 0, 'wire 错误帧与 applyDecodeResult 必须绿');

    // ⑫ 直接 compatAudit.record(..., 'unknown-event', ...) / ompAudit('unknown-event', ...) → 红；reportProtocolIssue → 绿。
    write(adapter, "compatAudit.record('fake', 'unknown-event', 'evt:x', {});\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-unknown-event-audit'), '直调 unknown-event 审计必须红');
    write(adapter, "ompAudit('unknown-event', 'frame:x', {});\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-unknown-event-audit'), 'ompAudit unknown-event 必须红');
    write(adapter, "reportProtocolIssue({ kind: 'unknown', engine: 'fake', detail: 'evt:x' });\n");
    assert(evaluateNow().violations.length === 0, 'reportProtocolIssue 必须绿');

    // ⑬ P1.2：direct-kernel-ingest 与 raw-wire-outside-dialect 棘轮。
    write(adapter, "kernel.ingest({ kind: 'text.delta', turnId: 1, text: 'ok' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'direct-kernel-ingest'), '直调 kernel.ingest 超基线必须红');
    write(adapter, "const r = asRecord(raw);\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-wire-outside-dialect'), '方言目录外 asRecord 必须红');
    write(adapter, 'export const a = 1;\n');
    write('src/main/engine/fake/dialectInbound.ts', "const r = asRecord(JSON.parse('{}'));\n");
    assert(evaluateNow().violations.length === 0, '方言文件内读 raw 必须绿');

    // ⑭ 空扫描面拒绝空转。
    write(adapter, 'export const a = 1;\n');
    rmSync(join(dir, 'src', 'main', 'engine', 'fake'), { recursive: true, force: true });
    out = evaluateNow();
    assert(out.scanned === 0, '扫描面为空时 scanned=0');

    console.log('engine-lifecycle-bypass-guard selftest：14 组正/反例全部通过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------------------- main

function parseArgs(argv) {
  const args = { json: false, selftest: false, root: undefined, updateBaseline: false, acceptIncrease: false, reason: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--root') args.root = argv[++i];
    else if (flag === '--update-baseline') args.updateBaseline = true;
    else if (flag === '--accept-increase') args.acceptIncrease = true;
    else if (flag === '--reason') {
      args.reason = argv[++i];
      if (args.reason === undefined || args.reason.startsWith('--')) throw new Error('--reason 需要理由');
    } else throw new Error(`未知参数：${flag}`);
  }
  if (args.updateBaseline && (args.reason ?? '').trim() === '') {
    throw new Error('--update-baseline 必须带 --reason <机制级理由>');
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selftest) {
    runSelftest();
    return 0;
  }
  const root = resolve(args.root ?? ROOT);
  const result = evaluate(root);
  if (args.updateBaseline) {
    const payload = writeBaseline(root, result, String(args.reason).trim(), { allowIncrease: args.acceptIncrease });
    console.log(`[engine-lifecycle-guard] 基线已更新（${Object.keys(payload.files).length} 个文件）`);
    return 0;
  }
  if (result.scanned === 0) {
    console.error('[engine-lifecycle-guard] 扫描面为空：引擎目录未发现，拒绝空转通过');
    return 2;
  }
  if (args.json) console.log(JSON.stringify({ ...result, counts: Object.fromEntries(result.counts) }, null, 2));
  else console.log(formatReport(result));
  return result.violations.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`engine-lifecycle-guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
