/**
 * antigravity 13 类真实录制 ACP 回放——用真实 `AntigravityAdapter` 公开
 * start/prompt/answerPermission/cancel/dispose 回放录制 wire。
 *
 * 回放方式（与 codex app-server / claude 的录制回放同构）：
 *   · 假 ACP 服务端是**真实 Node 子进程**，经适配器的 `createProcess` 接缝启动
 *     （`createAntigravityAcpProcess({ command: process.execPath, args: [fakeAcpScript] })`），
 *     走真实 stdio NDJSON JSON-RPC 与真实 `@agentclientprotocol/sdk` 客户端对话；不 mock
 *     `child_process`，也不直调适配器私有方法。
 *   · 帧序按录制里 **out/in 的真实交错顺序**推进：脚本每收到一条真实出站帧，才消费对应
 *     的录制 out 条目并吐出其后的连续 in 帧；遇到下一条 out 条目立即停下等待。
 *     首个 `session/prompt` **之前**的服务端通知先寄存、等 prompt 出站后再按录制顺序
 *     吐出：`start()` 只等自己请求的应答，通知被处理的微任务时机会被管道分片左右，
 *     不寄存就会让同一份录制两次跑出不同的事件顺序（寄存后顺序由协议事实决定）。
 *     于是 question 的 `elicitation/create`、approval/edit 的 `session/request_permission`
 *     会在卡片处暂停等测试经公开 `answerPermission` 作答；cancel 会在 `session/cancel`
 *     通知处暂停等 `adapter.cancel()`。不靠墙钟猜协议，也不预先把 in 帧全灌进去。
 *   · `<cwd>` 占位替换为临时 cwd；`<text:length=N>` 保持原样（正文只按占位断言）。
 *     出站帧与录制 out 逐条对齐：占位按「字面相等或同长」判定（见 `matchesRecorded`）。
 *   · 出站帧原样记进 requests.jsonl（断言适配器确实发出与录制同形的帧）。
 *
 * 断言分两层：
 *   · 结构层：逐字段比对 expected.json（录制帧形状计数 / 出站帧 / EngineEvent 序列 /
 *     真实 foldMessages 消息 / 真实 toRemoteMessages 投影）。时间、随机 id、自然语言
 *     一律剔除；正文只按脱敏占位断言。
 *   · 语义层：turn 开/收各一次、stopReason（cancel 是 cancelled）、工具卡（edit 有
 *     edit 卡、subagent 有子代理卡）、提问卡被公开 answerPermission 作答、审批请求被
 *     公开作答、无 error 事件、不变量无违例。
 *
 * 四态语义沿用 `./replay.ts`：replay 逐字段比对；refresh（需 CS_SNAPSHOT_ALLOW_WRITE=1）
 * 重算 expected；eval 只跑驱动/不变量（候选评估通道用，不写盘不读期望）。
 * 夹具目录不存在时该场景整组 skip（候选根只提供子集时不能把缺席场景判成失败）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteMessage } from '@shared/remote';
import type { EngineEvent, ToolCallContent, UnifiedMessage, UsageInfo } from '@shared/types';

const electronState = vi.hoisted(() => ({ userData: '' }));
const logState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: logState,
  logDir: () => electronState.userData,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

import { AntigravityAdapter } from '../../src/main/engine/antigravity/AntigravityAdapter';
import { createAntigravityAcpProcess } from '../../src/main/engine/antigravity/AntigravityAcpProcess';
import type { AntigravitySpawnSpec } from '../../src/main/engine/antigravity/resolveAntigravity';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import {
  assertRecordAllowed,
  listScenarios,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
  type ScenarioMeta,
  type ScenarioRef,
} from './replay';

/** `snapshot.json` 里录制器额外记录的版本来源（probe = 探针实测版本）。 */
type RecordedMeta = ScenarioMeta & { engineVersionSource?: string; modelId?: string };

const ENGINE = 'antigravity';
const SCENARIOS = [
  'basic-turn',
  'question',
  'question-multi',
  'approval',
  'edit',
  'cancel',
  'shell',
  'shell-error',
  'plan',
  'background',
  'steer',
  'resume',
  'subagent',
] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const REF_OF = (scenario: ScenarioName): ScenarioRef => ({ engine: ENGINE, scenario });

/** 录制终态语义（cancel 是用户中断 → ACP `cancelled`，其余 `end_turn`）。 */
const EXPECTED_STOP_REASON: Record<ScenarioName, string> = {
  'basic-turn': 'end_turn',
  question: 'end_turn',
  'question-multi': 'end_turn',
  approval: 'end_turn',
  edit: 'end_turn',
  cancel: 'cancelled',
  shell: 'end_turn',
  'shell-error': 'end_turn',
  plan: 'end_turn',
  background: 'end_turn',
  steer: 'end_turn',
  resume: 'end_turn',
  subagent: 'end_turn',
};

type Json = Record<string, unknown>;

const dirs: string[] = [];
const adapters: AntigravityAdapter[] = [];

beforeEach(() => {
  electronState.userData = mkdtempSync(join(tmpdir(), 'cs-antigravity-replay-'));
  // compatAudit 的 logDirReady 是模块级单例；每个用例换 userData 后目录需存在。
  mkdirSync(join(electronState.userData, 'logs'), { recursive: true });
  dirs.push(electronState.userData);
});

afterEach(async () => {
  // 即使用例中途失败（如 prompt 超时）也要把真实子进程收干净，避免孤儿进程。
  for (const adapter of adapters.splice(0)) {
    try {
      await adapter.dispose();
    } catch {
      /* dispose 失败不覆盖用例本身的失败 */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 递归替换字符串里的 `<cwd>` 占位（录制 → 临时 cwd）。 */
function replaceCwdValue(value: unknown, cwd: string): unknown {
  if (typeof value === 'string') return value.split('<cwd>').join(cwd);
  if (Array.isArray(value)) return value.map((item) => replaceCwdValue(item, cwd));
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) out[key] = replaceCwdValue(item, cwd);
    return out;
  }
  return value;
}

/** 递归把临时 cwd 折回 `<cwd>` 占位（断言/期望里不见机器相关路径）。 */
function normalizeCwdValue(value: unknown, cwd: string): unknown {
  if (typeof value === 'string') return value.split(cwd).join('<cwd>');
  if (Array.isArray(value)) return value.map((item) => normalizeCwdValue(item, cwd));
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeCwdValue(item, cwd);
    return out;
  }
  return value;
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

/** proc 通道的 payload（录制契约：每行 {channel:'proc',direction:'in'|'out',payload}）。 */
function procPayloads(frames: readonly unknown[], direction: 'in' | 'out'): Json[] {
  const out: Json[] = [];
  for (const raw of frames) {
    const envelope = asRecord(raw);
    if (envelope?.channel !== 'proc' || envelope.direction !== direction) continue;
    const payload = asRecord(envelope.payload);
    if (payload) out.push(payload);
  }
  return out;
}

/** 帧的稳定标签：method，或对适配器请求的 result/error 应答。 */
function frameLabel(payload: Json): string {
  const method = asString(payload.method);
  if (method) return method;
  if (payload.result !== undefined) return 'result';
  if (payload.error !== undefined) return 'error';
  return 'unknown';
}

/** 服务端请求（权限/提问）：有 method + id，且不是应答。 */
function isServerRequest(payload: Json): boolean {
  return (
    asString(payload.method) !== undefined &&
    payload.id !== undefined &&
    payload.result === undefined &&
    payload.error === undefined
  );
}

/** 录制 out session/prompt 的 prompt 文本（脱敏占位）；缺失时直接红而不是空跑。 */
function promptTextOf(outPayloads: readonly Json[]): string {
  for (const payload of outPayloads) {
    if (payload.method !== 'session/prompt') continue;
    const params = asRecord(payload.params);
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    for (const block of blocks) {
      const text = asString(asRecord(block)?.text);
      if (text !== undefined) return text;
    }
  }
  throw new Error(`${ENGINE}: 录制缺少 out session/prompt 正文，无法回放 prompt`);
}

/** 录制 session/new 响应回填的真实 sessionId（后续 set_model/prompt 都依赖它）。 */
function recordedSessionId(inPayloads: readonly Json[]): string {
  for (const payload of inPayloads) {
    const id = asString(asRecord(payload.result)?.sessionId);
    if (id) return id;
  }
  throw new Error(`${ENGINE}: 录制缺少 session/new 响应的 sessionId`);
}

/** 录制 out session/set_model 的 modelId（回放时作为适配器 modelId 选项）。 */
function recordedModelId(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    if (payload.method !== 'session/set_model') continue;
    const modelId = asString(asRecord(payload.params)?.modelId);
    if (modelId) return modelId;
  }
  return undefined;
}

/**
 * 录制里应产出的可作答卡片数：
 *   · `session/request_permission` → 1 张；
 *   · `elicitation/create` → 每个独立问题字段 1 张（配对的 `*_other` 伴生自由文本折叠进主卡）。
 */
function recordedCardCount(inPayloads: readonly Json[]): number {
  let count = 0;
  for (const payload of inPayloads) {
    if (payload.method === 'elicitation/create') {
      const properties = asRecord(asRecord(asRecord(payload.params)?.requestedSchema)?.properties);
      if (!properties) continue;
      for (const [key, raw] of Object.entries(properties)) {
        if (key.endsWith('_other')) {
          const base = asRecord(properties[key.slice(0, -'_other'.length)]);
          const prop = asRecord(raw);
          if (base && prop?.type === 'string' && !Array.isArray(prop.enum) && !Array.isArray(prop.oneOf)) {
            continue;
          }
        }
        count += 1;
      }
      continue;
    }
    if (isServerRequest(payload)) count += 1;
  }
  return count;
}

/** 从录制 out 的许可应答反推 optionId（approval / edit 场景）。 */
function recordedPermissionOption(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    const optionId = asString(asRecord(asRecord(payload.result)?.outcome)?.optionId);
    if (optionId) return optionId;
  }
  return undefined;
}

/** 从录制 out 的 elicitation 应答反推第一个字段的答案（question 场景）。 */
function recordedQuestionAnswer(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    const content = asRecord(asRecord(payload.result)?.content);
    if (!content) continue;
    for (const value of Object.values(content)) {
      const text = asString(value);
      if (text !== undefined) return text;
    }
  }
  return undefined;
}

interface ReplayAcp {
  scriptPath: string;
  requestsPath: string;
  receiptPath: string;
}

interface ReplayEntry {
  direction: 'in' | 'out';
  payload: Json;
}

/** 录制全局帧序（含 out 指令的位置），cwd 已替换。 */
function replayEntries(frames: readonly unknown[], cwd: string): ReplayEntry[] {
  const out: ReplayEntry[] = [];
  for (const raw of frames) {
    const envelope = asRecord(raw);
    const direction = envelope?.direction;
    if (envelope?.channel !== 'proc' || (direction !== 'in' && direction !== 'out')) continue;
    const payload = asRecord(envelope.payload);
    if (!payload) continue;
    out.push({ direction, payload: replaceCwdValue(payload, cwd) as Json });
  }
  return out;
}

/**
 * 生成录制回放假 ACP 服务端（真实 Node 子进程，走真实 stdio NDJSON）。
 *
 * 子进程只做「收到真实出站帧 → 匹配录制 out 条目 → 吐出其后的连续 in 帧」这一件事，
 * 不解析语义、不裁决场景。未匹配的出站请求回最小成功应答，避免适配器因录制未覆盖的
 * 探测而挂死；匹配到的 in 帧若 id 与录制不同，按真实出站 id 改写（防御性对齐）。
 * 服务端请求（elicitation / request_permission）本身就是一条 in 帧：写完它之后
 * 下一条录制条目必然是「客户端应答」的 out 条目，flushIn 自然停在应答前等真实作答。
 */
function writeReplayAcp(
  dir: string,
  entries: readonly ReplayEntry[],
  scenario: string,
): ReplayAcp {
  const scriptPath = join(dir, 'recorded-antigravity-acp.cjs');
  const requestsPath = join(dir, 'requests.jsonl');
  const receiptPath = join(dir, 'replay-receipt.json');
  const script = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const ENTRIES = ${JSON.stringify(entries)};
const REQUESTS = ${JSON.stringify(requestsPath)};
const RECEIPT = ${JSON.stringify(receiptPath)};
const SCENARIO = ${JSON.stringify(scenario)};
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');

let idx = 0;
let written = 0;
let inbound = 0;
const idRemap = new Map();
const unmatched = [];
const held = [];
let promptSeen = false;
let receiptWritten = false;

/**
 * 写回执。首写之后仍允许覆盖：适配器 dispose 时会再发一帧（session/close），
 * 而关流/被 SIGTERM 杀的时序可能让回执先落盘 —— 只写一次的话 inbound 会永远比
 * 真实请求数少一（实测 5 vs 6）。因此后续每处理一帧都刷新一次回执，让它始终反映
 * 「进程退出前最后处理到的那一帧」。（本段在 JS 模板字面量里，注释中不得出现反引号）
 */
function writeReceipt() {
  receiptWritten = true;
  fs.writeFileSync(
    RECEIPT,
    JSON.stringify({
      scenario: SCENARIO,
      frames: written,
      inbound,
      total: ENTRIES.length,
      unmatched,
    }) + '\n',
  );
}

function writePayload(payload) {
  out(payload);
  written += 1;
}

/**
 * 吐出当前位置连续的 in 帧（遇到下一条 out 条目即停，等待真实出站帧）。
 *
 * 首个 session/prompt **之前**的服务端通知先寄存，等 prompt 出站后再按录制顺序
 * 吐出：适配器 start() 只等待自己那些请求的应答，通知被处理的确切时刻由管道
 * 分片决定 —— 同一份录制重放两次，start() 收尾事件（usage/idle）与这些通知
 * 处理事件会互相穿插。寄存后事件顺序由协议事实（prompt 已发出）决定，不再
 * 由 OS 分片噪声决定；通知之间的相对顺序、以及它们先于 PromptResponse 的事实
 * 都没有改变。
 */
function flushIn() {
  while (idx < ENTRIES.length && ENTRIES[idx].direction === 'in') {
    const payload = JSON.parse(JSON.stringify(ENTRIES[idx].payload));
    if (payload.method === undefined && payload.id !== undefined) {
      const actual = idRemap.get(String(payload.id));
      if (actual !== undefined) payload.id = actual;
    }
    if (!promptSeen && payload.method !== undefined && payload.id === undefined) {
      held.push(payload);
      idx += 1;
      continue;
    }
    writePayload(payload);
    idx += 1;
  }
  if (idx >= ENTRIES.length) writeReceipt();
}

function isResponse(frame) {
  return frame.method === undefined && (frame.result !== undefined || frame.error !== undefined);
}

/** 录制 out 条目与真实出站帧是否对齐。 */
function matches(entry, frame) {
  const payload = entry.payload;
  if (payload.method !== undefined) {
    if (frame.method !== payload.method) return false;
    // 通知（session/cancel）只比 method；请求还要求 id 存在（id 可因适配器计数器
    // 漂移而不同，匹配后按真实 id 改写后续应答）。
    if (payload.id !== undefined) return frame.id !== undefined;
    return true;
  }
  // 客户端对服务端请求（elicitation / request_permission）的应答。
  return isResponse(frame);
}

function onFrame(frame) {
  inbound += 1;
  const refreshReceipt = receiptWritten;
  fs.appendFileSync(REQUESTS, JSON.stringify(frame) + '\n');
  if (idx < ENTRIES.length && ENTRIES[idx].direction === 'out' && matches(ENTRIES[idx], frame)) {
    const entry = ENTRIES[idx];
    if (entry.payload.method !== undefined && entry.payload.id !== undefined && frame.id !== undefined) {
      idRemap.set(String(entry.payload.id), frame.id);
    }
    idx += 1;
    if (entry.payload.method === 'session/prompt' && !promptSeen) {
      promptSeen = true;
      while (held.length > 0) writePayload(held.shift());
    }
    flushIn();
    if (refreshReceipt) writeReceipt();
    return;
  }
  // dispose 期的 session/close 是**传输层生命周期帧**，录制器在回合收尾后即停手、
  // 不会把它写进 wire —— 它出现在回放里属预期，不算「录制未覆盖的出站请求」。
  if (frame.method === 'session/close') {
    if (frame.id !== undefined) out({ jsonrpc: '2.0', id: frame.id, result: {} });
    if (refreshReceipt) writeReceipt();
    return;
  }
  // 录制未覆盖的出站请求：给最小成功应答，不静默挂起。
  if (frame.id !== undefined && frame.method !== undefined) {
    unmatched.push(frame.method);
    out({ jsonrpc: '2.0', id: frame.id, result: {} });
  }
  if (refreshReceipt) writeReceipt();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (!frame || typeof frame !== 'object') return;
  onFrame(frame);
});
rl.on('close', () => {
  writeReceipt();
  process.exit(0);
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
`;
  writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o644 });
  return { scriptPath, requestsPath, receiptPath };
}

function readJsonLines(path: string): Json[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Json);
}

interface ReplayReceipt {
  scenario: string;
  frames: number;
  inbound: number;
  total: number;
  unmatched: string[];
}

function readReceipt(path: string): ReplayReceipt | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = asRecord(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed) return undefined;
  const frames = asNumber(parsed.frames);
  const inbound = asNumber(parsed.inbound);
  const total = asNumber(parsed.total);
  const unmatched = Array.isArray(parsed.unmatched)
    ? parsed.unmatched.filter((item): item is string => typeof item === 'string')
    : [];
  if (frames === undefined || inbound === undefined || total === undefined) return undefined;
  return { scenario: String(parsed.scenario ?? ''), frames, inbound, total, unmatched };
}

/** 等子进程把回执落盘（跨进程写入晚于 parent 的 stdout 处理是合法时序）。 */
async function waitForReceipt(path: string, timeoutMs = 3_000): Promise<ReplayReceipt | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const receipt = readReceipt(path);
    if (receipt) return receipt;
    if (Date.now() >= deadline) return undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = 20_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`antigravity replay: ${label} 超时（${timeoutMs}ms）`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

interface ScenarioData {
  scenario: ScenarioName;
  cwd: string;
  frames: readonly unknown[];
  inPayloads: Json[];
  outPayloads: Json[];
  promptText: string;
  sessionId: string;
  acp: ReplayAcp;
  receipt: ReplayReceipt | undefined;
}

interface ControllerState {
  answered: number;
  cancelled: boolean;
}

interface ScenarioRun {
  data: ScenarioData;
  driver: EngineTestDriver;
  report: ReturnType<EngineTestDriver['finalize']>;
  controller: ControllerState;
}

/** 选项选择（测试侧作答语义）：提问优先录制答案；审批优先录制 optionId。 */
function chooseOption(
  event: Extract<EngineEvent, { type: 'permission.request' }>,
  questionAnswer: string | undefined,
  permissionOption: string | undefined,
): string | undefined {
  const options = event.options ?? [];
  if (event.isQuestion === true) {
    const recorded = questionAnswer === undefined
      ? undefined
      : options.find((option) => option.optionId === questionAnswer);
    const firstUsable = options.find((option) => option.kind !== 'reject_once');
    return (recorded ?? firstUsable ?? options[0])?.optionId;
  }
  const preferred = permissionOption === undefined
    ? undefined
    : options.find((option) => option.optionId === permissionOption);
  const allow = options.find(
    (option) => option.kind === 'allow_once' || option.kind === 'allow_always' || option.kind === 'allow',
  );
  return (preferred ?? allow ?? options[0])?.optionId;
}

async function runScenario(scenario: ScenarioName): Promise<ScenarioRun> {
  const ref = REF_OF(scenario);
  const meta = readMeta(ref) as RecordedMeta;
  const allFrames = readWireFrames(ref);
  // resume 是两段式：第二段走 ACP `session/resume`（不回放历史，也不是 session/new），回放只跑第二段。
  const phases = scenario === 'resume' ? meta.phases : undefined;
  if (scenario === 'resume' && (phases === undefined || phases.length !== 2)) {
    throw new Error('resume: 录制缺少 phases 两段边界');
  }
  const phase1Frames = phases?.[0]?.frames ?? allFrames.length;
  const frames = scenario === 'resume' ? allFrames.slice(phase1Frames) : allFrames;
  const inPayloads = procPayloads(frames, 'in');
  const outPayloads = procPayloads(frames, 'out');
  if (inPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'in' 的 proc 帧`);
  if (outPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'out' 的 proc 帧`);
  const promptText = promptTextOf(outPayloads);
  const sessionId = recordedSessionId(inPayloads);

  const cwd = mkdtempSync(join(electronState.userData, 'cwd-'));
  const acp = writeReplayAcp(electronState.userData, replayEntries(frames, cwd), scenario);
  const recordedModel = recordedModelId(outPayloads);
  const spawnSpec: AntigravitySpawnSpec = {
    command: process.execPath,
    args: [acp.scriptPath],
    label: 'fake-antigravity-acp',
    installType: 'path',
  };

  const source = createEngineEventSource();
  const adapter = new AntigravityAdapter(
    {
      cwd,
      ...(recordedModel === undefined ? {} : { modelId: recordedModel }),
      permissionMode: 'default',
      // resume：续接的会话 id（生产就是 opts.resumeSessionId → session/load）。
      ...(scenario === 'resume' ? { resumeSessionId: sessionId } : {}),
      // 不碰真实 home 的日志/配置：failure-log 标记只读临时目录。
      env: { ...process.env, GEMINI_HOME: join(electronState.userData, 'gemini-home') },
      // 版本门走夹具的 probe 版本，不 spawn 真实 agy --version。
      probeVersion: () => meta.engineVersion ?? undefined,
      resolveSpawn: () => spawnSpec,
      createProcess: (options) => createAntigravityAcpProcess({
        ...options,
        command: process.execPath,
        args: [acp.scriptPath],
        shell: false,
      }),
      // 回放不应被墙钟看门狗干扰（帧全部瞬间到达；看门狗只测真实静默）。
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: ENGINE,
    sessionId: 'antigravity-replay',
    cwd,
    eventSource: source,
    modelId: recordedModel,
  });

  const controller: ControllerState = { answered: 0, cancelled: false };
  // steer：录制里第二个 `session/prompt` 就是注入正文（第一个是 prompt 本身）。
  const steerText = (() => {
    const prompts = outPayloads
      .filter((payload) => payload.method === 'session/prompt')
      .map((payload) => {
        const block = Array.isArray(asRecord(payload.params)?.prompt)
          ? asRecord((asRecord(payload.params)!.prompt as unknown[])[0])
          : undefined;
        return asString(block?.text);
      })
      .filter((text): text is string => text !== undefined);
    return prompts[1];
  })();
  let steerSent = false;
  const questionAnswer = recordedQuestionAnswer(outPayloads);
  const permissionOption = recordedPermissionOption(outPayloads);
  const unsubscribe = source.subscribe((event) => {
    if (event.type === 'permission.request') {
      const optionId = chooseOption(event, questionAnswer, permissionOption);
      if (optionId === undefined) return;
      controller.answered += 1;
      // 公开作答路径：适配器据此写真实 JSON-RPC 应答，假 ACP 服务端的节拍随之继续。
      driver.answerPermission(event.requestId, optionId);
      return;
    }
    // steer 场景：首条增量到达后注入补充 prompt（AG 的 steer = 接力一次 session/prompt）。
    if (
      scenario === 'steer' &&
      !steerSent &&
      (event.type === 'thinking.delta' || event.type === 'text.delta')
    ) {
      steerSent = true;
      void driver.steer(steerText ?? '').catch(() => undefined);
      return;
    }
    // cancel 场景：首条思考/正文增量到达后触发真实停止（适配器发 session/cancel 通知）。
    if (
      scenario === 'cancel' &&
      !controller.cancelled &&
      (event.type === 'thinking.delta' || event.type === 'text.delta')
    ) {
      controller.cancelled = true;
      void driver.cancel().catch(() => {});
    }
  });

  try {
    const started = await driver.start();
    expect(started.engineSessionId).toBe(sessionId);
    // plan 场景：录制里 prompt 之前有一次 mode 配置下发（session/set_config_option）——
    // 回放必须同源，否则出站序列与摘要都对不上。
    if (scenario === 'plan') await driver.setPlanMode(true);
    await withDeadline(driver.prompt(promptText), `${scenario} prompt`);
    // 先 dispose 让 session/close 出站，再读完整回执；否则新增 close 永远等不到。
    await driver.dispose({ waitForSettle: true });
    const receipt = await waitForReceipt(acp.receiptPath);
    await driver.settleChanges();
    const report = driver.finalize();
    return {
      data: { scenario, cwd, frames, inPayloads, outPayloads, promptText, sessionId, acp, receipt },
      driver,
      report,
      controller,
    };
  } finally {
    unsubscribe();
  }
}

/** usage 摘要：只留可复算的 token/调用计数字段（剔除模型名与时长）。 */
function summarizeUsage(usage: UsageInfo | undefined): Json | undefined {
  if (!usage) return undefined;
  const out: Json = {};
  if (usage.inputTokens !== undefined) out.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) out.outputTokens = usage.outputTokens;
  if (usage.totalTokens !== undefined) out.totalTokens = usage.totalTokens;
  if (usage.cachedInputTokens !== undefined) out.cachedInputTokens = usage.cachedInputTokens;
  if (usage.apiCalls !== undefined) out.apiCalls = usage.apiCalls;
  if (usage.apiCallsEstimated !== undefined) out.apiCallsEstimated = usage.apiCallsEstimated;
  if (usage.contextUsed !== undefined) out.contextUsed = usage.contextUsed;
  if (usage.contextMax !== undefined) out.contextMax = usage.contextMax;
  if (usage.approx !== undefined) out.approx = usage.approx;
  if (usage.byModel !== undefined) {
    out.byModel = usage.byModel.map((segment) => {
      const entry: Json = {
        inputTokens: segment.inputTokens,
        outputTokens: segment.outputTokens,
      };
      if (segment.cachedInputTokens !== undefined) entry.cachedInputTokens = segment.cachedInputTokens;
      if (segment.calls !== undefined) entry.calls = segment.calls;
      return entry;
    });
  }
  return out;
}

function summarizeDiff(diff: ToolCallContent['diff'], cwd: string): Json | undefined {
  if (!diff) return undefined;
  return {
    path: String(normalizeCwdValue(diff.path, cwd)),
    ...(diff.oldText === undefined ? {} : { oldText: diff.oldText }),
    ...(diff.newText === undefined ? {} : { newText: diff.newText }),
  };
}

function summarizeSubagent(subagent: NonNullable<ToolCallContent['subagent']>): Json {
  const out: Json = {};
  if (subagent.model !== undefined) out.model = subagent.model;
  if (subagent.name !== undefined) out.name = subagent.name;
  if (subagent.modelSource !== undefined) out.modelSource = subagent.modelSource;
  if (subagent.agentType !== undefined) out.agentType = subagent.agentType;
  if (subagent.stats !== undefined) out.stats = subagent.stats;
  if (subagent.resultSource !== undefined) out.resultSource = subagent.resultSource;
  if (subagent.ids !== undefined) out.idCount = subagent.ids.length;
  if (subagent.transcriptIds !== undefined) out.transcriptIdCount = subagent.transcriptIds.length;
  return out;
}

/** 子代理过程流摘要：seq/kind/结构保留，正文与输入输出按脱敏占位比对（剔除 toolCallId）。 */
function summarizeTranscript(
  entries: NonNullable<NonNullable<ToolCallContent['progress']>['transcript']>,
  cwd: string,
): Json[] {
  return entries.map((entry) => {
    const out: Json = { seq: entry.seq, kind: entry.kind };
    if (entry.text !== undefined) out.text = String(normalizeCwdValue(entry.text, cwd));
    if (entry.input !== undefined) out.input = normalizeCwdValue(entry.input, cwd);
    if (entry.output !== undefined) out.output = normalizeCwdValue(entry.output, cwd);
    if (entry.toolKind !== undefined) out.toolKind = entry.toolKind;
    if (entry.toolName !== undefined) out.toolName = entry.toolName;
    if (entry.streaming !== undefined) out.streaming = entry.streaming;
    if (entry.ok !== undefined) out.ok = entry.ok;
    return out;
  });
}

/** 工具 upsert 摘要（events 与 messages 共用；剔除 toolCallId/标题等随机或本地化字段）。 */
function summarizeToolContent(content: ToolCallContent | undefined, cwd: string): Json {
  if (!content) return {};
  const out: Json = {};
  if (content.text !== undefined) out.text = String(normalizeCwdValue(content.text, cwd));
  const diff = summarizeDiff(content.diff, cwd);
  if (diff) out.diff = diff;
  if (content.patch !== undefined) out.patch = String(normalizeCwdValue(content.patch, cwd));
  if (content.additions !== undefined) out.additions = content.additions;
  if (content.deletions !== undefined) out.deletions = content.deletions;
  if (content.changeKind !== undefined) out.changeKind = content.changeKind;
  if (content.matches !== undefined) out.matches = content.matches;
  if (content.exitCode !== undefined) out.exitCode = content.exitCode;
  if (content.command !== undefined) out.command = String(normalizeCwdValue(content.command, cwd));
  if (content.taskPrompt !== undefined) out.taskPrompt = content.taskPrompt;
  if (content.subagent !== undefined) out.subagent = summarizeSubagent(content.subagent);
  if (content.progress?.transcript !== undefined) {
    out.transcript = summarizeTranscript(content.progress.transcript, cwd);
  }
  if (content.receipt === true) out.receipt = true;
  if (content.background === true) out.background = true;
  if (content.bgTracking !== undefined) out.bgTracking = content.bgTracking;
  if (content.bgFallbackSettled === true) out.bgFallbackSettled = true;
  return out;
}

/**
 * 相邻的同 turn 增量 delta 合并成一条：expected 只关心「正文/思考占位总量 + 事件顺序」，
 * 不把上游按 token 切分的分片粒度当契约（分片粒度会随 CLI/网络抖动，是噪音）。
 * wire.recorded.in 的逐帧计数仍保留完整分片证据。
 */
function coalesceDeltas(events: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const event of events) {
    const current = asRecord(event);
    const previous = asRecord(out[out.length - 1]);
    if (
      current &&
      previous &&
      (current.type === 'text.delta' || current.type === 'thinking.delta') &&
      current.type === previous.type &&
      current.turnId === previous.turnId
    ) {
      previous.text = `${String(previous.text ?? '')}${String(current.text ?? '')}`;
      continue;
    }
    out.push(current ? { ...current } : event);
  }
  return out;
}

/** 事件摘要：只保留结构性字段；时间/时长/随机 id 一律不进来。 */
function summarizeEvents(events: readonly EngineEvent[], cwd: string): unknown[] {
  const out: unknown[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        out.push({ type: event.type, turnId: event.turnId });
        break;
      case 'text.delta':
        out.push({ type: event.type, turnId: event.turnId, text: event.text });
        break;
      case 'thinking.delta':
        out.push({ type: event.type, turnId: event.turnId, text: event.text });
        break;
      case 'session.status':
        out.push({
          type: event.type,
          status: event.status,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        });
        break;
      case 'session.meta':
        out.push({ type: event.type, patch: event.patch });
        break;
      case 'usage.update':
        out.push({
          type: event.type,
          used: event.used,
          size: event.size,
          ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
          ...(event.origin === undefined ? {} : { origin: event.origin }),
        });
        break;
      case 'turn.ended':
        out.push({
          type: event.type,
          turnId: event.turnId,
          stopReason: event.stopReason,
          backgroundPending: event.backgroundPending === true,
          ...(event.backgroundKind === undefined ? {} : { backgroundKind: event.backgroundKind }),
          ...(event.quotaExhausted === true ? { quotaExhausted: true } : {}),
          ...(event.resolvedModel === undefined ? {} : { resolvedModel: event.resolvedModel }),
          ...(event.usage === undefined ? {} : { usage: summarizeUsage(event.usage) }),
        });
        break;
      case 'commands.update':
        out.push({ type: event.type, count: event.commands.length });
        break;
      case 'models.update':
        out.push({ type: event.type, current: event.current, available: event.available });
        break;
      case 'thinking.update':
        out.push({
          type: event.type,
          current: event.current,
          available: event.available,
          ...(event.model === undefined ? {} : { model: event.model }),
        });
        break;
      case 'modes.update':
        out.push({
          type: event.type,
          current: event.current,
          available: event.available,
          planMode: event.planMode === true,
        });
        break;
      case 'goal.update':
        out.push({ type: event.type, goal: event.goal });
        break;
      case 'plan.update':
        out.push({ type: event.type, entries: event.entries });
        break;
      case 'plan.document':
        out.push({ type: event.type, text: event.text });
        break;
      case 'subagents.update':
        out.push({ type: event.type, applied: event.applied });
        break;
      case 'permission.request':
        out.push({
          type: event.type,
          isQuestion: event.isQuestion === true,
          multiSelect: event.multiSelect === true,
          canBack: event.canBack === true,
          planReview: event.planReview === true,
          options: event.options.map((option) => ({ optionId: option.optionId, kind: option.kind })),
        });
        break;
      case 'permission.resolved':
        out.push({
          type: event.type,
          ...(event.optionId === undefined ? {} : { optionId: event.optionId }),
        });
        break;
      case 'tool.upsert': {
        const content = summarizeToolContent(event.content, cwd);
        out.push({
          type: event.type,
          turnId: event.turnId,
          status: event.status,
          toolKind: event.toolKind,
          ...(event.toolName === undefined ? {} : { toolName: event.toolName }),
          ...(event.locations === undefined
            ? {}
            : { locations: event.locations.map((path) => String(normalizeCwdValue(path, cwd))) }),
          ...content,
        });
        break;
      }
      case 'error':
        // 正常场景不应有 error；若出现，保留语言无关字段（message 是自然语言，剔除）。
        out.push({ type: event.type, source: event.source, ...(event.code === undefined ? {} : { code: event.code }) });
        break;
      default:
        // 新事件类型 = 协议面变化，必须进 expected 差异（不静默吞掉）。
        out.push({ type: event.type });
        break;
    }
  }
  return coalesceDeltas(out);
}

/** 真实 foldMessages 产出的消息摘要（id/createdAt 是随机/时间，剔除）。 */
function summarizeMessages(messages: readonly UnifiedMessage[], cwd: string): unknown[] {
  return messages.map((message) => {
    switch (message.kind) {
      case 'text':
        return { kind: message.kind, turnId: message.turnId, text: message.text, streaming: message.streaming };
      case 'thinking':
        return { kind: message.kind, turnId: message.turnId, text: message.text, streaming: message.streaming };
      case 'tool_call':
        return {
          kind: message.kind,
          turnId: message.turnId,
          status: message.status,
          toolKind: message.toolKind,
          ...(message.toolName === undefined ? {} : { toolName: message.toolName }),
          ...(message.locations === undefined
            ? {}
            : { locations: message.locations.map((path) => String(normalizeCwdValue(path, cwd))) }),
          ...summarizeToolContent(message.content, cwd),
        };
      case 'permission':
        return {
          kind: message.kind,
          turnId: message.turnId,
          optionIds: message.options.map((option) => option.optionId),
          ...(message.answeredOptionId === undefined
            ? {}
            : { answeredOptionId: message.answeredOptionId }),
        };
      case 'ask_user':
        return {
          kind: message.kind,
          turnId: message.turnId,
          multiSelect: message.multiSelect === true,
          canBack: message.canBack === true,
          ...(message.answeredOptionId === undefined
            ? {}
            : { answeredOptionId: message.answeredOptionId }),
          ...(message.options === undefined
            ? {}
            : { optionIds: message.options.map((option) => option.optionId) }),
        };
      case 'turn_end':
        return {
          kind: message.kind,
          turnId: message.turnId,
          stopReason: message.stopReason,
          backgroundPending: message.backgroundPending === true,
          engine: message.engine,
          ...(message.modelId === undefined ? {} : { modelId: message.modelId }),
          ...(message.resolvedModel === undefined ? {} : { resolvedModel: message.resolvedModel }),
          ...(message.usage === undefined ? {} : { usage: summarizeUsage(message.usage) }),
        };
      default:
        return { kind: message.kind, turnId: message.turnId };
    }
  });
}

/** 真实 toRemoteMessages 投影摘要（手机端消费面）；只留结构性字段。 */
function summarizeRemoteMessages(remoteMessages: readonly RemoteMessage[], cwd: string): unknown[] {
  return remoteMessages.map((message) => {
    switch (message.kind) {
      case 'text':
        return { kind: message.kind, turnId: message.turnId, text: message.text, streaming: message.streaming };
      case 'thinking':
        return { kind: message.kind, turnId: message.turnId, text: message.text, streaming: message.streaming };
      case 'tool_call': {
        const out: Json = {
          kind: message.kind,
          turnId: message.turnId,
          status: message.status,
          toolKind: message.toolKind,
          ...(message.toolName === undefined ? {} : { toolName: message.toolName }),
          ...(message.locations === undefined
            ? {}
            : { locations: message.locations.map((path) => String(normalizeCwdValue(path, cwd))) }),
        };
        if (message.detail !== undefined) out.detail = String(normalizeCwdValue(message.detail, cwd));
        if (message.command !== undefined) out.command = String(normalizeCwdValue(message.command, cwd));
        if (message.changeKind !== undefined) out.changeKind = message.changeKind;
        if (message.additions !== undefined) out.additions = message.additions;
        if (message.deletions !== undefined) out.deletions = message.deletions;
        if (message.exitCode !== undefined) out.exitCode = message.exitCode;
        if (message.matches !== undefined) out.matches = message.matches;
        if (message.task !== undefined) {
          const task: Json = {};
          if (message.task.taskPrompt !== undefined) task.taskPrompt = message.task.taskPrompt;
          if (message.task.subagent !== undefined) {
            const subagent: Json = {};
            if (message.task.subagent.model !== undefined) subagent.model = message.task.subagent.model;
            if (message.task.subagent.agentType !== undefined) subagent.agentType = message.task.subagent.agentType;
            if (message.task.subagent.resultSource !== undefined) {
              subagent.resultSource = message.task.subagent.resultSource;
            }
            if (message.task.subagent.transcriptIds !== undefined) {
              subagent.transcriptIdCount = message.task.subagent.transcriptIds.length;
            }
            task.subagent = subagent;
          }
          if (message.task.progress?.transcript !== undefined) {
            task.transcript = message.task.progress.transcript.map((entry) => {
              const row: Json = { seq: entry.seq, kind: entry.kind };
              if (entry.text !== undefined) row.text = String(normalizeCwdValue(entry.text, cwd));
              if (entry.input !== undefined) row.input = normalizeCwdValue(entry.input, cwd);
              if (entry.output !== undefined) row.output = normalizeCwdValue(entry.output, cwd);
              if (entry.toolKind !== undefined) row.toolKind = entry.toolKind;
              if (entry.toolName !== undefined) row.toolName = entry.toolName;
              if (entry.streaming !== undefined) row.streaming = entry.streaming;
              if (entry.ok !== undefined) row.ok = entry.ok;
              return row;
            });
          }
          out.task = task;
        }
        return out;
      }
      case 'turn_end':
        return { kind: message.kind, turnId: message.turnId, stopReason: message.stopReason };
      case 'permission':
        return {
          kind: message.kind,
          turnId: message.turnId,
          optionIds: message.options.map((option) => option.optionId),
          ...(message.answeredOptionId === undefined
            ? {}
            : { answeredOptionId: message.answeredOptionId }),
        };
      case 'ask_user':
        return {
          kind: message.kind,
          turnId: message.turnId,
          multiSelect: message.multiSelect === true,
          canBack: message.canBack === true,
          ...(message.answeredOptionId === undefined
            ? {}
            : { answeredOptionId: message.answeredOptionId }),
          ...(message.options === undefined
            ? {}
            : { optionIds: message.options.map((option) => option.optionId) }),
        };
      default:
        return { kind: message.kind, turnId: message.turnId };
    }
  });
}

/** 出站帧归一：cwd 折回 `<cwd>`（时间/随机 id 由 normalizeTokens 统一令牌化）。 */
function normalizeOutbound(frames: readonly Json[], cwd: string): Json[] {
  return frames.map((frame) => normalizeCwdValue(frame, cwd) as Json);
}

/**
 * 录制 `<text:length=N>` 占位 ↔ 真实字符串的等形判定：
 *   · 录制里的占位原样出现在出站帧时（本轮 prompt 文本、回显正文）按字面相等；
 *   · 真实参数被脱敏成占位时（cwd 之外，如 initialize clientInfo.name），只要求**同长**
 *     —— 正文内容不作为契约。
 */
function matchesRecordedPlaceholder(actual: unknown, recorded: unknown): boolean {
  if (typeof recorded === 'string') {
    const placeholder = /^<text:length=(\d+)>$/.exec(recorded);
    if (placeholder) {
      return (
        typeof actual === 'string' &&
        (actual === recorded || actual.length === Number(placeholder[1]))
      );
    }
    return actual === recorded;
  }
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(actual) &&
      actual.length === recorded.length &&
      recorded.every((item, index) => matchesRecordedPlaceholder(actual[index], item))
    );
  }
  if (recorded && typeof recorded === 'object') {
    const actualRecord = asRecord(actual);
    if (!actualRecord) return false;
    const recordedKeys = Object.keys(recorded as Json).sort();
    const actualKeys = Object.keys(actualRecord).sort();
    if (recordedKeys.length !== actualKeys.length) return false;
    if (recordedKeys.some((key, index) => key !== actualKeys[index])) return false;
    return recordedKeys.every((key) =>
      matchesRecordedPlaceholder(actualRecord[key], (recorded as Json)[key]),
    );
  }
  return actual === recorded;
}

/** wire 摘要：录制帧形状 + 假 ACP 服务端实收回放出站帧 + 回放帧数回执。 */
function summarizeWire(data: ScenarioData, requests: readonly Json[]): Json {
  const receipt = data.receipt ?? readReceipt(data.acp.receiptPath);
  return {
    recorded: {
      total: data.frames.length,
      channels: countBy(
        data.frames
          .map(asRecord)
          .filter((frame): frame is Json => frame !== undefined)
          .map((frame) => `${String(frame.channel ?? '')}:${String(frame.direction ?? '')}`),
      ),
      in: countBy(data.inPayloads.map(frameLabel)),
      out: countBy(data.outPayloads.map(frameLabel)),
    },
    replayed: {
      frames: receipt?.frames ?? 0,
      inbound: receipt?.inbound ?? 0,
      unmatched: receipt?.unmatched ?? [],
    },
    outbound: normalizeOutbound(requests, data.cwd),
  };
}

function summarizeRun(run: ScenarioRun, requests: readonly Json[]): Json {
  return {
    scenario: run.data.scenario,
    events: summarizeEvents(run.driver.events, run.data.cwd),
    eventTypes: [...new Set(run.driver.events.map((event) => event.type))],
    messages: summarizeMessages(run.driver.messages, run.data.cwd),
    remoteMessages: summarizeRemoteMessages(run.driver.remoteMessages, run.data.cwd),
    wire: summarizeWire(run.data, requests),
  };
}

/** 场景夹具是否存在：缺目录/缺 wire 时整组 skip（候选根只提供子集不是失败）。 */
function scenarioAvailable(scenario: ScenarioName): boolean {
  try {
    return listScenarios(ENGINE).includes(scenario);
  } catch {
    return false;
  }
}

/** 文本消息正文只按脱敏占位聚合断言。 */
const PLACEHOLDER_TEXT_RE = /^(?:<text:length=\d+>)+$/;

for (const scenario of SCENARIOS) {
  describe.skipIf(!scenarioAvailable(scenario))(`antigravity 录制回放：${scenario}`, () => {
    it('夹具存在且元数据可审计', () => {
      const ref = REF_OF(scenario);
      expect(listScenarios(ENGINE)).toContain(scenario);
      const meta = readMeta(ref) as RecordedMeta;
      expect(meta.normalizer).toBe('antigravity.acp');
      expect(meta.source).toBe('recorded');
      expect(meta.protocolGen).toBe('antigravity.acp.v1');
      expect(meta.engineVersion).toBeTruthy();
      // 基线 replay/refresh 钉死录制版本；eval 通道要能评估升级后的候选录制，
      // 只要求版本可审计（否则候选一升版就把「能不能驱动」误判成 BLOCKED）。
      if (snapshotMode() !== 'eval') {
        expect(meta.engineVersion).toBe('1.5.8');
        expect(meta.engineVersionSource).toBe('probe');
        expect(meta.modelId).toBe('gemini-3.8-flash');
      }
      if (scenario === 'resume') {
        expect(meta.phases).toHaveLength(2);
        expect(meta.phases?.[0]?.frames).toBeGreaterThan(0);
        expect(meta.phases?.[1]?.frames).toBeGreaterThan(0);
      }

      const frames = readWireFrames(ref);
      const inPayloads = procPayloads(frames, 'in');
      const outPayloads = procPayloads(frames, 'out');
      expect(frames.length).toBeGreaterThan(0);
      // 握手顺序：initialize → session/new → set_model → set_config_option → prompt。
      expect(outPayloads[0]?.method).toBe('initialize');
      expect(outPayloads[1]?.method).toBe('session/new');
      expect(outPayloads.some((payload) => payload.method === 'session/set_model')).toBe(true);
      expect(outPayloads.some((payload) => payload.method === 'session/set_config_option')).toBe(true);
      expect(outPayloads.some((payload) => payload.method === 'session/prompt')).toBe(true);
      expect(inPayloads.length).toBeGreaterThan(0);
      // 每份录制都必须以一条 PromptResponse 收尾（stopReason 是回合终态的唯一真源）。
      expect(
        inPayloads.some((payload) => asString(asRecord(payload.result)?.stopReason) !== undefined),
      ).toBe(true);
    });

    it('真实 AntigravityAdapter 回放录制 wire（foldMessages + 不变量）', async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);

      const run = await runScenario(scenario);
      const { data } = run;
      const requests = readJsonLines(data.acp.requestsPath);
      const summary = normalizeTokens(summarizeRun(run, requests)) as Json;

      // ---- 语义层（与 expected 无关，任何模式都跑） ----------------------------
      const events = run.driver.events;
      const started = events.filter((event) => event.type === 'turn.started');
      const ended = events.filter(
        (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
      );
      expect(started).toHaveLength(1);
      expect(ended).toHaveLength(1);
      expect(ended[0]?.stopReason).toBe(EXPECTED_STOP_REASON[scenario]);
      expect(events.filter((event) => event.type === 'error')).toEqual([]);

      if (scenario === 'plan') {
        // 场景级断言：plan 必须经 ACP 配置面真的下发（session/set_config_option mode=plan），
        // 并由适配器反映到 modes.update{planMode:true}。
        const planConfig = data.outPayloads.filter(
          (payload) =>
            payload.method === 'session/set_config_option' &&
            asRecord(payload.params)?.configId === 'mode' &&
            asRecord(payload.params)?.value === 'plan',
        );
        expect(planConfig.length, 'plan 场景没有下发 session/set_config_option{mode:plan}').toBeGreaterThan(0);
        const planModes = events.filter(
          (event) =>
            event.type === 'modes.update' &&
            (event as Extract<EngineEvent, { type: 'modes.update' }>).planMode === true,
        );
        expect(planModes.length, 'plan 场景没有 modes.update{planMode:true}').toBeGreaterThan(0);
        const planOutput =
          events.some((event) => event.type === 'plan.update' && event.entries.length > 0) ||
          events.some((event) => event.type === 'tool.upsert' && event.toolKind === 'edit') ||
          run.driver.messages.some((message) => message.kind === 'text' && message.text.trim().length > 0);
        expect(planOutput, 'plan 只有模式旗标，没有计划正文、plan.update 或计划产物').toBe(true);
      }

      // 回放脚手架真实生效：假 ACP 服务端收到全部录制 out 帧、按序写回全部录制 in 帧。
      expect(data.receipt?.scenario).toBe(scenario);
      expect(data.receipt?.frames).toBe(data.inPayloads.length);
      expect(data.receipt?.inbound).toBe(requests.length);
      expect(data.receipt?.unmatched).toEqual([]);
      // dispose 期的 `session/close` 属**传输生命周期**，录制面有无它取决于「录制器停手」与
      // 「适配器 dispose」的先后（实测两者都出现过：basic-turn 录不到、background/resume 录到了）。
      // 对齐帧数时**两端各剥掉尾部 close**，对「多录一条」和「少录一条」对称容忍；
      // 中间的 close（真·协议差异）不受影响。
      const stripTailClose = (list: readonly Json[]): readonly Json[] =>
        list.length > 0 && list[list.length - 1]?.method === 'session/close' ? list.slice(0, -1) : list;
      expect(stripTailClose(requests)).toHaveLength(stripTailClose(data.outPayloads).length);

      // 出站帧与录制 out 逐条对齐（同长占位判定）。
      // 历史 question / question-multi 录制于修复前，客户端会给伴生 `q{n}_other` 多发一个 `"skip"`（4 字符）；
      // 修复后伴生字段已折叠进主卡，未填写自由文本时不再回传 `q{n}_other`。
      const stripFoldedOtherSkip = (frame: Json | undefined): Json | undefined => {
        if (!frame) return frame;
        const result = asRecord(frame.result);
        const content = asRecord(result?.content);
        if (result?.action !== 'accept' || !content) return frame;
        const cleaned: Json = {};
        for (const [key, value] of Object.entries(content)) {
          if (
            key.endsWith('_other') &&
            value === '<text:length=4>' &&
            content[key.slice(0, -'_other'.length)] !== undefined
          ) {
            continue;
          }
          cleaned[key] = value;
        }
        return { ...frame, result: { ...result, content: cleaned } };
      };
      for (let index = 0; index < data.outPayloads.length; index += 1) {
        const actual = normalizeOutbound([requests[index] ?? {}], data.cwd)[0];
        const recorded = stripFoldedOtherSkip(data.outPayloads[index]);
        expect(
          matchesRecordedPlaceholder(actual, recorded),
          `${scenario} 第 ${index + 1} 条出站帧与录制不符：${JSON.stringify(actual)} vs ${JSON.stringify(recorded)}`,
        ).toBe(true);
      }
      // 握手参数可核：建会话请求的 cwd 是临时 cwd；prompt 的 sessionId 是录制真实会话。
      // resume 场景走 `session/resume`（不回放历史，也没有 session/new），按入口分别核对。
      const openRequest = requests.find((request) =>
        scenario === 'resume' ? request.method === 'session/resume' : request.method === 'session/new',
      );
      expect(asRecord(openRequest?.params)?.cwd).toBe(data.cwd);
      if (scenario === 'resume') {
        // 续接的会话 id 必须是第一段那个，且不得降级 load/new。
        expect(asRecord(openRequest?.params)?.sessionId).toBe(data.sessionId);
        expect(requests.some((request) => request.method === 'session/new')).toBe(false);
        expect(requests.some((request) => request.method === 'session/load')).toBe(false);
        expect(requests.some((request) => request.method === 'session/close')).toBe(true);
      }
      const prompt = requests.find((request) => request.method === 'session/prompt');
      expect(asRecord(prompt?.params)?.sessionId).toBe(data.sessionId);
      if (scenario === 'steer') {
        expect(requests.filter((request) => request.method === 'session/prompt')).toHaveLength(2);
      }
      const titleUpdates = data.inPayloads
        .map((payload) => asRecord(asRecord(payload.params)?.update))
        .filter((update): update is Json => update?.sessionUpdate === 'session_info_update');
      for (const update of titleUpdates) {
        expect(
          events.some((event) => event.type === 'session.meta' && event.patch.title === update.title),
          'session_info_update.title 必须投影到 session.meta',
        ).toBe(true);
      }

      // 权限/提问卡：录制里每条服务端请求的每个表单字段都必须真的出卡并被公开路径作答。
      const expectedCards = recordedCardCount(data.inPayloads);
      const permissionEvents = events.filter(
        (event): event is Extract<EngineEvent, { type: 'permission.request' }> =>
          event.type === 'permission.request',
      );
      expect(permissionEvents).toHaveLength(expectedCards);
      expect(run.controller.answered).toBe(expectedCards);

      // 主线程正文消息数与录制一致（占位正文，流式已收尾）。
      // cancel 在首条思考增量后即中断，本来就没有 assistant 正文消息。
      const textMessages = run.driver.messages.filter(
        (message): message is Extract<UnifiedMessage, { kind: 'text' }> => message.kind === 'text',
      );
      if (scenario !== 'cancel') expect(textMessages.length).toBeGreaterThan(0);
      for (const message of textMessages) {
        expect(message.text).toMatch(PLACEHOLDER_TEXT_RE);
        expect(message.streaming).toBe(false);
      }

      // 工具卡语义：edit 必须有 edit 类卡；subagent 必须有子代理卡。
      const toolUpserts = events.filter(
        (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> => event.type === 'tool.upsert',
      );
      const usageUpdates = data.inPayloads
        .map((payload) => asRecord(asRecord(payload.params)?.update))
        .filter((update): update is Json => update?.sessionUpdate === 'usage_update');
      expect(usageUpdates.length, `${scenario} 缺少 agy 1.5.8 上下文水位帧`).toBeGreaterThan(0);
      const lastUsage = usageUpdates.at(-1)!;
      expect(ended[0]?.usage?.contextUsed).toBe(asNumber(lastUsage.used));
      expect(ended[0]?.usage?.contextMax).toBe(asNumber(lastUsage.size));
      if (scenario === 'edit') {
        const editCards = toolUpserts.filter((event) => event.toolKind === 'edit');
        expect(editCards.length).toBeGreaterThan(0);
        expect(editCards.some((event) => event.content?.diff !== undefined)).toBe(true);
        expect(
          editCards.some((event) =>
            (event.locations ?? []).some((path) => path.endsWith('WIRE_EDIT.txt')),
          ),
        ).toBe(true);
      }
      if (scenario === 'background') {
        expect(
          events.some((event) => event.type === 'background.status' && event.change === 'started' && event.alive > 0),
          'background 没有后台计数快照',
        ).toBe(true);
        expect(
          events.some((event) => event.type === 'background.task.upsert' && event.task.status === 'running'),
          'background 没有 running 任务明细',
        ).toBe(true);
        expect(toolUpserts.some((event) => event.content?.background === true)).toBe(true);
        expect(ended[0]?.backgroundPending).toBe(true);
      }
      if (scenario === 'shell-error') {
        // agy 的 ACP `tool_call.status` **不把非零退出映射成 failed**：实测失败命令的终态
        // 仍是 `completed`（错误只在正文，脱敏后不可判）。所以这条夹具只能证明
        // 「失败命令不打断回合、卡片照样收口」，**不能**证明「卡面显示失败」——
        // 后者在 agy 上不可测（录制器侧 STATUSLESS_FAILURE_ENGINES 有同样的登记）。
        const shells = toolUpserts.filter((event) => event.toolKind === 'execute');
        expect(shells.length, 'shell-error 没有命令卡').toBeGreaterThan(0);
        expect(shells.at(-1)?.status, 'agy 失败命令的终态语义变了（原为 completed）').toBe('completed');
        expect(shells.at(-1)?.content?.exitCode, 'rawOutput.exit_code 必须投影到工具卡').toBe(1);
      }
      if (scenario === 'subagent') {
        const taskCards = toolUpserts.filter((event) => event.toolKind === 'task');
        expect(taskCards.length).toBeGreaterThan(0);
        expect(taskCards.some((event) => event.content?.subagent !== undefined)).toBe(true);
        // 此录制只有 ACP 空 completed 派发回执，没有子代理结果帧；不得把回执收灰成任务完成。
        expect(taskCards.at(-1)?.status).toBe('in_progress');
        expect(taskCards.at(-1)?.content).toMatchObject({ background: true, bgTracking: 'live' });
        expect(taskCards.at(-1)?.content?.receipt).not.toBe(true);
        expect(ended[0]?.backgroundPending).toBe(true);
        const backgroundEvents = events.filter(
          (event): event is Extract<EngineEvent, { type: 'background.status' }> => event.type === 'background.status',
        );
        expect(backgroundEvents.some((event) => event.change === 'started' && event.alive === 1)).toBe(true);
        expect(backgroundEvents.at(-1)).toMatchObject({ alive: 0, pending: 0 });
        expect(
          run.driver.messages.some(
            (message) =>
              message.kind === 'tool_call' &&
              message.toolKind === 'task' &&
              message.content?.subagent !== undefined,
          ),
        ).toBe(true);
      }
      if (scenario === 'question') {
        // 提问卡由 elicitation/create 逐字段产出，必须有 isQuestion 卡且被作答。
        expect(permissionEvents.some((event) => event.isQuestion === true)).toBe(true);
        expect(
          run.driver.messages.some(
            (message) => message.kind === 'ask_user' && message.answeredOptionId !== undefined,
          ),
        ).toBe(true);
      }
      if (scenario === 'approval') {
        // 审批请求由 session/request_permission 产出，必须有非提问卡且被作答。
        expect(permissionEvents.some((event) => event.isQuestion === false)).toBe(true);
        expect(
          run.driver.messages.some(
            (message) => message.kind === 'permission' && message.answeredOptionId !== undefined,
          ),
        ).toBe(true);
      }
      if (scenario === 'cancel') {
        expect(run.controller.cancelled).toBe(true);
        expect(requests.some((request) => request.method === 'session/cancel')).toBe(true);
      }

      // 不变量监视器 + 变更串行链。
      expect(run.report.ok).toBe(true);
      expect(run.report.violations).toEqual([]);
      expect(run.report.openTurns).toEqual([]);
      expect(run.driver.errors).toEqual([]);

      // ---- 结构层（expected.json） --------------------------------------------
      if (mode === 'refresh') {
        writeExpected(REF_OF(scenario), summary);
      } else if (mode !== 'eval') {
        const expected = readExpected(REF_OF(scenario));
        expect(stableStringify(summary)).toBe(stableStringify(expected));
      }
    });
  });
}
