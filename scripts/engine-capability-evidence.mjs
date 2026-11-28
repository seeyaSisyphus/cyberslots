#!/usr/bin/env node
/**
 * engine-capability-evidence — 从各引擎真机录制产物（`wire.jsonl` / `snapshot.json` / `expected.json`）
 * 独立抽取子代理统计子键的「声明 × 原始源可得性 × 夹具 IR 实证」五态对账审计。
 *
 * 绝不读取 adapter 源码推导「协议不支持」：只看真机 wire / 脱敏旁路摘要与 `expected.json`，
 * 与 `src/shared/engineCapabilities.ts` 的 `SUBAGENT_STATS_CAPABILITIES` 编译期声明独立对账。
 *
 * 五态分类：
 *   · proven         — native 且子作用域原始来源观测到，且 `expected.json` 确有产出（含 0）
 *   · unproven       — native 但现网录包缺 IR 或缺来源（细分 `source-observed-ir-missing` | `source-unobserved`）
 *   · deferred       — unsupported + `unsupportedCause === 'client-not-connected'`（延迟债）
 *   · unobserved     — unsupported + `unsupportedCause === 'protocol-absent'` 且未观测到来源
 *   · not-applicable — unsupported + `unsupportedCause === 'not-applicable'` 且未观测到来源
 *   · contradiction  — `SOURCE_ABSENT_BUT_OBSERVED`：声明 protocol-absent / not-applicable，却在子作用域真实观测到来源
 *
 * 硬错误（不可被 baseline 豁免）：
 *   1. `SOURCE_ABSENT_BUT_OBSERVED`（`contradiction`）
 *   2. `NATIVE_MAPPING_REGRESSION`（candidate 对照 live：基线 `proven` → 候选观测到来源却丢 IR）
 *   3. `EVIDENCE_SCHEMA`（空目录 / 未知引擎 / 损坏 JSONL 或 JSON）
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DEFAULT_CAPABILITIES_PATH = join(ROOT, 'src', 'shared', 'engineCapabilities.ts');
const DEFAULT_SNAPSHOTS_ROOT = join(ROOT, 'test', 'snapshots');
const DEFAULT_BASELINE_PATH = join(ROOT, 'scripts', 'engine-capability-evidence-baseline.json');

export const SUBAGENT_STATS_KEYS = Object.freeze(['totalTokens', 'totalDurationMs', 'totalToolUseCount']);
export const SUBAGENT_STATS_SCENARIOS = Object.freeze(['subagent', 'subagent-stats']);

function parseStringLiteral(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return parseStringLiteral(node.expression);
  }
  return undefined;
}

function getPropertyNameText(name) {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function parseDeclarationExpr(expr) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped) return undefined;
  if (ts.isCallExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
    const fn = unwrapped.expression.text;
    if (fn === 'N') {
      const file = parseStringLiteral(unwrapped.arguments[0]);
      const title = parseStringLiteral(unwrapped.arguments[1]);
      if (file !== undefined && title !== undefined) {
        return { state: 'native', anchor: { file, title } };
      }
    }
    if (fn === 'E') {
      const via = parseStringLiteral(unwrapped.arguments[0]);
      return { state: 'emulated', via };
    }
    if (fn === 'U') {
      const reason = parseStringLiteral(unwrapped.arguments[0]) ?? '';
      const ui = parseStringLiteral(unwrapped.arguments[1]) ?? '';
      return { state: 'unsupported', reason, ui };
    }
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const out = {};
    for (const prop of unwrapped.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const k = getPropertyNameText(prop.name);
      if (k === 'state') out.state = parseStringLiteral(prop.initializer);
      else if (k === 'reason') out.reason = parseStringLiteral(prop.initializer);
      else if (k === 'ui') out.ui = parseStringLiteral(prop.initializer);
      else if (k === 'via') out.via = parseStringLiteral(prop.initializer);
    }
    if (out.state) return out;
  }
  return undefined;
}

/** 用 TypeScript AST 读取 `SUBAGENT_STATS_CAPABILITIES`（纯只读，绝不执行 tsx 或读 adapter 源码）。 */
export function loadSubagentStatsCapabilities(capabilitiesPath = DEFAULT_CAPABILITIES_PATH) {
  if (!existsSync(capabilitiesPath)) {
    throw new Error(`EVIDENCE_SCHEMA: 找不到能力声明文件 ${capabilitiesPath}`);
  }
  const sourceText = readFileSync(capabilitiesPath, 'utf8');
  const sf = ts.createSourceFile(capabilitiesPath, sourceText, ts.ScriptTarget.Latest, true);
  let targetInit;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'SUBAGENT_STATS_CAPABILITIES') {
      targetInit = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const rootObj = unwrapExpr(targetInit);
  if (!rootObj || !ts.isObjectLiteralExpression(rootObj)) {
    throw new Error(`EVIDENCE_SCHEMA: 未能解析 ${capabilitiesPath} 中的 SUBAGENT_STATS_CAPABILITIES 对象`);
  }
  const result = {};
  for (const engProp of rootObj.properties) {
    if (!ts.isPropertyAssignment(engProp)) continue;
    const engine = getPropertyNameText(engProp.name);
    const engObj = unwrapExpr(engProp.initializer);
    if (!engine || !engObj || !ts.isObjectLiteralExpression(engObj)) continue;
    result[engine] = {};
    for (const keyProp of engObj.properties) {
      if (!ts.isPropertyAssignment(keyProp)) continue;
      const field = getPropertyNameText(keyProp.name);
      const memberObj = unwrapExpr(keyProp.initializer);
      if (!field || !memberObj || !ts.isObjectLiteralExpression(memberObj)) continue;
      let declaration;
      let unsupportedCause;
      let evidenceBinding;
      for (const mp of memberObj.properties) {
        if (!ts.isPropertyAssignment(mp)) continue;
        const mk = getPropertyNameText(mp.name);
        if (mk === 'declaration') declaration = parseDeclarationExpr(mp.initializer);
        else if (mk === 'unsupportedCause') unsupportedCause = parseStringLiteral(mp.initializer);
        else if (mk === 'evidenceBinding') evidenceBinding = parseStringLiteral(mp.initializer);
      }
      if (!declaration) {
        throw new Error(`EVIDENCE_SCHEMA: ${engine}.${field} declaration 解析失败`);
      }
      result[engine][field] = {
        declaration,
        ...(unsupportedCause ? { unsupportedCause } : {}),
        evidenceBinding: evidenceBinding ?? '',
      };
    }
  }
  return result;
}

/** 从 `SUBAGENT_STATS_CAPABILITIES` AST 判断某引擎是否已声明（用于区分合成测试引擎 vs 真实引擎）。 */
export function hasSubagentStatsDeclaration(engine, capabilitiesPath = DEFAULT_CAPABILITIES_PATH) {
  if (typeof engine !== 'string' || engine.trim() === '') return false;
  const table = loadSubagentStatsCapabilities(capabilitiesPath);
  return Object.prototype.hasOwnProperty.call(table, engine);
}

function readWireJsonlStrict(wirePath) {
  const raw = readFileSync(wirePath, 'utf8');
  const frames = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('非对象 JSON 行');
      }
      frames.push(parsed);
    } catch (err) {
      throw new Error(`EVIDENCE_SCHEMA: wire.jsonl 第 ${i + 1} 行 JSON 损坏（${err instanceof Error ? err.message : String(err)}）`);
    }
  }
  return frames;
}

function readJsonStrict(filePath, label) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`EVIDENCE_SCHEMA: 无法读取 ${label} (${filePath})：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`EVIDENCE_SCHEMA: ${label} JSON 损坏 (${filePath})：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 三态 `expected.json` 解析器：兼容标准对象（`messages[]` + `events[]`）、`omp` 摘要对象、
 * `opencode` 事件数组，提取子代理卡上的 `subagent.stats` 数值键产出状态（严格区分 `0` 与 `undefined`）。
 */
export function collectExpectedSubagentStats(expected) {
  const found = {
    totalTokens: false,
    totalDurationMs: false,
    totalToolUseCount: false,
    values: {},
    cardCount: 0,
  };
  const inspectStats = (stats) => {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return;
    for (const key of SUBAGENT_STATS_KEYS) {
      if (typeof stats[key] === 'number' && Number.isFinite(stats[key])) {
        found[key] = true;
        found.values[key] = stats[key];
      }
    }
  };
  const seenSubs = new WeakSet();
  const visitedNodes = new WeakSet();
  const walkNode = (node) => {
    if (!node || typeof node !== 'object') return;
    if (visitedNodes.has(node)) return;
    visitedNodes.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walkNode(item);
      return;
    }
    const sub =
      node.content?.subagent && typeof node.content.subagent === 'object'
        ? node.content.subagent
        : node.subagent && typeof node.subagent === 'object'
          ? node.subagent
          : undefined;
    if (sub && !seenSubs.has(sub)) {
      seenSubs.add(sub);
      found.cardCount += 1;
      inspectStats(sub.stats);
    }
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') walkNode(val);
    }
  };
  walkNode(expected);
  return found;
}

function hasFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function extractKimiRawEvidence(frames) {
  const childAgentIds = new Set();
  const childTurnIds = new Set();

  const collectRefs = (refs) => {
    if (!Array.isArray(refs)) return;
    for (const r of refs) {
      if (r && typeof r === 'object' && r.role === 'child' && typeof r.agent_id === 'string' && r.agent_id) {
        childAgentIds.add(r.agent_id);
      }
    }
  };

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (typeof p.agent_id === 'string' && p.agent_id !== '' && p.agent_id !== 'main') {
      childAgentIds.add(p.agent_id);
    }
    if (p.type === 'task' && p.kind === 'subagent' && typeof p.child_agent_id === 'string' && p.child_agent_id) {
      childAgentIds.add(p.child_agent_id);
    }
    collectRefs(p.agent_refs);
    collectRefs(p.item?.agent_refs);
    collectRefs(p.set?.agent_refs);
  }

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (typeof p.agent_id === 'string' && childAgentIds.has(p.agent_id)) {
      const tid = p.turn_id ?? p.turn?.turn_id;
      if (typeof tid === 'string' && tid) childTurnIds.add(tid);
    }
  }

  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;

  const hasUsageNumbers = (usage) => {
    if (!usage || typeof usage !== 'object') return false;
    return (
      hasFiniteNumber(usage.input_other) ||
      hasFiniteNumber(usage.input_cache_read) ||
      hasFiniteNumber(usage.input_cache_creation) ||
      hasFiniteNumber(usage.output) ||
      hasFiniteNumber(usage.total) ||
      hasFiniteNumber(usage.total_tokens)
    );
  };

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (p.agent_id === 'main') continue;
    const isChild =
      (typeof p.agent_id === 'string' && childAgentIds.has(p.agent_id)) ||
      (p.agent_id === undefined &&
        ((typeof p.turn_id === 'string' && childTurnIds.has(p.turn_id)) ||
          (typeof p.turn?.turn_id === 'string' && childTurnIds.has(p.turn.turn_id))));
    if (!isChild) continue;

    if (p.type === 'turn.updated' || p.type === 'turn.ended') {
      if (hasUsageNumbers(p.usage) || hasUsageNumbers(p.step?.usage) || hasUsageNumbers(p.turn?.usage)) {
        hasTokens = true;
      }
      if (
        hasFiniteNumber(p.turn?.duration_ms) ||
        hasFiniteNumber(p.turn?.durationMs) ||
        hasFiniteNumber(p.duration_ms) ||
        hasFiniteNumber(p.durationMs) ||
        hasFiniteNumber(p.step?.duration_ms)
      ) {
        hasDuration = true;
      }
    }
    if ((p.type === 'item.started' || p.type === 'item.ended') && p.item?.type === 'tool_call') {
      hasTools = true;
    }
  }

  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
    childScopeCount: childAgentIds.size,
  };
}

function extractCodexRawEvidence(frames) {
  const parentThreadIds = new Set();
  const childThreadIds = new Set();
  const forkedThreadIds = new Set();

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (p.method === 'thread/started') {
      const th = p.params?.thread;
      if (th && typeof th.id === 'string' && th.id) {
        if (th.forkedFromId != null) {
          forkedThreadIds.add(th.id);
        } else if (th.parentThreadId != null) {
          childThreadIds.add(th.id);
        } else if (parentThreadIds.size === 0) {
          parentThreadIds.add(th.id);
        }
      }
    }
    if (p.result?.thread && typeof p.result.thread.id === 'string' && p.result.thread.id) {
      if (p.result.thread.forkedFromId != null) {
        forkedThreadIds.add(p.result.thread.id);
      } else if (p.result.thread.parentThreadId == null && parentThreadIds.size === 0) {
        parentThreadIds.add(p.result.thread.id);
      }
    }
    const item = p.params?.item;
    if (item && typeof item === 'object') {
      if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.agentThreadId) {
        childThreadIds.add(item.agentThreadId);
      }
      if (item.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) {
        for (const id of item.receiverThreadIds) {
          if (typeof id === 'string' && id) childThreadIds.add(id);
        }
      }
    }
  }

  // Also check thread/started parentThreadIdless sub-threads once parent is known (excluding forked threads)
  for (const frame of frames) {
    const p = frame?.payload;
    if (p?.method === 'thread/started') {
      const th = p.params?.thread;
      if (
        th &&
        typeof th.id === 'string' &&
        th.forkedFromId == null &&
        !forkedThreadIds.has(th.id) &&
        !parentThreadIds.has(th.id)
      ) {
        childThreadIds.add(th.id);
      }
    }
  }
  for (const fid of forkedThreadIds) childThreadIds.delete(fid);

  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;
  const nonToolItemTypes = new Set([
    'agentMessage',
    'reasoning',
    'userMessage',
    'subAgentActivity',
    'collabAgentToolCall',
    'plan',
    'contextCompaction',
    'turnDiff',
    'enteredReviewMode',
    'exitedReviewMode',
  ]);

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    const tid = p.params?.threadId;
    if (typeof tid !== 'string' || !childThreadIds.has(tid) || parentThreadIds.has(tid) || forkedThreadIds.has(tid)) {
      continue;
    }

    if (p.method === 'thread/tokenUsage/updated' && p.params?.tokenUsage && typeof p.params.tokenUsage === 'object') {
      hasTokens = true;
    }
    if (p.method === 'turn/completed' && hasFiniteNumber(p.params?.turn?.durationMs)) {
      hasDuration = true;
    }
    if (
      (p.method === 'item/started' || p.method === 'item/completed') &&
      typeof p.params?.item?.type === 'string' &&
      !nonToolItemTypes.has(p.params.item.type)
    ) {
      hasTools = true;
    }
  }

  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
    childScopeCount: childThreadIds.size,
  };
}

function extractDshRawEvidence(frames) {
  const childIds = new Set();
  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (typeof p.streamId === 'string' && p.streamId.startsWith('subfollow:')) {
      const cid = p.streamId.slice('subfollow:'.length);
      if (cid) childIds.add(cid);
    }
    if (p.value?.type === 'event' && p.value.event?.type === 'subagent/catalog') {
      const cid = p.value.event.data?.childId;
      if (typeof cid === 'string' && cid) childIds.add(cid);
    }
    if (p.value?.type === 'event' && p.value.event?.type === 'user/message') {
      const src = p.value.event.data?.source;
      if (src?.kind === 'subagent-settled' && typeof src.senderSessionId === 'string' && src.senderSessionId) {
        childIds.add(src.senderSessionId);
      }
    }
  }

  const childRpcIds = new Set();
  for (const frame of frames) {
    if (frame?.channel !== 'http' || frame?.direction !== 'out') continue;
    const p = frame.payload;
    if (!p || typeof p !== 'object' || !String(p.url ?? '').includes('/api/session/projections')) continue;
    const reqSid = p.body?.payload?.args?.request?.sessionId ?? p.body?.sessionId;
    if (typeof reqSid === 'string' && childIds.has(reqSid) && typeof p.body?.rpcId === 'string') {
      childRpcIds.add(p.body.rpcId);
    }
  }

  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;

  const inspectProjectionValues = (values) => {
    if (!values || typeof values !== 'object') return;
    const tu = values.tokenUsage;
    if (tu && typeof tu === 'object') {
      const sum =
        Number(tu.uncachedInputTokens ?? 0) +
        Number(tu.cacheReadTokens ?? 0) +
        Number(tu.cacheWriteTokens ?? 0) +
        Number(tu.outputTokens ?? 0);
      if (sum > 0) hasTokens = true;
    }
    const ss = values.sessionStats;
    if (ss && typeof ss === 'object' && hasFiniteNumber(ss.toolCalls)) {
      hasTools = true;
    }
    const settledMs = values.subagentTiming?.settledMs;
    if (
      (hasFiniteNumber(settledMs) && settledMs > 0) ||
      (hasFiniteNumber(ss?.llmMs) && ss.llmMs > 0) ||
      (hasFiniteNumber(ss?.toolMs) && ss.toolMs > 0)
    ) {
      hasDuration = true;
    }
  };

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (
      frame?.channel === 'http' &&
      frame?.direction === 'in' &&
      String(p.url ?? '').includes('/api/session/projections') &&
      (p.status === 200 || p.body?.result?.ok === true) &&
      typeof p.body?.rpcId === 'string' &&
      childRpcIds.has(p.body.rpcId)
    ) {
      inspectProjectionValues(p.body?.result?.value?.values);
    }
    if (
      typeof p.streamId === 'string' &&
      p.streamId.startsWith('subfollow:') &&
      childIds.has(p.streamId.slice('subfollow:'.length)) &&
      p.value?.type === 'snapshot'
    ) {
      inspectProjectionValues(p.value?.projections?.values);
    }
  }

  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
    childScopeCount: childIds.size,
  };
}

function extractClaudeRawEvidence(frames) {
  const subagentToolCallIds = new Set();
  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'assistant' && Array.isArray(p.message?.content)) {
      for (const block of p.message.content) {
        if (
          block &&
          typeof block === 'object' &&
          block.type === 'tool_use' &&
          (block.name === 'Task' || block.name === 'Agent') &&
          typeof block.id === 'string' &&
          block.id
        ) {
          subagentToolCallIds.add(block.id);
        }
      }
    }
    if (
      p.type === 'stream_event' &&
      p.event?.type === 'content_block_start' &&
      p.event?.content_block?.type === 'tool_use' &&
      (p.event.content_block.name === 'Task' || p.event.content_block.name === 'Agent') &&
      typeof p.event.content_block.id === 'string' &&
      p.event.content_block.id
    ) {
      subagentToolCallIds.add(p.event.content_block.id);
    }
    if (
      p.type === 'system' &&
      p.subtype === 'task_started' &&
      typeof p.tool_use_id === 'string' &&
      p.tool_use_id
    ) {
      subagentToolCallIds.add(p.tool_use_id);
    }
  }

  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;
  for (const frame of frames) {
    const p = frame?.payload;
    const tur = p?.tool_use_result;
    if (!tur || typeof tur !== 'object' || Array.isArray(tur)) continue;
    const linkedIds = [];
    if (Array.isArray(p.message?.content)) {
      for (const block of p.message.content) {
        if (block && typeof block === 'object' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          linkedIds.push(block.tool_use_id);
        }
      }
    }
    if (Array.isArray(p.tool_result_meta)) {
      for (const m of p.tool_result_meta) {
        if (m && typeof m === 'object' && typeof m.id === 'string') linkedIds.push(m.id);
      }
    }
    const linkedToSubagent = linkedIds.some((id) => subagentToolCallIds.has(id));
    const hasAgentMeta =
      (typeof tur.agentId === 'string' && tur.agentId.trim() !== '') ||
      (typeof tur.agentType === 'string' && tur.agentType.trim() !== '');
    if (!linkedToSubagent && !hasAgentMeta) continue;
    if (hasFiniteNumber(tur.totalTokens)) hasTokens = true;
    if (hasFiniteNumber(tur.totalDurationMs)) hasDuration = true;
    if (hasFiniteNumber(tur.totalToolUseCount)) hasTools = true;
  }
  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
  };
}

function extractOmpRawEvidence(frames) {
  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;
  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object' || p.type !== 'subagent_progress') continue;
    const progress = p.payload?.progress;
    if (!progress || typeof progress !== 'object') continue;
    if (hasFiniteNumber(progress.tokens)) hasTokens = true;
    if (hasFiniteNumber(progress.durationMs)) hasDuration = true;
    if (hasFiniteNumber(progress.toolCount)) hasTools = true;
  }
  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
  };
}

function extractOpencodeRawEvidence(frames) {
  const childSessionIds = new Set();
  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object' || p.type !== 'session.created') continue;
    const data = p.data;
    if (
      data &&
      typeof data.parentID === 'string' &&
      data.parentID !== '' &&
      typeof data.sessionID === 'string' &&
      data.sessionID !== ''
    ) {
      childSessionIds.add(data.sessionID);
    }
  }

  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;

  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    const sid = p.data?.sessionID;
    if (typeof sid !== 'string' || !childSessionIds.has(sid)) continue;
    if (p.type === 'session.step.ended' || p.type === 'session.usage.updated') {
      const t = p.data?.tokens ?? p.data?.usage ?? p.usage;
      if (
        t &&
        typeof t === 'object' &&
        (hasFiniteNumber(t.input) ||
          hasFiniteNumber(t.output) ||
          hasFiniteNumber(t.reasoning) ||
          hasFiniteNumber(t.total) ||
          hasFiniteNumber(t.totalTokens) ||
          hasFiniteNumber(t.total_tokens) ||
          hasFiniteNumber(t.inputTokens) ||
          hasFiniteNumber(t.outputTokens) ||
          hasFiniteNumber(t.cache?.read) ||
          hasFiniteNumber(t.cache?.write))
      ) {
        hasTokens = true;
      }
    }
    if (typeof p.type === 'string' && p.type.startsWith('session.tool.')) {
      hasTools = true;
    }
    if (
      p.type === 'session.step.ended' ||
      p.type === 'session.idle' ||
      (typeof p.type === 'string' && p.type.startsWith('session.execution.'))
    ) {
      if (hasFiniteNumber(p.data?.durationMs) || hasFiniteNumber(p.data?.duration_ms)) {
        hasDuration = true;
      }
    }
  }

  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
    childScopeCount: childSessionIds.size,
  };
}

function extractAntigravityRawEvidence(_frames, snapshot) {
  // 绝不把 ACP 父回合 `result.usage` 当作子代理证据：只看脱敏 `snapshot.sideChannelSchema`。
  const rawSchemas = Array.isArray(snapshot?.sideChannelSchema)
    ? snapshot.sideChannelSchema
    : snapshot?.sideChannelSchema && typeof snapshot.sideChannelSchema === 'object'
      ? [snapshot.sideChannelSchema]
      : [];
  const brainEntry = rawSchemas.find((item) => item && item.binding === 'antigravity.subagent.brain');
  if (!brainEntry) {
    return {
      applicable: true,
      totalTokens: { observed: false },
      totalDurationMs: { observed: false },
      totalToolUseCount: { observed: false },
    };
  }
  const keys = new Set(
    Array.isArray(brainEntry.keyPaths)
      ? brainEntry.keyPaths
      : Array.isArray(brainEntry.keys)
        ? brainEntry.keys
        : [],
  );
  const metrics = brainEntry.metrics && typeof brainEntry.metrics === 'object' ? brainEntry.metrics : {};
  const hasTokens =
    Number(metrics.stepMetricCount ?? 0) > 0 || keys.has('input_tokens') || keys.has('output_tokens');
  const hasDuration = Number(metrics.timestampCount ?? 0) >= 2;
  const hasTools = Number(metrics.toolCallCount ?? 0) > 0 || (hasTokens && keys.has('tool_calls'));
  return {
    applicable: true,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
    sideChannelObserved: true,
  };
}

function extractPiRawEvidence(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return {
      applicable: false,
      totalTokens: { observed: false },
      totalDurationMs: { observed: false },
      totalToolUseCount: { observed: false },
    };
  }
  let hasTokens = false;
  let hasDuration = false;
  let hasTools = false;
  let subagentObserved = false;
  for (const frame of frames) {
    const p = frame?.payload;
    if (!p || typeof p !== 'object') continue;
    const progress = p.type === 'subagent_progress' ? (p.payload?.progress ?? p.progress) : undefined;
    const stats = p.subagent?.stats ?? p.content?.subagent?.stats;
    if (
      p.type === 'subagent_progress' ||
      p.type === 'agent_start' ||
      (p.subagent && typeof p.subagent === 'object') ||
      (p.content?.subagent && typeof p.content.subagent === 'object')
    ) {
      subagentObserved = true;
    }
    for (const bag of [progress, stats]) {
      if (!bag || typeof bag !== 'object') continue;
      if (hasFiniteNumber(bag.tokens) || hasFiniteNumber(bag.totalTokens)) hasTokens = true;
      if (hasFiniteNumber(bag.durationMs) || hasFiniteNumber(bag.totalDurationMs)) hasDuration = true;
      if (hasFiniteNumber(bag.toolCount) || hasFiniteNumber(bag.totalToolUseCount)) hasTools = true;
    }
  }
  return {
    applicable: subagentObserved,
    totalTokens: { observed: hasTokens },
    totalDurationMs: { observed: hasDuration },
    totalToolUseCount: { observed: hasTools },
  };
}

/** 按引擎从真实录制产物抽取子作用域原始统计来源信号（绝不跨作用域污染）。 */
export function extractSubagentRawEvidence(engine, frames, snapshot = {}) {
  switch (engine) {
    case 'kimi':
      return extractKimiRawEvidence(frames);
    case 'codex':
      return extractCodexRawEvidence(frames);
    case 'dsh':
      return extractDshRawEvidence(frames);
    case 'claude':
      return extractClaudeRawEvidence(frames);
    case 'omp':
      return extractOmpRawEvidence(frames);
    case 'opencode':
      return extractOpencodeRawEvidence(frames);
    case 'antigravity':
      return extractAntigravityRawEvidence(frames, snapshot);
    case 'pi':
      return extractPiRawEvidence(frames);
    default:
      throw new Error(`EVIDENCE_SCHEMA: 未知引擎 ${String(engine)}`);
  }
}

function classifyMember({
  engine,
  field,
  memberDecl,
  rawObserved,
  irPresent,
  expectedPresent = false,
  expectedForObserved = undefined,
  sideChannelPresent = false,
}) {
  const decl = memberDecl?.declaration;
  if (!decl) {
    throw new Error(`EVIDENCE_SCHEMA: ${engine}.${field} 缺少 declaration`);
  }
  const key = `${engine}.${field}`;
  const common = {
    key,
    engine,
    field,
    expectedPresent: Boolean(expectedPresent),
    ...(expectedForObserved !== undefined ? { expectedForObserved: Boolean(expectedForObserved) } : {}),
    sideChannelPresent: Boolean(sideChannelPresent),
    evidenceBinding: memberDecl.evidenceBinding,
  };
  if (decl.state === 'native') {
    if (rawObserved && irPresent) {
      return {
        ...common,
        status: 'proven',
        subStatus: 'proven',
        observed: true,
        irPresent: true,
      };
    }
    const subStatus = rawObserved ? 'source-observed-ir-missing' : 'source-unobserved';
    return {
      ...common,
      status: 'unproven',
      subStatus,
      observed: rawObserved,
      irPresent,
    };
  }
  const cause = memberDecl.unsupportedCause;
  if (cause === 'client-not-connected') {
    return {
      ...common,
      status: 'deferred',
      unsupportedCause: cause,
      observed: rawObserved,
      irPresent,
    };
  }
  if (cause === 'protocol-absent' || cause === 'not-applicable') {
    if (rawObserved) {
      return {
        ...common,
        status: 'contradiction',
        code: 'SOURCE_ABSENT_BUT_OBSERVED',
        unsupportedCause: cause,
        observed: true,
        irPresent,
        detail: `${key} 声明 ${cause}，但在子代理作用域实际观测到来源信号（${memberDecl.evidenceBinding}）`,
      };
    }
    return {
      ...common,
      status: cause === 'not-applicable' ? 'not-applicable' : 'unobserved',
      unsupportedCause: cause,
      observed: false,
      irPresent,
    };
  }
  throw new Error(`EVIDENCE_SCHEMA: ${key} unsupportedCause 非法（${String(cause)}）`);
}

function isActiveSideChannelError(item) {
  const err = item && typeof item === 'object' && 'error' in item ? item.error : item;
  if (!err) return false;
  if (typeof err !== 'object') return true;
  if ('malformedLines' in err || 'readErrors' in err) {
    return Number(err.malformedLines ?? 0) > 0 || Number(err.readErrors ?? 0) > 0;
  }
  return true;
}

function collectSideChannelErrors(report, engine = undefined) {
  const out = [];
  const seen = new Set();
  const pushIfNew = (item) => {
    if (!isActiveSideChannelError(item)) return;
    if (engine && item?.engine && item.engine !== engine) return;
    const errObj = item?.error ?? item;
    const sig = `${item?.engine ?? ''}:${item?.scenario ?? ''}:${JSON.stringify(errObj)}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push(item);
  };
  for (const item of report?.sideChannelErrors ?? []) pushIfNew(item);
  for (const e of report?.scannedEngines ?? []) {
    for (const item of e?.sideChannelErrors ?? []) pushIfNew({ engine: e.engine, ...item });
  }
  return out;
}

/** 对给定快照目录执行全引擎 / 单引擎能力证据独立审计。 */
export function auditCapabilityEvidence({
  snapshotsRoot = DEFAULT_SNAPSHOTS_ROOT,
  engine = undefined,
  scenario = undefined,
  scenarios = undefined,
  capabilitiesPath = DEFAULT_CAPABILITIES_PATH,
  declarations = undefined,
  allowMissingScenario = false,
} = {}) {
  const table = declarations ?? loadSubagentStatsCapabilities(capabilitiesPath);
  const allDeclaredEngines = Object.keys(table);
  if (engine !== undefined && !table[engine]) {
    throw new Error(`EVIDENCE_SCHEMA: 未知引擎 ${String(engine)}（已声明：${allDeclaredEngines.join(', ')}）`);
  }
  if (!existsSync(snapshotsRoot)) {
    throw new Error(`EVIDENCE_SCHEMA: 快照目录不存在 ${snapshotsRoot}`);
  }

  let targetScenarios;
  if (scenario !== undefined) {
    if (typeof scenario !== 'string' || scenario.trim() === '') {
      throw new Error(`EVIDENCE_SCHEMA: --scenario 非法（${String(scenario)}）`);
    }
    targetScenarios = [scenario.trim()];
  } else if (Array.isArray(scenarios) && scenarios.length > 0) {
    targetScenarios = scenarios;
  } else {
    targetScenarios = [...SUBAGENT_STATS_SCENARIOS];
  }
  const scenarioLabel = targetScenarios.join('+');
  const targetEngines = engine !== undefined ? [engine] : allDeclaredEngines;

  const emptySkippedResult = (missing, reason) => ({
    snapshotsRoot,
    scenario: scenarioLabel,
    skipped: true,
    reason,
    scannedEngines: [],
    missingEngines: missing,
    members: [],
    proven: [],
    unproven: [],
    deferred: [],
    unobserved: [],
    notApplicable: [],
    contradictions: [],
    sideChannelErrors: [],
    counts: { totalMembers: 0, proven: 0, unproven: 0, deferred: 0, unobserved: 0, notApplicable: 0, contradiction: 0 },
  });

  const entriesOnDisk = readdirSync(snapshotsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (entriesOnDisk.length === 0) {
    if (allowMissingScenario) {
      return emptySkippedResult([...targetEngines], `${snapshotsRoot} 为空目录`);
    }
    throw new Error(`EVIDENCE_SCHEMA: 快照目录为空 ${snapshotsRoot}`);
  }

  const members = [];
  const scannedEngines = [];
  const missingEngines = [];
  let deferredPiEntry = null;

  const emitPiNoSubagent = (eng, engineDecl) => {
    scannedEngines.push({
      engine: eng,
      present: false,
      notApplicable: true,
      scenarios: [],
      expectedPresent: false,
      sideChannelPresent: false,
    });
    const raw = extractSubagentRawEvidence(eng, [], {});
    for (const field of SUBAGENT_STATS_KEYS) {
      members.push(
        classifyMember({
          engine: eng,
          field,
          memberDecl: engineDecl[field],
          rawObserved: raw[field].observed,
          irPresent: false,
          expectedPresent: false,
          sideChannelPresent: false,
        }),
      );
    }
  };

  for (const eng of targetEngines) {
    const engineDecl = table[eng];
    const scenarioEntries = [];
    for (const scenName of targetScenarios) {
      const nestedDir = join(snapshotsRoot, eng, scenName);
      const flatDir = engine !== undefined && !existsSync(nestedDir) ? join(snapshotsRoot, scenName) : undefined;
      const scenarioDir = existsSync(nestedDir) ? nestedDir : flatDir && existsSync(flatDir) ? flatDir : undefined;
      if (scenarioDir) scenarioEntries.push({ scenario: scenName, dir: scenarioDir });
    }
    const isPiNoSubagent =
      eng === 'pi' &&
      scenarioEntries.length === 0 &&
      SUBAGENT_STATS_KEYS.every((f) => engineDecl[f]?.unsupportedCause === 'not-applicable');

    if (isPiNoSubagent) {
      // 多引擎且 allowMissingScenario 时延迟 emit pi：避免仅因 pi=not-applicable 把全无 subagent 目录误判为非空。
      if (engine === undefined && allowMissingScenario) {
        deferredPiEntry = { engine: eng, engineDecl };
      } else {
        emitPiNoSubagent(eng, engineDecl);
      }
      continue;
    }

    if (scenarioEntries.length === 0) {
      if (allowMissingScenario) {
        missingEngines.push(eng);
        continue;
      }
      const expectedNested = join(snapshotsRoot, eng, targetScenarios[0]);
      if (engine !== undefined) {
        throw new Error(`EVIDENCE_SCHEMA: ${eng}/${scenarioLabel} 目录不存在 (${expectedNested})`);
      }
      throw new Error(`EVIDENCE_SCHEMA: 引擎 ${eng} 缺少 ${scenarioLabel} 快照目录 (${expectedNested})`);
    }

    const mergedRaw = { totalTokens: false, totalDurationMs: false, totalToolUseCount: false };
    const mergedIr = { totalTokens: false, totalDurationMs: false, totalToolUseCount: false };
    const expectedForFieldObserved = { totalTokens: false, totalDurationMs: false, totalToolUseCount: false };
    const expectedFlags = [];
    let hasSideChannel = false;
    const engineSideChannelErrors = [];
    let engineVersion;

    for (const entry of scenarioEntries) {
      const wirePath = join(entry.dir, 'wire.jsonl');
      const snapPath = join(entry.dir, 'snapshot.json');
      const expPath = join(entry.dir, 'expected.json');
      if (!existsSync(wirePath) || !existsSync(snapPath)) {
        throw new Error(`EVIDENCE_SCHEMA: ${eng}/${entry.scenario} 缺少 wire.jsonl 或 snapshot.json`);
      }
      const frames = readWireJsonlStrict(wirePath);
      const snapshot = readJsonStrict(snapPath, `${eng}/${entry.scenario}/snapshot.json`);
      const expected = existsSync(expPath) ? readJsonStrict(expPath, `${eng}/${entry.scenario}/expected.json`) : undefined;
      const raw = extractSubagentRawEvidence(eng, frames, snapshot);
      const ir =
        expected !== undefined
          ? collectExpectedSubagentStats(expected)
          : { totalTokens: false, totalDurationMs: false, totalToolUseCount: false };

      expectedFlags.push(expected !== undefined);
      if (snapshot?.sideChannelSchema && typeof snapshot.sideChannelSchema === 'object') {
        hasSideChannel = true;
      }
      if (snapshot?.sideChannelError && isActiveSideChannelError(snapshot.sideChannelError)) {
        engineSideChannelErrors.push({ scenario: entry.scenario, error: snapshot.sideChannelError });
      }
      if (engineVersion === undefined && typeof snapshot?.engineVersion === 'string') {
        engineVersion = snapshot.engineVersion;
      }
      for (const field of SUBAGENT_STATS_KEYS) {
        if (raw[field].observed) {
          mergedRaw[field] = true;
          if (expected !== undefined) expectedForFieldObserved[field] = true;
        }
        if (ir[field]) mergedIr[field] = true;
      }
    }

    const expectedPresent = expectedFlags.some(Boolean);
    scannedEngines.push({
      engine: eng,
      present: true,
      scenarios: scenarioEntries.map((e) => e.scenario),
      expectedPresent,
      sideChannelPresent: hasSideChannel,
      ...(engineSideChannelErrors.length > 0 ? { sideChannelErrors: engineSideChannelErrors } : {}),
      engineVersion,
    });
    for (const field of SUBAGENT_STATS_KEYS) {
      members.push(
        classifyMember({
          engine: eng,
          field,
          memberDecl: engineDecl[field],
          rawObserved: mergedRaw[field],
          irPresent: mergedIr[field],
          expectedPresent,
          expectedForObserved: expectedForFieldObserved[field],
          sideChannelPresent: hasSideChannel,
        }),
      );
    }
  }

  if (deferredPiEntry) {
    if (scannedEngines.some((e) => e.present === true)) {
      emitPiNoSubagent(deferredPiEntry.engine, deferredPiEntry.engineDecl);
    } else {
      missingEngines.push(deferredPiEntry.engine);
    }
  }

  if (scannedEngines.length === 0) {
    if (allowMissingScenario) {
      return emptySkippedResult(missingEngines, `${targetEngines.join(', ')}/${scenarioLabel} 未在本次候选录制中出现`);
    }
    throw new Error('EVIDENCE_SCHEMA: 实际扫描引擎数为 0');
  }

  const sideChannelErrors = collectSideChannelErrors({ scannedEngines });
  const proven = members.filter((m) => m.status === 'proven').map((m) => m.key).sort();
  const unproven = members.filter((m) => m.status === 'unproven').map((m) => m.key).sort();
  const deferred = members.filter((m) => m.status === 'deferred').map((m) => m.key).sort();
  const unobserved = members.filter((m) => m.status === 'unobserved').map((m) => m.key).sort();
  const notApplicable = members.filter((m) => m.status === 'not-applicable').map((m) => m.key).sort();
  const contradictions = members.filter((m) => m.status === 'contradiction');

  return {
    snapshotsRoot,
    scenario: scenarioLabel,
    scannedEngines,
    ...(missingEngines.length > 0 ? { missingEngines } : {}),
    members,
    proven,
    unproven,
    deferred,
    unobserved,
    notApplicable,
    contradictions,
    sideChannelErrors,
    counts: {
      totalMembers: members.length,
      proven: proven.length,
      unproven: unproven.length,
      deferred: deferred.length,
      unobserved: unobserved.length,
      notApplicable: notApplicable.length,
      contradiction: contradictions.length,
    },
  };
}

/** 对比基线与候选的能力证据报告，捕获 `NATIVE_MAPPING_REGRESSION` / `SOURCE_DROPPED_REGRESSION` / `SIDE_CHANNEL_ERROR` 硬错误。 */
export function diffCapabilityEvidence(baselineReport, candidateReport) {
  const baseByKey = new Map((baselineReport?.members ?? []).map((m) => [m.key, m]));
  const baseEngMap = new Map((baselineReport?.scannedEngines ?? []).map((e) => [e.engine, e]));
  const candEngMap = new Map((candidateReport?.scannedEngines ?? []).map((e) => [e.engine, e]));
  const regressions = [];
  const sourceDropped = [];
  const improvements = [];
  const deferredObserved = [];
  const addedObservedUnsupported = [];

  for (const cand of candidateReport?.members ?? []) {
    const base = baseByKey.get(cand.key);
    const baseEng = baseEngMap.get(cand.engine);
    const candEng = candEngMap.get(cand.engine);
    const sideChannelVanished = Boolean(baseEng?.sideChannelPresent && !candEng?.sideChannelPresent);

    if (cand.expectedPresent === true) {
      if (base && base.status === 'proven' && !cand.irPresent) {
        if (cand.observed) {
          if (cand.expectedForObserved !== false) {
            regressions.push({
              key: cand.key,
              engine: cand.engine,
              field: cand.field,
              code: 'NATIVE_MAPPING_REGRESSION',
              detail: `${cand.key} 基线为 proven，候选同样观测到原始来源但丢失 expected.json IR 产出`,
            });
          }
        } else {
          regressions.push({
            key: cand.key,
            engine: cand.engine,
            field: cand.field,
            code: 'SOURCE_DROPPED_REGRESSION',
            detail: `${cand.key} 基线为 proven，候选重算 expected.json 后原始来源与 IR 均消失`,
          });
        }
      }
    } else if (base && base.status === 'proven' && !cand.observed) {
      regressions.push({
        key: cand.key,
        engine: cand.engine,
        field: cand.field,
        code: 'SOURCE_DROPPED_REGRESSION',
        detail: sideChannelVanished
          ? `${cand.key} 基线为 proven 且依赖旁路摘要，候选旁路整条消失`
          : `${cand.key} 基线为 proven，候选原始来源消失`,
      });
    }

    if (base && base.observed === true && !cand.observed) {
      sourceDropped.push({
        key: cand.key,
        engine: cand.engine,
        field: cand.field,
        wasProven: base.status === 'proven',
        sideChannelVanished,
      });
    }

    if (base && base.status === 'unproven' && cand.status === 'proven') {
      improvements.push(cand.key);
    }
    if (cand.status === 'deferred' && cand.observed) {
      deferredObserved.push(cand.key);
    }
    if (
      cand.observed &&
      (cand.status === 'deferred' || cand.status === 'unobserved' || cand.status === 'not-applicable') &&
      (!base || !base.observed)
    ) {
      addedObservedUnsupported.push(cand.key);
    }
  }

  const sideChannelErrors = collectSideChannelErrors(candidateReport);

  return {
    regressions,
    sourceDropped,
    improvements: improvements.sort(),
    deferredObserved: deferredObserved.sort(),
    addedObservedUnsupported: addedObservedUnsupported.sort(),
    sideChannelErrors,
    contradictions: candidateReport?.contradictions ?? [],
    ok: regressions.length === 0 && (candidateReport?.contradictions?.length ?? 0) === 0 && sideChannelErrors.length === 0,
  };
}

function readBaselineFile(baselinePath) {
  if (typeof baselinePath !== 'string' || baselinePath.trim() === '' || !existsSync(baselinePath)) {
    throw new Error(`EVIDENCE_SCHEMA: 基线文件不存在 ${String(baselinePath)}`);
  }
  const obj = readJsonStrict(baselinePath, baselinePath);
  if (
    !obj ||
    typeof obj !== 'object' ||
    Array.isArray(obj) ||
    !Array.isArray(obj.unproven) ||
    obj.unproven.some((k) => typeof k !== 'string' || k.trim() === '')
  ) {
    throw new Error(`EVIDENCE_SCHEMA: ${baselinePath} 必须包含合法 unproven 字符串数组`);
  }
  if (obj.contradictions !== undefined && (!Array.isArray(obj.contradictions) || obj.contradictions.length > 0)) {
    throw new Error(`EVIDENCE_SCHEMA: 基线禁止豁免或非法设置 contradictions（${JSON.stringify(obj.contradictions)}）`);
  }
  return obj;
}

export function checkCapabilityEvidenceWithBaseline({
  report,
  baselinePath = DEFAULT_BASELINE_PATH,
  engine = undefined,
  requireProven = undefined,
  candidateMode = false,
} = {}) {
  const errors = [];
  for (const item of collectSideChannelErrors(report, engine)) {
    const errObj = item?.error ?? item;
    const key = item?.engine ? `${item.engine}/${item.scenario ?? 'subagent'}` : (errObj?.binding ?? 'sideChannel');
    errors.push({
      code: 'SIDE_CHANNEL_ERROR',
      key,
      detail: `${key} 旁路读取/解析异常（禁止基线豁免）：${JSON.stringify(errObj)}`,
    });
  }
  for (const c of report.contradictions ?? []) {
    errors.push({ code: 'SOURCE_ABSENT_BUT_OBSERVED', key: c.key, detail: c.detail });
  }

  if (requireProven !== undefined) {
    if (requireProven !== 'subagent.stats') {
      errors.push({ code: 'EVIDENCE_SCHEMA', detail: `不支持的 --require-proven 能力：${requireProven}` });
    } else {
      for (const m of report.members ?? []) {
        if (m.status === 'unproven') {
          errors.push({
            code: 'REQUIRE_PROVEN_FAILED',
            key: m.key,
            detail: `--require-proven subagent.stats 失败：${m.key} 状态为 unproven（${m.subStatus}）`,
          });
        }
      }
    }
  }

  if (baselinePath !== null && baselinePath !== false) {
    const baseline = readBaselineFile(baselinePath);
    const allowedUnproven = new Set(baseline.unproven);
    const activeContradictionKeys = new Set((report.contradictions ?? []).map((c) => c.key));
    for (const k of allowedUnproven) {
      if (engine && !k.startsWith(`${engine}.`)) continue;
      if (activeContradictionKeys.has(k)) {
        errors.push({
          code: 'SOURCE_ABSENT_BUT_OBSERVED',
          key: k,
          detail: `基线企图豁免 contradiction（${k}），禁止放行`,
        });
      }
    }
    const memberByKey = new Map((report.members ?? []).map((m) => [m.key, m]));
    for (const k of report.unproven ?? []) {
      const m = memberByKey.get(k);
      // candidateMode 仅豁免「未重算 expected.json 但原始来源已观测（observed=true）」的候选，绝不豁免 source-unobserved。
      if (candidateMode && m && (m.expectedPresent === false || m.expectedForObserved === false) && m.observed === true) {
        continue;
      }
      if (!allowedUnproven.has(k)) {
        errors.push({
          code: 'UNPROVEN_REGRESSION',
          key: k,
          detail: `新增未实证 native 成员 ${k}（未在基线 ${baselinePath} 登记）`,
        });
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function resolveScenarioDir(root, engine, scenName) {
  if (!root || !existsSync(root)) return undefined;
  const nested = join(root, engine, scenName);
  if (existsSync(nested)) return nested;
  const flat = join(root, scenName);
  return existsSync(flat) ? flat : undefined;
}

function copyScenarioFiles(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const file of ['wire.jsonl', 'snapshot.json', 'expected.json']) {
    const src = join(srcDir, file);
    if (existsSync(src)) cpSync(src, join(dstDir, file));
  }
}

function dedupeContradictions(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const k = item?.key ?? JSON.stringify(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

function dedupeRegressions(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const k = `${item?.code ?? ''}:${item?.key ?? ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

function dedupeSideChannelErrors(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!isActiveSideChannelError(item)) continue;
    const errObj = item?.error ?? item;
    const sig = `${item?.engine ?? ''}:${item?.scenario ?? ''}:${JSON.stringify(errObj)}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(item);
  }
  return out;
}

/**
 * 统一候选能力证据审计入口（供 doctor / candidate-eval / promote 共用，单一真源）：
 *   1. Step A：审计候选自身实际包含的 `SUBAGENT_STATS_SCENARIOS` 子集（`candCap`）；
 *   2. Step B：与 `baselineRoot` 在同口径 `actualCandScens` 子集上做 `diffCap`（不被未重录辅助探针污染）；
 *   3. Step C：构造叠加晋级后留存 live 辅助场景（`effectivePreservedScens`）的 `effectiveCap` 视图；
 *   4. Step D（`checkPostPromoteLoss=true`）：对照 `baselineRoot` 全量 `baseFullCap` 与 `effectiveCap` 做 `postPromoteDiff`，阻断未保留导致的证据丢失；
 *   5. Step E：在 `effectiveCap` 上执行基线门槛，汇总返回兼容 `report.capabilityEvidence` 的完整结构。
 */
export function auditCandidateWithEffectiveBaseline({
  candidateRoot,
  baselineRoot = DEFAULT_SNAPSHOTS_ROOT,
  engine,
  candidateScenarios = undefined,
  preservedLiveScenarios = undefined,
  candidateMode = false,
  checkPostPromoteLoss = false,
  baselinePath = undefined,
  capabilitiesPath = DEFAULT_CAPABILITIES_PATH,
} = {}) {
  const candFilter = Array.isArray(candidateScenarios) ? new Set(candidateScenarios) : undefined;
  const candScens = SUBAGENT_STATS_SCENARIOS.filter(
    (s) =>
      (candFilter === undefined || candFilter.has(s)) &&
      resolveScenarioDir(candidateRoot, engine, s) !== undefined,
  );

  // Step A: 候选自身审计
  let candCap;
  if (
    candFilter !== undefined &&
    candScens.length === 0 &&
    SUBAGENT_STATS_SCENARIOS.some((s) => resolveScenarioDir(candidateRoot, engine, s) !== undefined)
  ) {
    const emptySubTmp = mkdtempSync(join(tmpdir(), 'cs-cap-empty-sub-'));
    try {
      mkdirSync(join(emptySubTmp, engine), { recursive: true });
      candCap = auditCapabilityEvidence({
        snapshotsRoot: emptySubTmp,
        engine,
        allowMissingScenario: true,
        capabilitiesPath,
      });
    } finally {
      rmSync(emptySubTmp, { recursive: true, force: true });
    }
  } else {
    candCap = auditCapabilityEvidence({
      snapshotsRoot: candidateRoot,
      engine,
      scenarios: candScens.length > 0 ? candScens : undefined,
      allowMissingScenario: true,
      capabilitiesPath,
    });
  }
  if (candCap.skipped) {
    return { skipped: true, candCap };
  }
  const actualCandScens = candCap.scannedEngines.find((e) => e.engine === engine)?.scenarios ?? [];

  // Step B: 同口径候选回归 diff
  const hasBaselineEngine = Boolean(baselineRoot && existsSync(join(baselineRoot, engine)));
  const baseSameSubsetCap =
    hasBaselineEngine && actualCandScens.length > 0
      ? auditCapabilityEvidence({
          snapshotsRoot: baselineRoot,
          engine,
          scenarios: actualCandScens,
          allowMissingScenario: true,
          capabilitiesPath,
        })
      : undefined;
  const diffCap =
    baseSameSubsetCap && !baseSameSubsetCap.skipped
      ? diffCapabilityEvidence(baseSameSubsetCap, candCap)
      : undefined;

  // Step C: 晋级后有效 live 视图构造
  const candSet = new Set(actualCandScens);
  let effectivePreservedScens = [];
  if (hasBaselineEngine) {
    if (Array.isArray(preservedLiveScenarios)) {
      const preservedSet = new Set(preservedLiveScenarios);
      effectivePreservedScens = SUBAGENT_STATS_SCENARIOS.filter((s) => {
        if (candSet.has(s) || !preservedSet.has(s)) return false;
        const dir = join(baselineRoot, engine, s);
        return existsSync(join(dir, 'wire.jsonl')) && existsSync(join(dir, 'snapshot.json'));
      });
    } else if (preservedLiveScenarios === undefined) {
      effectivePreservedScens = SUBAGENT_STATS_SCENARIOS.filter((s) => {
        if (candSet.has(s)) return false;
        const dir = join(baselineRoot, engine, s);
        return existsSync(join(dir, 'wire.jsonl')) && existsSync(join(dir, 'snapshot.json'));
      });
    }
  }

  let effectiveCap = candCap;
  if (effectivePreservedScens.length > 0) {
    const effTmp = mkdtempSync(join(tmpdir(), 'cs-cap-effective-'));
    try {
      for (const s of actualCandScens) {
        const srcDir = resolveScenarioDir(candidateRoot, engine, s);
        if (srcDir) copyScenarioFiles(srcDir, join(effTmp, engine, s));
      }
      for (const s of effectivePreservedScens) {
        const srcDir = join(baselineRoot, engine, s);
        copyScenarioFiles(srcDir, join(effTmp, engine, s));
      }
      effectiveCap = auditCapabilityEvidence({
        snapshotsRoot: effTmp,
        engine,
        scenarios: [...actualCandScens, ...effectivePreservedScens],
        allowMissingScenario: true,
        capabilitiesPath,
      });
    } finally {
      rmSync(effTmp, { recursive: true, force: true });
    }
  }

  // Step D: 晋级后全量失守校验（checkPostPromoteLoss=true 时）
  const baseFullCap = hasBaselineEngine
    ? auditCapabilityEvidence({
        snapshotsRoot: baselineRoot,
        engine,
        allowMissingScenario: true,
        capabilitiesPath,
      })
    : undefined;
  const postPromoteDiff =
    checkPostPromoteLoss && baseFullCap && !baseFullCap.skipped
      ? diffCapabilityEvidence(baseFullCap, effectiveCap)
      : undefined;

  // Step E: 基线门槛与汇总
  const baselineCheck = checkCapabilityEvidenceWithBaseline({
    report: effectiveCap,
    engine,
    candidateMode,
    ...(baselinePath !== undefined ? { baselinePath } : {}),
  });
  const contradictions = dedupeContradictions([
    ...(candCap.contradictions ?? []),
    ...(effectiveCap.contradictions ?? []),
  ]);
  const sideChannelErrors = dedupeSideChannelErrors([
    ...(candCap.sideChannelErrors ?? []),
    ...(diffCap?.sideChannelErrors ?? []),
    ...(effectiveCap.sideChannelErrors ?? []),
    ...(postPromoteDiff?.sideChannelErrors ?? []),
  ]);
  const regressions = dedupeRegressions([
    ...(diffCap?.regressions ?? []),
    ...(postPromoteDiff?.regressions ?? []),
  ]);
  const sourceDroppedMap = new Map();
  for (const item of [...(diffCap?.sourceDropped ?? []), ...(postPromoteDiff?.sourceDropped ?? [])]) {
    if (item?.key && !sourceDroppedMap.has(item.key)) sourceDroppedMap.set(item.key, item);
  }
  const sourceDropped = [...sourceDroppedMap.values()];
  const improvements = [
    ...new Set([...(diffCap?.improvements ?? []), ...(postPromoteDiff?.improvements ?? [])]),
  ].sort();
  const deferredObserved = [
    ...new Set([...(diffCap?.deferredObserved ?? []), ...(postPromoteDiff?.deferredObserved ?? [])]),
  ].sort();

  const baseFullObservedSet = new Set(
    (baseFullCap && !baseFullCap.skipped ? baseFullCap.members : [])
      .filter((m) => m.observed)
      .map((m) => m.key),
  );
  const addedObservedUnsupported = candCap.members
    .filter(
      (m) =>
        (m.status === 'deferred' ||
          m.status === 'contradiction' ||
          m.status === 'unobserved' ||
          m.status === 'not-applicable') &&
        m.observed === true &&
        !baseFullObservedSet.has(m.key),
    )
    .map((m) => m.key)
    .sort();

  const hardBlocking =
    contradictions.length > 0 ||
    regressions.length > 0 ||
    sideChannelErrors.length > 0 ||
    !baselineCheck.ok;
  const effectiveScenarios =
    effectiveCap.scannedEngines.find((e) => e.engine === engine)?.scenarios ?? [
      ...actualCandScens,
      ...effectivePreservedScens,
    ];

  return {
    skipped: false,
    ...candCap,
    contradictions,
    sideChannelErrors,
    regressions,
    sourceDropped,
    improvements,
    deferredObserved,
    addedObservedUnsupported,
    baselineErrors: baselineCheck.errors,
    hardBlocking,
    preservedLiveScenarios: effectivePreservedScens,
    effectiveScenarios,
    effectiveCounts: effectiveCap.counts,
    effectiveCap,
  };
}

export function parseArgs(argv) {
  const args = {
    check: false,
    updateBaseline: false,
    selftest: false,
    json: false,
    help: false,
    engine: undefined,
    scenario: undefined,
    candidate: undefined,
    requireProven: undefined,
    baseline: DEFAULT_BASELINE_PATH,
    snapshotsRoot: DEFAULT_SNAPSHOTS_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--check') args.check = true;
    else if (flag === '--update-baseline') args.updateBaseline = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--engine') {
      args.engine = argv[++i];
      if (!args.engine) throw new Error('EVIDENCE_SCHEMA: --engine 缺少参数');
    } else if (flag === '--scenario') {
      args.scenario = argv[++i];
      if (!args.scenario) throw new Error('EVIDENCE_SCHEMA: --scenario 缺少参数');
    } else if (flag === '--candidate') {
      args.candidate = argv[++i];
      if (!args.candidate) throw new Error('EVIDENCE_SCHEMA: --candidate 缺少路径');
    } else if (flag === '--require-proven') {
      args.requireProven = argv[++i];
      if (!args.requireProven) throw new Error('EVIDENCE_SCHEMA: --require-proven 缺少能力名');
    } else if (flag === '--baseline') {
      const val = argv[++i];
      if (!val) throw new Error('EVIDENCE_SCHEMA: --baseline 缺少路径');
      args.baseline = resolve(val);
    } else if (flag === '--snapshots-root') {
      const val = argv[++i];
      if (!val) throw new Error('EVIDENCE_SCHEMA: --snapshots-root 缺少路径');
      args.snapshotsRoot = resolve(val);
    } else {
      throw new Error(`EVIDENCE_SCHEMA: 未知参数 ${flag}`);
    }
  }
  if (args.updateBaseline && (args.engine !== undefined || args.candidate !== undefined || args.scenario !== undefined)) {
    throw new Error('EVIDENCE_SCHEMA: --update-baseline 仅允许全量 LIVE 快照基线更新，禁止搭配 --engine / --candidate / --scenario');
  }
  return args;
}

export function runSelftest() {
  const temp = mkdtempSync(join(tmpdir(), 'cs-cap-evidence-selftest-'));
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`[engine-capability-evidence selftest] ${msg}`);
  };
  try {
    const realTable = loadSubagentStatsCapabilities(DEFAULT_CAPABILITIES_PATH);

    const writeFixtureDir = (root, eng, { scenario = 'subagent', wire = [], snapshot = {}, expected = undefined } = {}) => {
      const dir = join(root, eng, scenario);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'wire.jsonl'), `${wire.map((f) => JSON.stringify(f)).join('\n')}\n`);
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ engineVersion: '1.0.0', ...snapshot }));
      const expFile = join(dir, 'expected.json');
      if (expected !== undefined) writeFileSync(expFile, JSON.stringify(expected));
      else rmSync(expFile, { force: true });
    };

    const claudeSubagentWire = [
      { channel: 'proc', direction: 'in', payload: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-sub-1', name: 'Agent' }] } } },
      { channel: 'proc', direction: 'in', payload: { type: 'user', tool_use_result: { agentId: 'a-1', totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-sub-1' }] } } },
    ];

    // Helper: create valid minimal root with all declared engines clean
    const buildAllCleanRoot = (root) => {
      writeFixtureDir(root, 'claude', {
        wire: claudeSubagentWire,
        expected: { events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 } } } }] },
      });
      writeFixtureDir(root, 'omp', {
        wire: [{ channel: 'rpc', direction: 'in', payload: { type: 'subagent_progress', payload: { progress: { tokens: 200, durationMs: 300, toolCount: 2 } } } }],
        expected: { messages: [{ kind: 'tool_call', toolKind: 'task', subagent: { stats: { totalTokens: 200, totalDurationMs: 300, totalToolUseCount: 2 } } }] },
      });
      writeFixtureDir(root, 'kimi', {
        wire: [
          { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-0' } },
          { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'agent-0', item: { type: 'tool_call', name: 'ReadFile' } } },
          { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-0', turn: { turn_id: 'ct1', usage: { input_other: 90, output: 10 }, duration_ms: 400 } } },
        ],
        expected: { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100, totalToolUseCount: 1 } } }] },
      });
      writeFixtureDir(root, 'codex', {
        wire: [
          { channel: 'proc', direction: 'in', payload: { method: 'thread/started', params: { thread: { id: 'p-1', forkedFromId: null } } } },
          { channel: 'proc', direction: 'in', payload: { method: 'item/completed', params: { item: { type: 'collabAgentToolCall', receiverThreadIds: ['c-1'] } } } },
          { channel: 'proc', direction: 'in', payload: { method: 'thread/tokenUsage/updated', params: { threadId: 'c-1', tokenUsage: { total: { inputTokens: 80, outputTokens: 20 } } } } },
          { channel: 'proc', direction: 'in', payload: { method: 'turn/completed', params: { threadId: 'c-1', turn: { durationMs: 250 } } } },
        ],
        expected: { events: [{ content: { subagent: { stats: { totalTokens: 100 } } } }] },
      });
      writeFixtureDir(root, 'opencode', {
        wire: [
          { channel: 'ws', direction: 'in', payload: { type: 'session.created', data: { sessionID: 'ses_p' } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.ended', data: { sessionID: 'ses_p', tokens: { input: 999, output: 99 } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.created', data: { sessionID: 'ses_c', parentID: 'ses_p' } } },
        ],
        expected: [],
      });
      writeFixtureDir(root, 'dsh', {
        wire: [
          { channel: 'ws', direction: 'in', payload: { type: 'item', streamId: 'follow:p1', value: { type: 'event', event: { type: 'subagent/catalog', data: { childId: 'child-1' } } } } },
          { channel: 'http', direction: 'out', payload: { url: 'http://127.0.0.1:9/api/session/projections', body: { rpcId: 'r1', payload: { args: { request: { sessionId: 'child-1' } } } } } },
          { channel: 'http', direction: 'in', payload: { url: 'http://127.0.0.1:9/api/session/projections', status: 200, body: { rpcId: 'r1', result: { ok: true, value: { values: { tokenUsage: { uncachedInputTokens: 50, outputTokens: 10 }, sessionStats: { llmMs: 120 } } } } } } },
        ],
        expected: { events: [], messages: [] },
      });
      writeFixtureDir(root, 'antigravity', {
        wire: [{ channel: 'proc', direction: 'in', payload: { id: 1, result: { stopReason: 'end_turn', usage: { inputTokens: 888, outputTokens: 22 } } } }],
        snapshot: {},
        expected: { events: [], messages: [] },
      });
    };

    const r1 = join(temp, 'r1');
    buildAllCleanRoot(r1);

    // 1. 恢复旧版 kimi.totalTokens / codex.totalTokens 为 protocol-absent → SOURCE_ABSENT_BUT_OBSERVED
    const patchedTable = structuredClone(realTable);
    patchedTable.kimi.totalTokens = {
      declaration: { state: 'unsupported', reason: '假定不支持', ui: 'none' },
      unsupportedCause: 'protocol-absent',
      evidenceBinding: 'kimi.subagent.turn_usage',
    };
    patchedTable.codex.totalTokens = {
      declaration: { state: 'unsupported', reason: '假定不支持', ui: 'none' },
      unsupportedCause: 'protocol-absent',
      evidenceBinding: 'codex.subagent.thread_token_usage',
    };
    const r1Report = auditCapabilityEvidence({ snapshotsRoot: r1, declarations: patchedTable });
    assert(
      r1Report.contradictions.some((c) => c.key === 'kimi.totalTokens') &&
        r1Report.contradictions.some((c) => c.key === 'codex.totalTokens'),
      '反例 1 失败：恢复 protocol-absent 遇到真实子代理用量必须报 SOURCE_ABSENT_BUT_OBSERVED',
    );

    // 2. 即使把 contradiction 塞进 baseline → 仍必红
    const sneakyBaseline = join(temp, 'sneaky-baseline.json');
    writeFileSync(sneakyBaseline, JSON.stringify({ unproven: ['kimi.totalTokens', 'codex.totalTokens'] }));
    const sneakyCheck = checkCapabilityEvidenceWithBaseline({ report: r1Report, baselinePath: sneakyBaseline });
    assert(
      !sneakyCheck.ok && sneakyCheck.errors.some((e) => e.code === 'SOURCE_ABSENT_BUT_OBSERVED'),
      '反例 2 失败：把 contradiction 塞进 baseline 后仍必须阻断',
    );

    // 3. opencode 仅有父会话 session.step.ended、子会话无用量 → 不得冒充；子会话 session.usage.updated 可检出 tokens
    const ocRaw = extractSubagentRawEvidence(
      'opencode',
      readWireJsonlStrict(join(r1, 'opencode', 'subagent', 'wire.jsonl')),
      {},
    );
    assert(ocRaw.totalTokens.observed === false, '反例 3a 失败：父会话 step.ended 不得冒充 opencode 子代理用量');
    assert(ocRaw.totalDurationMs.observed === false && ocRaw.totalToolUseCount.observed === false, '反例 3a：无子会话统计');
    const ocUsageRaw = extractSubagentRawEvidence(
      'opencode',
      [
        { channel: 'ws', direction: 'in', payload: { type: 'session.created', data: { sessionID: 'ses_p' } } },
        { channel: 'ws', direction: 'in', payload: { type: 'session.created', data: { sessionID: 'ses_c', parentID: 'ses_p' } } },
        { channel: 'ws', direction: 'in', payload: { type: 'session.updated', data: { sessionID: 'ses_c', timestamp: 123 } } },
        { channel: 'ws', direction: 'in', payload: { type: 'session.usage.updated', data: { sessionID: 'ses_c', usage: { totalTokens: 42 } } } },
      ],
      {},
    );
    assert(
      ocUsageRaw.totalTokens.observed && !ocUsageRaw.totalDurationMs.observed,
      '反例 3b 失败：opencode session.usage.updated 应识别 tokens，而 session.updated 不得误算作 durationMs',
    );

    // 4. antigravity 仅有 ACP 父回合 result.usage、无 sideChannelSchema → 不得冒充；有 sideChannelSchema 时提取三键
    const agyWithoutSide = extractSubagentRawEvidence(
      'antigravity',
      readWireJsonlStrict(join(r1, 'antigravity', 'subagent', 'wire.jsonl')),
      {},
    );
    assert(
      !agyWithoutSide.totalTokens.observed && !agyWithoutSide.totalDurationMs.observed && !agyWithoutSide.totalToolUseCount.observed,
      '反例 4a 失败：ACP 父回合 usage 不得冒充 antigravity 子代理证据',
    );
    const agyWithSide = extractSubagentRawEvidence(
      'antigravity',
      [],
      {
        sideChannelSchema: {
          binding: 'antigravity.subagent.brain',
          keyPaths: ['input_tokens', 'output_tokens', 'created_at', 'tool_calls', 'tool_calls[].name'],
          metrics: { stepMetricCount: 2, timestampCount: 2, toolCallCount: 1 },
        },
      },
    );
    assert(
      agyWithSide.totalTokens.observed && agyWithSide.totalDurationMs.observed && agyWithSide.totalToolUseCount.observed,
      '反例 4b 失败：有合法 sideChannelSchema 时应准确检出三键',
    );

    // 5. dsh 无 toolCalls → unproven(source-unobserved)；有 sessionStats.toolCalls=0 且 expected 含 0 → proven
    const dshNoTool = r1Report.members.find((m) => m.key === 'dsh.totalToolUseCount');
    assert(
      dshNoTool?.status === 'unproven' && dshNoTool.subStatus === 'source-unobserved',
      `反例 5a 失败：dsh 无 toolCalls 应为 unproven(source-unobserved)，实际 ${JSON.stringify(dshNoTool)}`,
    );
    const rDshZero = join(temp, 'r-dsh-zero');
    buildAllCleanRoot(rDshZero);
    writeFixtureDir(rDshZero, 'dsh', {
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'item', streamId: 'follow:p1', value: { type: 'event', event: { type: 'subagent/catalog', data: { childId: 'child-1' } } } } },
        { channel: 'http', direction: 'out', payload: { url: 'http://127.0.0.1:9/api/session/projections', body: { rpcId: 'r1', payload: { args: { request: { sessionId: 'child-1' } } } } } },
        {
          channel: 'http',
          direction: 'in',
          payload: {
            url: 'http://127.0.0.1:9/api/session/projections',
            status: 200,
            body: { rpcId: 'r1', result: { ok: true, value: { values: { tokenUsage: { uncachedInputTokens: 50, outputTokens: 10 }, sessionStats: { toolCalls: 0, llmMs: 120 } } } } },
          },
        },
      ],
      expected: { events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 60, totalToolUseCount: 0 } } } }] },
    });
    const rDshZeroReport = auditCapabilityEvidence({ snapshotsRoot: rDshZero, engine: 'dsh', declarations: realTable });
    assert(
      rDshZeroReport.proven.includes('dsh.totalToolUseCount') && rDshZeroReport.proven.includes('dsh.totalTokens'),
      '反例 5b 失败：sessionStats.toolCalls=0 且 expected 含 0 时应判 proven',
    );

    // 6. diffCapabilityEvidence：
    //    6a. 候选有 expected.json 且丢 IR → NATIVE_MAPPING_REGRESSION
    //    6b. 候选无 expected.json → expectedPresent=false 且绝不误报 NATIVE_MAPPING_REGRESSION
    //    6c. 候选有 expected.json 且来源也消失 → SOURCE_DROPPED_REGRESSION
    //    6d. 旁路整条消失且 live 曾 proven → SOURCE_DROPPED_REGRESSION（即使 expectedPresent=false）
    const rBase = join(temp, 'r-base');
    const rCand = join(temp, 'r-cand');
    const rCandRawOnly = join(temp, 'r-cand-raw');
    const rCandDropped = join(temp, 'r-cand-dropped');
    buildAllCleanRoot(rBase);
    buildAllCleanRoot(rCand);
    buildAllCleanRoot(rCandRawOnly);
    buildAllCleanRoot(rCandDropped);
    writeFixtureDir(rCand, 'claude', {
      wire: claudeSubagentWire,
      expected: { events: [] },
    });
    writeFixtureDir(rCandRawOnly, 'claude', {
      wire: claudeSubagentWire,
      expected: undefined,
    });
    writeFixtureDir(rCandDropped, 'claude', {
      wire: [{ channel: 'proc', direction: 'in', payload: { type: 'assistant', message: { content: [] } } }],
      expected: { events: [] },
    });
    const baseAudit = auditCapabilityEvidence({ snapshotsRoot: rBase, engine: 'claude', declarations: realTable });
    const candAudit = auditCapabilityEvidence({ snapshotsRoot: rCand, engine: 'claude', declarations: realTable });
    const candRawAudit = auditCapabilityEvidence({ snapshotsRoot: rCandRawOnly, engine: 'claude', declarations: realTable });
    const candDroppedAudit = auditCapabilityEvidence({ snapshotsRoot: rCandDropped, engine: 'claude', declarations: realTable });

    const diff = diffCapabilityEvidence(baseAudit, candAudit);
    assert(
      diff.regressions.some((r) => r.code === 'NATIVE_MAPPING_REGRESSION' && r.key === 'claude.totalTokens'),
      '反例 6a 失败：基线 proven 到候选丢 expected 映射必须报 NATIVE_MAPPING_REGRESSION',
    );
    const diffRaw = diffCapabilityEvidence(baseAudit, candRawAudit);
    assert(
      candRawAudit.members.every((m) => m.expectedPresent === false) &&
        diffRaw.regressions.length === 0 &&
        diffRaw.ok,
      '反例 6b 失败：真实无 expected.json 候选录包绝不得误报 NATIVE_MAPPING_REGRESSION',
    );
    const emptyBaseline = join(temp, 'empty-baseline.json');
    writeFileSync(emptyBaseline, JSON.stringify({ version: 1, unproven: [] }));
    const candRawBaselineCheck = checkCapabilityEvidenceWithBaseline({
      report: candRawAudit,
      baselinePath: emptyBaseline,
      engine: 'claude',
      candidateMode: true,
    });
    assert(candRawBaselineCheck.ok, '反例 6b 失败：candidateMode 下无 expected.json 候选不应误报 UNPROVEN_REGRESSION');

    const diffDropped = diffCapabilityEvidence(baseAudit, candDroppedAudit);
    assert(
      diffDropped.regressions.some((r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'claude.totalTokens'),
      '反例 6c 失败：live proven 在候选丢来源+丢 IR 必须报 SOURCE_DROPPED_REGRESSION',
    );

    const agyBaseSideRoot = join(temp, 'agy-base-side');
    const agyCandLostSideRoot = join(temp, 'agy-cand-lost-side');
    buildAllCleanRoot(agyBaseSideRoot);
    buildAllCleanRoot(agyCandLostSideRoot);
    const agyNativeTable = structuredClone(realTable);
    agyNativeTable.antigravity.totalTokens = {
      declaration: { state: 'native', anchor: { file: 'x', title: 'y' } },
      evidenceBinding: 'antigravity.subagent.brain.tokens',
    };
    writeFixtureDir(agyBaseSideRoot, 'antigravity', {
      wire: [],
      snapshot: {
        sideChannelSchema: {
          binding: 'antigravity.subagent.brain',
          keyPaths: ['input_tokens', 'output_tokens'],
          metrics: { stepMetricCount: 1 },
        },
      },
      expected: { events: [{ content: { subagent: { stats: { totalTokens: 50 } } } }] },
    });
    writeFixtureDir(agyCandLostSideRoot, 'antigravity', {
      wire: [],
      snapshot: {},
      expected: undefined,
    });
    const agyBaseAudit = auditCapabilityEvidence({ snapshotsRoot: agyBaseSideRoot, engine: 'antigravity', declarations: agyNativeTable });
    const agyCandAudit = auditCapabilityEvidence({ snapshotsRoot: agyCandLostSideRoot, engine: 'antigravity', declarations: agyNativeTable });
    const agyDiff = diffCapabilityEvidence(agyBaseAudit, agyCandAudit);
    assert(
      agyDiff.regressions.some((r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'antigravity.totalTokens') &&
        agyDiff.sourceDropped.some((d) => d.key === 'antigravity.totalTokens' && d.sideChannelVanished),
      '反例 6d 失败：live 已 proven 的旁路整条消失时即使 expectedPresent=false 也必须触发 SOURCE_DROPPED_REGRESSION',
    );

    // 7. --require-proven subagent.stats 遇到 unproven → 必红；缺失基线路径也必红（fail-closed）
    const ocReport = auditCapabilityEvidence({ snapshotsRoot: r1, engine: 'opencode', declarations: realTable });
    const reqFail = checkCapabilityEvidenceWithBaseline({
      report: ocReport,
      baselinePath: null,
      requireProven: 'subagent.stats',
    });
    assert(
      !reqFail.ok && reqFail.errors.some((e) => e.code === 'REQUIRE_PROVEN_FAILED'),
      '反例 7a 失败：--require-proven 遇到 unproven 必须失败',
    );
    let caughtMissingBaseline = false;
    try {
      checkCapabilityEvidenceWithBaseline({
        report: ocReport,
        baselinePath: join(temp, 'nonexistent.json'),
      });
    } catch (err) {
      caughtMissingBaseline = String(err).includes('EVIDENCE_SCHEMA');
    }
    assert(caughtMissingBaseline, '反例 7b 失败：baselinePath 指向不存在文件必须 fail-closed 抛 EVIDENCE_SCHEMA');

    const badContradictionBaseline = join(temp, 'bad-contra-baseline.json');
    writeFileSync(badContradictionBaseline, JSON.stringify({ version: 1, unproven: [], contradictions: 'bad' }));
    let caughtBadContradictions = false;
    try {
      readBaselineFile(badContradictionBaseline);
    } catch (err) {
      caughtBadContradictions = String(err).includes('EVIDENCE_SCHEMA');
    }
    assert(caughtBadContradictions, '反例 7c 失败：基线含非法 contradictions 类型必须抛 EVIDENCE_SCHEMA');

    // 8. 空目录 / 未知引擎 → EVIDENCE_SCHEMA
    const emptyDir = join(temp, 'empty');
    mkdirSync(emptyDir, { recursive: true });
    let caughtEmpty = false;
    try {
      auditCapabilityEvidence({ snapshotsRoot: emptyDir, declarations: realTable });
    } catch (err) {
      caughtEmpty = String(err).includes('EVIDENCE_SCHEMA');
    }
    assert(caughtEmpty, '反例 8a 失败：空目录必须报 EVIDENCE_SCHEMA');

    let caughtUnknown = false;
    try {
      auditCapabilityEvidence({ snapshotsRoot: r1, engine: 'no-such-engine', declarations: realTable });
    } catch (err) {
      caughtUnknown = String(err).includes('EVIDENCE_SCHEMA');
    }
    assert(caughtUnknown, '反例 8b 失败：未知引擎必须报 EVIDENCE_SCHEMA');

    // 9. pi 无 subagent 目录 → not-applicable 不报错；若 pi 有子进度帧则报 SOURCE_ABSENT_BUT_OBSERVED
    const piReport = auditCapabilityEvidence({ snapshotsRoot: r1, engine: 'pi', declarations: realTable });
    assert(
      piReport.notApplicable.length === 3 && piReport.contradictions.length === 0,
      '反例 9a 失败：pi 无 subagent 目录应全标 not-applicable 且零错',
    );
    const piStatsRaw = extractSubagentRawEvidence(
      'pi',
      [{ channel: 'rpc', direction: 'in', payload: { type: 'subagent_progress', progress: { tokens: 10, durationMs: 20, toolCount: 1 } } }],
      {},
    );
    assert(
      piStatsRaw.totalTokens.observed && piStatsRaw.totalDurationMs.observed && piStatsRaw.totalToolUseCount.observed,
      '反例 9b 失败：pi 真实出现子代理统计帧时必须被检出（不再 hardcoded false）',
    );
    const piSubagentRoot = join(temp, 'r-pi-subagent');
    writeFixtureDir(piSubagentRoot, 'pi', {
      scenario: 'subagent',
      wire: [{ channel: 'rpc', direction: 'in', payload: { type: 'subagent_progress', progress: { tokens: 10, durationMs: 20, toolCount: 1 } } }],
      expected: { events: [] },
    });
    const piSubagentAudit = auditCapabilityEvidence({
      snapshotsRoot: piSubagentRoot,
      engine: 'pi',
      declarations: realTable,
    });
    assert(
      piSubagentAudit.contradictions.some((c) => c.code === 'SOURCE_ABSENT_BUT_OBSERVED' && c.key === 'pi.totalTokens'),
      `反例 9b 失败：对含 pi/subagent 的目录直接跑 auditCapabilityEvidence 必须报 SOURCE_ABSENT_BUT_OBSERVED，实际 ${JSON.stringify(piSubagentAudit.contradictions)}`,
    );

    // 10. P2-5 收紧：codex fork 排除 + nonTool 排除；claude 普通 Read 工具不误认 subagent；P3-2 循环引用防崩溃
    const codexForkRaw = extractSubagentRawEvidence(
      'codex',
      [
        { channel: 'proc', direction: 'in', payload: { method: 'thread/started', params: { thread: { id: 'p-1', forkedFromId: null } } } },
        { channel: 'proc', direction: 'in', payload: { method: 'thread/started', params: { thread: { id: 'f-1', forkedFromId: 'p-1' } } } },
        { channel: 'proc', direction: 'in', payload: { method: 'thread/tokenUsage/updated', params: { threadId: 'f-1', tokenUsage: { total: { totalTokens: 500 } } } } },
        { channel: 'proc', direction: 'in', payload: { method: 'item/completed', params: { threadId: 'f-1', item: { type: 'plan' } } } },
      ],
      {},
    );
    assert(
      !codexForkRaw.totalTokens.observed && !codexForkRaw.totalToolUseCount.observed,
      '反例 10a 失败：codex fork 线程与 plan 非工具项不得冒充子代理证据',
    );
    const claudeReadRaw = extractSubagentRawEvidence(
      'claude',
      [
        { channel: 'proc', direction: 'in', payload: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-read', name: 'Read' }] } } },
        { channel: 'proc', direction: 'in', payload: { type: 'user', tool_use_result: { totalTokens: 999, totalDurationMs: 500, totalToolUseCount: 1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-read' }] } } },
      ],
      {},
    );
    assert(!claudeReadRaw.totalTokens.observed, '反例 10b 失败：普通 Read tool_use_result 不得冒充 claude subagent');

    // 11. P1-6 多场景并集审计（subagent-stats 独有证据 + 混合场景有 expected.json 的 NATIVE_MAPPING_REGRESSION）
    const rMulti = join(temp, 'r-multi');
    buildAllCleanRoot(rMulti);
    writeFixtureDir(rMulti, 'kimi', {
      scenario: 'subagent',
      wire: [{ channel: 'ws', direction: 'in', payload: { type: 'turn.ended', turn: { usage: { input_other: 10, output: 2 } } } }],
      expected: {},
    });
    writeFixtureDir(rMulti, 'kimi', {
      scenario: 'subagent-stats',
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-stat-1' } },
        { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-stat-1', turn: { usage: { input_other: 90, output: 10 } } } },
      ],
    });
    const kimiMulti = auditCapabilityEvidence({ snapshotsRoot: rMulti, engine: 'kimi', declarations: realTable });
    const kimiTok = kimiMulti.members.find((m) => m.key === 'kimi.totalTokens');
    assert(
      kimiTok?.observed === true && kimiTok.expectedPresent === true && kimiTok.expectedForObserved === false,
      `反例 11a 失败：默认多场景应合并扫描并精细标记 expectedPresent/expectedForObserved，实际 ${JSON.stringify(kimiTok)}`,
    );

    const rMixedBase = join(temp, 'r-mixed-base');
    const rMixedCand = join(temp, 'r-mixed-cand');
    buildAllCleanRoot(rMixedBase);
    buildAllCleanRoot(rMixedCand);
    writeFixtureDir(rMixedCand, 'claude', {
      scenario: 'subagent',
      wire: claudeSubagentWire,
      expected: { events: [] },
    });
    writeFixtureDir(rMixedCand, 'claude', {
      scenario: 'subagent-stats',
      wire: claudeSubagentWire,
      expected: undefined,
    });
    const mixedBaseAudit = auditCapabilityEvidence({ snapshotsRoot: rMixedBase, engine: 'claude', declarations: realTable });
    const mixedCandAudit = auditCapabilityEvidence({ snapshotsRoot: rMixedCand, engine: 'claude', declarations: realTable });
    const mixedDiff = diffCapabilityEvidence(mixedBaseAudit, mixedCandAudit);
    assert(
      mixedCandAudit.members.find((m) => m.key === 'claude.totalTokens')?.expectedPresent === true &&
        mixedDiff.regressions.some((r) => r.code === 'NATIVE_MAPPING_REGRESSION' && r.key === 'claude.totalTokens'),
      '反例 11b 失败：subagent 有 expected.json 且丢 IR 时，不得因 subagent-stats 暂缺 expected.json 而关掉 NATIVE_MAPPING_REGRESSION',
    );

    // 12. 循环引用保护：collectExpectedSubagentStats 遇到自环对象不崩溃
    const cyclicExpected = { events: [] };
    cyclicExpected.self = cyclicExpected;
    const cyclicStats = collectExpectedSubagentStats(cyclicExpected);
    assert(
      !cyclicStats.totalTokens && !cyclicStats.totalDurationMs && !cyclicStats.totalToolUseCount,
      '反例 12 失败：循环引用对象应安全返回全 false 而不栈溢出',
    );

    // 13. sideChannelError 全链路 fail-closed 硬阻断（audit / baselineCheck / diff）
    const rSideErr = join(temp, 'r-side-err');
    buildAllCleanRoot(rSideErr);
    writeFixtureDir(rSideErr, 'antigravity', {
      scenario: 'subagent',
      wire: [],
      snapshot: {
        sideChannelSchema: {
          binding: 'antigravity.subagent.brain',
          keyPaths: ['input_tokens'],
          metrics: { stepMetricCount: 1 },
        },
        sideChannelError: {
          binding: 'antigravity.subagent.brain',
          code: 'SIDE_CHANNEL_PARTIAL_CORRUPT',
          malformedLines: 2,
          readErrors: 0,
          parsedRecords: 1,
        },
      },
      expected: { events: [] },
    });
    const sideErrAudit = auditCapabilityEvidence({ snapshotsRoot: rSideErr, engine: 'antigravity', declarations: realTable });
    assert(
      sideErrAudit.sideChannelErrors?.length === 1 && sideErrAudit.sideChannelErrors[0].engine === 'antigravity',
      '反例 13a 失败：auditCapabilityEvidence 顶层必须汇总 sideChannelErrors',
    );
    const permissiveBaseline = join(temp, 'permissive-baseline.json');
    writeFileSync(
      permissiveBaseline,
      JSON.stringify({ version: 1, unproven: ['claude.totalTokens', 'antigravity.totalTokens'] }),
    );
    const sideErrBaselineCheck = checkCapabilityEvidenceWithBaseline({
      report: sideErrAudit,
      baselinePath: permissiveBaseline,
      engine: 'antigravity',
    });
    assert(
      !sideErrBaselineCheck.ok && sideErrBaselineCheck.errors.some((e) => e.code === 'SIDE_CHANNEL_ERROR'),
      '反例 13b 失败：存在 sideChannelError 时绝不允许基线豁免，必须报 SIDE_CHANNEL_ERROR',
    );
    const sideErrDiff = diffCapabilityEvidence(baseAudit, sideErrAudit);
    assert(
      !sideErrDiff.ok && sideErrDiff.sideChannelErrors.length === 1,
      '反例 13c 失败：diffCapabilityEvidence 遇到 sideChannelError 时 ok 必须为 false',
    );

    // 14. candidateMode 基线过滤收紧：无 expected.json 且丢 raw 来源（source-unobserved）必报 UNPROVEN_REGRESSION
    const rCandSourceLost = join(temp, 'r-cand-source-lost');
    buildAllCleanRoot(rCandSourceLost);
    writeFixtureDir(rCandSourceLost, 'claude', {
      wire: [{ channel: 'proc', direction: 'in', payload: { type: 'assistant', message: { content: [] } } }],
      expected: undefined,
    });
    const candSourceLostAudit = auditCapabilityEvidence({
      snapshotsRoot: rCandSourceLost,
      engine: 'claude',
      declarations: realTable,
    });
    const candSourceLostCheck = checkCapabilityEvidenceWithBaseline({
      report: candSourceLostAudit,
      baselinePath: emptyBaseline,
      engine: 'claude',
      candidateMode: true,
    });
    assert(
      !candSourceLostCheck.ok &&
        candSourceLostCheck.errors.some((e) => e.code === 'UNPROVEN_REGRESSION' && e.key === 'claude.totalTokens'),
      '反例 14 失败：candidateMode 下 claude 无 expected.json 且丢 raw 来源必须报 UNPROVEN_REGRESSION',
    );

    // 15. 空目录 allowMissingScenario=true 返回 skipped=true；仅含非 subagent 场景时 pi not-applicable 不得阻止 skipped=true
    const skippedEmpty = auditCapabilityEvidence({
      snapshotsRoot: emptyDir,
      declarations: realTable,
      allowMissingScenario: true,
    });
    assert(skippedEmpty.skipped === true, '反例 15a 失败：空目录 allowMissingScenario=true 应返回 skipped=true');

    const rKimiBasicOnly = join(temp, 'r-kimi-basic-only');
    mkdirSync(join(rKimiBasicOnly, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(rKimiBasicOnly, 'kimi', 'basic-turn', 'wire.jsonl'), '');
    writeFileSync(join(rKimiBasicOnly, 'kimi', 'basic-turn', 'snapshot.json'), '{}');
    const skippedMultiNoSubagent = auditCapabilityEvidence({
      snapshotsRoot: rKimiBasicOnly,
      declarations: realTable,
      allowMissingScenario: true,
    });
    assert(
      skippedMultiNoSubagent.skipped === true && skippedMultiNoSubagent.scannedEngines.length === 0,
      '反例 15b 失败：仅有 kimi/basic-turn 的多引擎根目录（allowMissingScenario=true）必须返回 skipped=true',
    );

    // 16. parseArgs 直接拒绝 --update-baseline 与 --engine / --candidate / --scenario 联用
    for (const conflictArgs of [
      ['--update-baseline', '--engine', 'codex'],
      ['--update-baseline', '--candidate', r1],
      ['--update-baseline', '--scenario', 'subagent'],
    ]) {
      let rejectedConflict = false;
      try {
        parseArgs(conflictArgs);
      } catch (err) {
        rejectedConflict = /EVIDENCE_SCHEMA:.*--update-baseline/.test(String(err));
      }
      assert(rejectedConflict, `反例 16 失败：parseArgs(${conflictArgs.join(' ')}) 必须拒绝 --update-baseline 联用`);
    }

    // 17. auditCandidateWithEffectiveBaseline：T1 常规升级与单录 subagent-stats 叠加保留视图
    const rEffLive = join(temp, 'r-eff-live');
    buildAllCleanRoot(rEffLive);
    writeFixtureDir(rEffLive, 'kimi', {
      scenario: 'subagent',
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-live-sub' } },
        { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-live-sub', turn: { turn_id: 'ct-sub', usage: { input_other: 90, output: 10 }, duration_ms: 400 } } },
      ],
      expected: { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] },
    });
    writeFixtureDir(rEffLive, 'kimi', {
      scenario: 'subagent-stats',
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-live-stats' } },
        { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'agent-live-stats', item: { type: 'tool_call', name: 'ReadFile' } } },
        { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-live-stats', turn: { turn_id: 'ct-stats', usage: { input_other: 80, output: 20 } } } },
      ],
      expected: { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100, totalToolUseCount: 1 } } }] },
    });
    const tightenedBaseline = join(temp, 'tightened-baseline.json');
    writeFileSync(tightenedBaseline, JSON.stringify({ version: 1, unproven: [] }));

    const rEffCandSubagentOnly = join(temp, 'r-eff-cand-sub');
    writeFixtureDir(rEffCandSubagentOnly, 'kimi', {
      scenario: 'subagent',
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-cand-sub' } },
        { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-cand-sub', turn: { turn_id: 'ct-cand', usage: { input_other: 110, output: 10 }, duration_ms: 420 } } },
      ],
      expected: { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 120 } } }] },
    });

    // ① T1 常规升级（保留 subagent-stats）→ 通过
    const effPass = auditCandidateWithEffectiveBaseline({
      candidateRoot: rEffCandSubagentOnly,
      baselineRoot: rEffLive,
      engine: 'kimi',
      preservedLiveScenarios: ['subagent-stats'],
      candidateMode: false,
      checkPostPromoteLoss: true,
      baselinePath: tightenedBaseline,
    });
    assert(
      !effPass.skipped &&
        effPass.hardBlocking === false &&
        effPass.sourceDropped.length === 0 &&
        effPass.regressions.length === 0 &&
        effPass.baselineErrors.length === 0 &&
        effPass.preservedLiveScenarios.join(',') === 'subagent-stats' &&
        effPass.effectiveCounts.proven === 2,
      `反例 17a 失败：保留 subagent-stats 时 T1 常规升级必须通过，实际 ${JSON.stringify({ hardBlocking: effPass.hardBlocking, regressions: effPass.regressions, baselineErrors: effPass.baselineErrors, sourceDropped: effPass.sourceDropped })}`,
    );

    // ② 同上但 preservedLiveScenarios: [] + checkPostPromoteLoss: true → 阻断 SOURCE_DROPPED_REGRESSION + UNPROVEN_REGRESSION
    const effDropLoss = auditCandidateWithEffectiveBaseline({
      candidateRoot: rEffCandSubagentOnly,
      baselineRoot: rEffLive,
      engine: 'kimi',
      preservedLiveScenarios: [],
      candidateMode: false,
      checkPostPromoteLoss: true,
      baselinePath: tightenedBaseline,
    });
    assert(
      !effDropLoss.skipped &&
        effDropLoss.hardBlocking === true &&
        effDropLoss.regressions.some((r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'kimi.totalToolUseCount') &&
        effDropLoss.baselineErrors.some((e) => e.code === 'UNPROVEN_REGRESSION' && e.key === 'kimi.totalToolUseCount'),
      `反例 17b 失败：未保留 subagent-stats 时必须报 SOURCE_DROPPED_REGRESSION + UNPROVEN_REGRESSION，实际 ${JSON.stringify({ regressions: effDropLoss.regressions, baselineErrors: effDropLoss.baselineErrors })}`,
    );

    // ③ 候选 subagent 丢掉 totalTokens（即便保留的 subagent-stats 也有 totalTokens）→ 同口径 diff 仍阻断
    const rEffCandLostTok = join(temp, 'r-eff-cand-lost-tok');
    writeFixtureDir(rEffCandLostTok, 'kimi', {
      scenario: 'subagent',
      wire: [{ channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-cand-empty' } }],
      expected: { messages: [{ kind: 'tool_call', subagent: {} }] },
    });
    const effLostTok = auditCandidateWithEffectiveBaseline({
      candidateRoot: rEffCandLostTok,
      baselineRoot: rEffLive,
      engine: 'kimi',
      preservedLiveScenarios: ['subagent-stats'],
      candidateMode: false,
      checkPostPromoteLoss: true,
      baselinePath: tightenedBaseline,
    });
    assert(
      !effLostTok.skipped &&
        effLostTok.hardBlocking === true &&
        effLostTok.regressions.some((r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'kimi.totalTokens'),
      `反例 17c 失败：候选 subagent 丢 totalTokens 即使保留 subagent-stats 仍必须阻断，实际 ${JSON.stringify(effLostTok.regressions)}`,
    );

    // ③-raw：candidateMode: true（无 expected.json）下 live 含 subagent+subagent-stats 共享 kimi.totalTokens，
    // 候选 subagent 丢 kimi.totalTokens 即使叠加保留 subagent-stats 仍必须返回 hardBlocking=true + SOURCE_DROPPED_REGRESSION
    const rEffCandLostTokRaw = join(temp, 'r-eff-cand-lost-tok-raw');
    writeFixtureDir(rEffCandLostTokRaw, 'kimi', {
      scenario: 'subagent',
      wire: [{ channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-cand-raw-empty' } }],
      expected: undefined,
    });
    const effLostTokRaw = auditCandidateWithEffectiveBaseline({
      candidateRoot: rEffCandLostTokRaw,
      baselineRoot: rEffLive,
      engine: 'kimi',
      preservedLiveScenarios: ['subagent-stats'],
      candidateMode: true,
      baselinePath: tightenedBaseline,
    });
    assert(
      !effLostTokRaw.skipped &&
        effLostTokRaw.hardBlocking === true &&
        effLostTokRaw.regressions.some((r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'kimi.totalTokens') &&
        effLostTokRaw.baselineErrors.length === 0,
      `反例 17c-raw 失败：candidateMode 下候选 subagent 丢 totalTokens 即使保留 subagent-stats 仍必须阻断 SOURCE_DROPPED_REGRESSION，实际 ${JSON.stringify({ hardBlocking: effLostTokRaw.hardBlocking, regressions: effLostTokRaw.regressions, baselineErrors: effLostTokRaw.baselineErrors })}`,
    );

    // ④ 单录 subagent-stats 同版本保留 subagent → 通过
    const rEffCandStatsOnly = join(temp, 'r-eff-cand-stats');
    writeFixtureDir(rEffCandStatsOnly, 'kimi', {
      scenario: 'subagent-stats',
      wire: [
        { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-cand-stats' } },
        { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'agent-cand-stats', item: { type: 'tool_call', name: 'ReadFile' } } },
        { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-cand-stats', turn: { turn_id: 'ct-cs', usage: { input_other: 70, output: 10 } } } },
      ],
      expected: { messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 80, totalToolUseCount: 1 } } }] },
    });
    const effStatsOnly = auditCandidateWithEffectiveBaseline({
      candidateRoot: rEffCandStatsOnly,
      baselineRoot: rEffLive,
      engine: 'kimi',
      preservedLiveScenarios: ['subagent'],
      candidateMode: false,
      checkPostPromoteLoss: true,
      baselinePath: tightenedBaseline,
    });
    assert(
      !effStatsOnly.skipped &&
        effStatsOnly.hardBlocking === false &&
        effStatsOnly.regressions.length === 0 &&
        effStatsOnly.sourceDropped.length === 0 &&
        effStatsOnly.baselineErrors.length === 0 &&
        effStatsOnly.preservedLiveScenarios.join(',') === 'subagent',
      `反例 17d 失败：单录 subagent-stats 保留 subagent 必须通过，实际 ${JSON.stringify({ hardBlocking: effStatsOnly.hardBlocking, regressions: effStatsOnly.regressions, baselineErrors: effStatsOnly.baselineErrors })}`,
    );

    // Also run real repo audit check in selftest to confirm real snapshots parse cleanly without contradictions
    const liveReport = auditCapabilityEvidence({ snapshotsRoot: DEFAULT_SNAPSHOTS_ROOT, declarations: realTable });
    assert(liveReport.contradictions.length === 0, `真仓出现 contradiction：${JSON.stringify(liveReport.contradictions)}`);

    return { ok: true, checkedRealEngines: liveReport.scannedEngines.length };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function formatTextReport(report, diff, baselineCheck) {
  const c = report.counts;
  const lines = [
    `# engine-capability-evidence (subagent.stats)`,
    `- snapshots: \`${report.snapshotsRoot}\` (scenarios=${report.scenario})`,
    `- counts: proven=${c.proven}, unproven=${c.unproven}, deferred=${c.deferred}, unobserved=${c.unobserved}, not-applicable=${c.notApplicable}, contradiction=${c.contradiction}, sideChannelErrors=${report.sideChannelErrors?.length ?? 0}`,
  ];
  if (report.unproven.length > 0) lines.push(`- unproven: ${report.unproven.join(', ')}`);
  if (report.deferred.length > 0) lines.push(`- deferred (client-not-connected): ${report.deferred.join(', ')}`);
  if ((report.sideChannelErrors?.length ?? 0) > 0) {
    lines.push('- sideChannelErrors:');
    for (const item of report.sideChannelErrors) {
      lines.push(`  - [HARD] SIDE_CHANNEL_ERROR ${item.engine ?? ''}/${item.scenario ?? ''}: ${JSON.stringify(item.error ?? item)}`);
    }
  }
  if (report.contradictions.length > 0) {
    lines.push('- contradictions:');
    for (const item of report.contradictions) lines.push(`  - [HARD] ${item.code} ${item.key}: ${item.detail}`);
  }
  if (diff) {
    lines.push(`- candidate regressions: ${diff.regressions.length}`);
    for (const r of diff.regressions) lines.push(`  - [HARD] ${r.code} ${r.key}: ${r.detail}`);
  }
  if (baselineCheck && !baselineCheck.ok) {
    lines.push('- gate failures:');
    for (const err of baselineCheck.errors) lines.push(`  - [${err.code}] ${err.detail}`);
  }
  return lines.join('\n');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-capability-evidence: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(
      '用法：node scripts/engine-capability-evidence.mjs [--check] [--engine <id>] [--scenario <name>] [--candidate <dir>] ' +
        '[--require-proven subagent.stats] [--update-baseline] [--baseline <file>] [--snapshots-root <dir>] [--json] [--selftest]',
    );
    process.exit(0);
  }
  if (args.selftest) {
    try {
      const res = runSelftest();
      console.log(`engine-capability-evidence: selftest 通过（正/反例自检 + 真仓 ${res.checkedRealEngines} 引擎零 contradiction）`);
      process.exit(0);
    } catch (err) {
      console.error(`engine-capability-evidence: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  try {
    const baseReport = auditCapabilityEvidence({
      snapshotsRoot: args.snapshotsRoot,
      engine: args.engine,
      scenario: args.scenario,
    });
    const candReport =
      args.candidate !== undefined
        ? auditCapabilityEvidence({
            snapshotsRoot: args.candidate,
            engine: args.engine,
            scenario: args.scenario,
            allowMissingScenario: args.engine === undefined,
          })
        : undefined;
    const activeReport = candReport ?? baseReport;
    const diff = candReport ? diffCapabilityEvidence(baseReport, candReport) : undefined;

    if (args.updateBaseline) {
      if (activeReport.contradictions.length > 0 || (activeReport.sideChannelErrors?.length ?? 0) > 0) {
        console.error('engine-capability-evidence: 存在 contradiction 或 sideChannelError，禁止 --update-baseline');
        process.exit(1);
      }
      const doc = { version: 1, unproven: activeReport.unproven };
      writeFileSync(args.baseline, `${JSON.stringify(doc, null, 2)}\n`);
      console.log(`engine-capability-evidence: 已更新基线 ${args.baseline}（unproven=${doc.unproven.length}）`);
      process.exit(0);
    }

    const baselineCheck = checkCapabilityEvidenceWithBaseline({
      report: activeReport,
      baselinePath: args.baseline,
      engine: args.engine,
      requireProven: args.requireProven,
      candidateMode: args.candidate !== undefined,
    });
    const ok =
      baselineCheck.ok &&
      activeReport.contradictions.length === 0 &&
      (activeReport.sideChannelErrors?.length ?? 0) === 0 &&
      (diff ? diff.ok : true);

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ok,
            report: activeReport,
            ...(diff ? { diff } : {}),
            ...(baselineCheck ? { check: baselineCheck } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatTextReport(activeReport, diff, baselineCheck));
    }
    process.exit(ok ? 0 : 1);
  } catch (err) {
    console.error(`engine-capability-evidence: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main();
}
