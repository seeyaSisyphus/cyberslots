/**
 * codex 真实录制回放（basic-turn / question / approval / edit / cancel / subagent）——
 * 用真实 `CodexAdapter` 公开 start/prompt/answerPermission/cancel/dispose 回放录制 wire，
 * 而不是直调私有 `onNotification`（那条旧通道见 `codex.replay.test.ts`，只覆盖 legacy 夹具）。
 *
 * 回放方式（与 claude 的录制回放同构）：
 *   · 假 app-server 是**真实 Node 子进程**，经生产 `cliEntry` 接缝（resolveCodexCli →
 *     node `<脚本>` app-server）启动；不 mock `child_process`、不注入 `createProcess`。
 *   · 帧序按录制里 **out/in 的真实交错顺序**推进。codex 的 wire 是 NDJSON JSON-RPC
 *     但帧内无 `jsonrpc` 字段（见 src/main/engine/codex/rpc.ts），所以 out 帧分三类：
 *       - 适配器请求（`id`+`method`，initialize/thread/start/turn/start/thread/list）；
 *       - 适配器通知（只有 `method`，initialized）；
 *       - 适配器对**服务端请求**的应答（只有 `id`+`result`，审批/提问回包）。
 *     脚本只在收到真实出站帧时才消费对应的 out 条目并吐出后续 in 帧：
 *     服务端请求（`item/<kind>/requestApproval`、`item/tool/requestUserInput`）会因此
 *     暂停在审批/提问卡上等测试作答；cancel 会暂停在 `turn/interrupt` 上等真实指令。
 *     不靠墙钟猜协议，也不预先把 in 帧全灌进去。
 *   · `<cwd>` 占位替换为临时 cwd；`<text:length=N>` 保持原样（正文只按占位断言）。
 *     录制 out 里的 `<text:length=N>` 与真实参数按「同长占位」对齐（如 approvalPolicy
 *     `on-request` 与 `<text:length=10>`）——见 `matchesRecorded`。
 *   · 出站帧原样记进 requests.jsonl（断言适配器确实发出与录制同形的帧）。
 *
 * 断言分两层：
 *   · 结构层：逐字段比对 expected.json（录制帧形状计数 / 出站帧 / EngineEvent 序列 /
 *     真实 foldMessages 消息 / 真实 toRemoteMessages 投影）。时间、随机 id、自然语言
 *     一律剔除；正文只按脱敏占位断言。
 *   · 语义层：turn 开/收各一次、stopReason（cancel 是 interrupted）、消息数、工具卡
 *     （edit 有 edit 卡、subagent 有 toolName:'subagent' 卡）、无 error 事件、不变量无违例。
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

import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import {
  assertRecordAllowed,
  assertBuildStreamProjection,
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

/** `snapshot.json` 里 codex 录制器额外记录的版本来源（probe = 探针实测版本）。 */
type RecordedMeta = ScenarioMeta & { engineVersionSource?: string };

const ENGINE = 'codex';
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
  'steer',
  'resume',
  'compact',
  'subagent',
] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const REF_OF = (scenario: ScenarioName): ScenarioRef => ({ engine: ENGINE, scenario });

/** 录制终态语义（cancel 是用户中断，其余 completed → end_turn）。 */
const EXPECTED_STOP_REASON: Record<ScenarioName, string> = {
  'basic-turn': 'end_turn',
  question: 'end_turn',
  'question-multi': 'end_turn',
  approval: 'end_turn',
  edit: 'end_turn',
  cancel: 'interrupted',
  shell: 'end_turn',
  'shell-error': 'end_turn',
  plan: 'end_turn',
  steer: 'end_turn',
  resume: 'end_turn',
  // 压缩回合在 codex 里是后台回合：终态是 background（不是用户可见的 end_turn）。
  compact: 'background',
  subagent: 'end_turn',
};

type Json = Record<string, unknown>;

const dirs: string[] = [];
const adapters: CodexAdapter[] = [];

beforeEach(() => {
  electronState.userData = mkdtempSync(join(tmpdir(), 'cs-codex-appserver-replay-'));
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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

/** 服务端请求（审批/提问）方法名；in 帧里这些会挂起等测试作答。 */
function isServerRequest(payload: Json): boolean {
  return (
    asString(payload.method) !== undefined &&
    payload.id !== undefined &&
    (payload.result === undefined && payload.error === undefined)
  );
}

/** 录制 out turn/start 的 prompt 文本（脱敏占位）；缺失时直接红而不是空跑。 */
function promptTextOf(outPayloads: readonly Json[]): string {
  for (const payload of outPayloads) {
    if (payload.method !== 'turn/start') continue;
    const params = asRecord(payload.params);
    const input = Array.isArray(params?.input) ? params.input : [];
    for (const item of input) {
      const text = asString(asRecord(item)?.text);
      if (text !== undefined) return text;
    }
  }
  throw new Error(`${ENGINE}: 录制缺少 out turn/start input 正文，无法回放 prompt`);
}

/**
 * 录制里钉住的模型 id（`--model-id` 录制时落进 `thread/start.params.model`）。
 * 回放必须同源补进 `CodexAdapterOptions.modelId`，否则出站 `thread/start` 缺 `model`，
 * 与录制帧对不上（eval 判失败）。旧录制没有该字段 → 返回 undefined，回放保持原样。
 * resume 第二段没有 `thread/start`，回退到 `turn/start.params.model`；只接受非空 string。
 */
function recordedModelId(outPayloads: readonly Json[]): string | undefined {
  for (const method of ['thread/start', 'turn/start']) {
    for (const payload of outPayloads) {
      if (payload.method !== method) continue;
      const modelId = asString(asRecord(payload.params)?.model);
      if (modelId !== undefined) return modelId;
    }
  }
  return undefined;
}

/** 录制里 thread/start 响应回填的真实 threadId（分流与 turn/start 都依赖它）。 */
function recordedThreadId(inPayloads: readonly Json[]): string {
  for (const payload of inPayloads) {
    const result = asRecord(payload.result);
    const thread = asRecord(result?.thread);
    const id = asString(thread?.id);
    if (id) return id;
  }
  throw new Error(`${ENGINE}: 录制缺少 thread/start 响应的 thread.id`);
}

/** 服务端请求（审批/提问）帧数：每个都应产出一张可作答的卡。 */
/** 期望的作答次数：一条 `item/tool/requestUserInput` 可带多个子问题（逐问出卡），其余请求各 1 张。 */
function expectedPromptCount(inPayloads: readonly Json[]): number {
  let total = 0;
  for (const payload of inPayloads) {
    if (!isServerRequest(payload)) continue;
    const questions = asRecord(payload.params)?.questions;
    total += Math.max(1, Array.isArray(questions) ? questions.length : 0);
  }
  return total;
}

/** 从录制 out 的审批回包反推 decision（accept / acceptForSession / decline）。 */
function recordedApprovalDecision(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    const result = asRecord(payload.result);
    const decision = asString(result?.decision);
    if (decision) return decision;
  }
  return undefined;
}

/** 从录制 out 的 `turn/steer` 提取注入正文（占位串原样回放，保证出站帧逐字一致）。 */
function recordedSteerText(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    if (payload.method !== 'turn/steer') continue;
    const input = asRecord(payload.params)?.input;
    const first = Array.isArray(input) ? asRecord(input[0]) : undefined;
    const text = asString(first?.text);
    if (text !== undefined) return text;
  }
  return undefined;
}

/**
 * 从录制 out 的 `turn/steer` 提取请求方消息 id（原样回放，出站帧才能逐字对齐）。
 * 旧录制里该字段是 `null`（未带消息 id）→ 返回 undefined，回放按「不传」处理。
 */
function recordedSteerMessageId(outPayloads: readonly Json[]): string | undefined {
  for (const payload of outPayloads) {
    if (payload.method !== 'turn/steer') continue;
    const messageId = asString(asRecord(payload.params)?.clientUserMessageId);
    if (messageId !== undefined) return messageId;
  }
  return undefined;
}

/** 从录制 out 的提问回包反推用户答案（按提问顺序展开；多问时逐张卡消费）。 */
function recordedQuestionAnswers(outPayloads: readonly Json[]): string[] {
  for (const payload of outPayloads) {
    const answers = asRecord(asRecord(payload.result)?.answers);
    if (!answers) continue;
    const out: string[] = [];
    for (const entry of Object.values(answers)) {
      const list = Array.isArray(asRecord(entry)?.answers) ? (asRecord(entry)?.answers as unknown[]) : [];
      for (const value of list) {
        const text = asString(value);
        if (text !== undefined) out.push(text);
      }
    }
    if (out.length > 0) return out;
  }
  return [];
}

interface ReplayCli {
  cliEntry: string;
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
 * 生成录制回放假 app-server（真实 Node 子进程，走生产 spawn 路径）。
 *
 * 子进程只做「收到出站帧 → 匹配录制 out 条目 → 吐出后续 in 帧」这一件事，
 * 不解析内容、不裁决场景。未匹配的请求回最小成功应答（thread/list 回空列表），
 * 避免适配器因录制未覆盖的探测而挂死；匹配到的 in 帧若 id 与录制不同，
 * 按真实出站 id 改写（同一适配器重放时 id 通常一致，这里是防御性对齐）。
 *
 * **in 帧逐条送达（每条让出一次事件循环）**：真机上每条 in 帧都是独立到达的，
 * 适配器的 `await` 续体（例如在途 `thread/list` 应答）会在后续通知之前跑完。
 * 若把剩余 in 帧同步灌完，适配器会在一个突发里先处理完所有通知（子代理场景里
 * 子线程 `turn/completed` 会先关卡），之后才轮到应答续体 —— 0.175.0 实测因此
 * 多发一次录制里不存在的 `thread/list` 补拉（见 subagent 场景）。
 */
function writeReplayCli(
  dir: string,
  entries: readonly ReplayEntry[],
  scenario: string,
): ReplayCli {
  const cliEntry = join(dir, 'recorded-codex-appserver.cjs');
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
const EMPTY_THREAD_LIST = { data: [], readStates: {}, nextCursor: null, backwardsCursor: null };

let idx = 0;
let written = 0;
let inbound = 0;
const idRemap = new Map();
const unmatched = [];
let receiptWritten = false;

function genericResult(frame) {
  if (frame.id === undefined) return;
  if (frame.method === 'thread/list') {
    out({ id: frame.id, result: EMPTY_THREAD_LIST });
    return;
  }
  out({ id: frame.id, result: {} });
}

function writeReceipt() {
  if (receiptWritten) return;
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

/** 送出当前位置这一条 in 帧（调用方负责在两次送出之间让出事件循环）。 */
function deliverOneIn() {
  const payload = JSON.parse(JSON.stringify(ENTRIES[idx].payload));
  if (payload.method === undefined && payload.id !== undefined) {
    const actual = idRemap.get(String(payload.id));
    if (actual !== undefined) payload.id = actual;
  }
  out(payload);
  written += 1;
  idx += 1;
}

/** 录制 out 条目与真实出站帧是否对齐。 */
function matches(entry, frame) {
  const payload = entry.payload;
  if (payload.method !== undefined) {
    if (frame.method !== payload.method) return false;
    // 通知（initialized）只比 method；请求还要求 id 存在（id 可因适配器计数器
    // 漂移而不同，匹配后按真实 id 改写后续应答）。
    if (payload.id !== undefined) return frame.id !== undefined;
    return true;
  }
  // 适配器对服务端请求的应答：同 id + result/error。
  return (
    frame.method === undefined &&
    payload.id !== undefined &&
    String(frame.id) === String(payload.id) &&
    (frame.result !== undefined || frame.error !== undefined)
  );
}

function onFrame(frame) {
  inbound += 1;
  fs.appendFileSync(REQUESTS, JSON.stringify(frame) + '\n');
  if (idx < ENTRIES.length && ENTRIES[idx].direction === 'out' && matches(ENTRIES[idx], frame)) {
    const entry = ENTRIES[idx];
    if (entry.payload.method !== undefined && entry.payload.id !== undefined && frame.id !== undefined) {
      idRemap.set(String(entry.payload.id), frame.id);
    }
    idx += 1;
    return;
  }
  // 录制未覆盖的出站请求：给最小成功应答（thread/list 空列表），不静默挂起。
  if (frame.id !== undefined && frame.method !== undefined) {
    unmatched.push(frame.method);
    genericResult(frame);
  }
}

// 串行节拍器：按录制顺序推进，且**每送一条 in 帧就让出一次事件循环**。
// · idx 指向 in 条目 → 先送这一条（真机逐帧到达的等价交错，适配器的 await 续体
//   会在后续通知之前跑完）；
// · idx 指向 out 条目（或已到末尾）→ 处理适配器已发来的出站帧（保持录制顺序，
//   出站帧先入队，等前面的 in 帧送完再匹配）；
// · 全部条目消费完且队列排空 → 写回执（inbound 计数与 requests.jsonl 行数一致）。
const pending = [];
let scheduled = false;

function schedule() {
  if (scheduled) return;
  scheduled = true;
  // 用定时器（而非 setImmediate）让出：写进管道的数据要等**适配器进程**自己读走并
  // 处理，setImmediate 只让出本进程的事件循环，写入仍会在管道里合并成一批，
  // 适配器照样会在一个突发里处理多条通知。定时器给对端留出真实的读入+处理窗口。
  setTimeout(tick, 0);
}

function tick() {
  scheduled = false;
  if (idx < ENTRIES.length && ENTRIES[idx].direction === 'in') {
    deliverOneIn();
    schedule();
    return;
  }
  if (pending.length > 0) {
    onFrame(pending.shift());
    schedule();
    return;
  }
  if (idx >= ENTRIES.length) writeReceipt();
  // 否则：等适配器下一条出站帧（stdin 'line' 会 schedule）。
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
  pending.push(frame);
  schedule();
});
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
schedule();
`;
  writeFileSync(cliEntry, script, { encoding: 'utf8', mode: 0o644 });
  return { cliEntry, requestsPath, receiptPath };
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
  // 跨进程写入可能被我们看到「写了一半」的 JSON（fs.writeFileSync 非原子）——
  // 解析失败视为「还没就绪」，交给 waitForReceipt 下一轮重试，而不是把 SyntaxError
  // 当成用例失败（resume 场景跑起来后偶发命中过）。
  let parsed: Json | undefined;
  try {
    parsed = asRecord(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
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

/** 等子进程把回执落盘（跨进程写入晚于 parent 的 stdout 处理是合法的时序）。 */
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
    timer = setTimeout(() => reject(new Error(`codex replay: ${label} 超时（${timeoutMs}ms）`)), timeoutMs);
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
  threadId: string;
  cli: ReplayCli;
  receipt: ReplayReceipt | undefined;
  /** resume 场景：第一段线程 id 与切片边界。 */
  resume?: { threadId: string; phase1Frames: number; phase2Frames: number };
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

/** 选项选择（测试侧作答语义）：提问取录制答案 label；审批取录制 decision。 */
function chooseOption(
  event: Extract<EngineEvent, { type: 'permission.request' }>,
  questionAnswer: string | undefined,
  approvalDecision: string | undefined,
): string | undefined {
  const options = event.options ?? [];
  if (event.isQuestion === true) {
    const recorded = questionAnswer === undefined
      ? undefined
      : options.find((option) => option.optionId === questionAnswer);
    const firstUsable = options.find((option) => option.kind !== 'reject_once');
    return (recorded ?? firstUsable ?? options[0])?.optionId;
  }
  const preferred = approvalDecision === undefined
    ? undefined
    : options.find((option) => option.optionId === approvalDecision);
  const allow = options.find(
    (option) => option.kind === 'allow_once' || option.kind === 'allow_always' || option.kind === 'allow',
  );
  return (preferred ?? allow ?? options[0])?.optionId;
}

async function runScenario(scenario: ScenarioName): Promise<ScenarioRun> {
  const ref = REF_OF(scenario);
  const meta = readMeta(ref);
  const allFrames = readWireFrames(ref);
  // resume 才需要切片（第二段是新进程 + thread/resume）。compact 的第二段是同一线程上的
  // 压缩回合，必须**连第一段一起**回放：握手（thread/start）在 phase 1，压缩请求在 phase 2，
  // 假服务端按整段帧序推进才能把 `thread/compact/start` 的应答送回去。
  const twoPhase = scenario === 'resume';
  const resumePhases = twoPhase ? meta.phases : undefined;
  if (twoPhase && (resumePhases === undefined || resumePhases.length !== 2)) {
    throw new Error(`${scenario}: 录制缺少 phases 两段边界`);
  }
  const phase1Frames = resumePhases?.[0]?.frames ?? allFrames.length;
  const frames = twoPhase ? allFrames.slice(phase1Frames) : allFrames;
  const inPayloads = procPayloads(frames, 'in');
  const outPayloads = procPayloads(frames, 'out');
  if (inPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'in' 的 proc 帧`);
  if (outPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'out' 的 proc 帧`);
  // 录制钉了模型就同源回放（旧录制没有 model → undefined，握手/回合帧与从前完全一致）。
  const modelIdFromRecording = recordedModelId(outPayloads);
  // compact 连第一段一起回放：prompt 正文取自第一段的 turn/start（第二段只有
  // `thread/compact/start`，没有 turn/start）。
  const promptText =
    scenario === 'compact'
      ? promptTextOf(procPayloads(allFrames, 'out'))
      : promptTextOf(outPayloads);
  const threadId =
    scenario === 'resume'
      ? recordedThreadId(procPayloads(allFrames.slice(0, phase1Frames), 'in'))
      : recordedThreadId(inPayloads);

  const cwd = mkdtempSync(join(electronState.userData, 'cwd-'));
  const cli = writeReplayCli(electronState.userData, replayEntries(frames, cwd), scenario);

  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd,
      cliEntry: cli.cliEntry,
      permissionMode: 'default',
      ...(modelIdFromRecording ? { modelId: modelIdFromRecording } : {}),
      ...(scenario === 'resume' ? { resumeThreadId: threadId } : {}),
      // 回放不应被墙钟看门狗干扰（帧全部瞬间到达；看门狗只测真实静默）。
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: ENGINE,
    sessionId: 'codex-appserver-replay',
    cwd,
    eventSource: source,
  });

  const controller: ControllerState = { answered: 0, cancelled: false };
  let steerSent = false;
  const steerText = recordedSteerText(outPayloads);
  const steerMessageId = recordedSteerMessageId(outPayloads);
  const questionAnswers = recordedQuestionAnswers(outPayloads);
  let questionIndex = 0;
  const approvalDecision = recordedApprovalDecision(outPayloads);
  const unsubscribe = source.subscribe((event) => {
    if (event.type === 'permission.request') {
      const recorded = event.isQuestion === true ? questionAnswers[questionIndex] : undefined;
      if (event.isQuestion === true) questionIndex += 1;
      const optionId = chooseOption(event, recorded, approvalDecision);
      if (optionId === undefined) return;
      controller.answered += 1;
      // 公开作答路径：适配器据此写真实 JSON-RPC 应答，假 app-server 的节拍随之继续。
      driver.answerPermission(event.requestId, optionId);
      return;
    }
    // steer 场景：首条增量到达后注入补充指令（只注入一次）。
    if (
      scenario === 'steer' &&
      !steerSent &&
      (event.type === 'thinking.delta' || event.type === 'text.delta')
    ) {
      steerSent = true;
      void driver.steer(steerText ?? '', undefined, steerMessageId).catch(() => undefined);
      return;
    }
    // cancel 场景：首条思考/正文增量到达后触发真实停止（适配器发 turn/interrupt）。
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
    expect(started.engineSessionId).toBe(threadId);
    // plan 场景：录制里 prompt 之前有一次线程策略热同步（plan 轴落线程）——回放必须同源。
    if (scenario === 'plan') await driver.setPlanMode(true);
    // compact：先跑完第一段普通回合，再调公开 compact()（`thread/compact/start`）。
    await withDeadline(driver.prompt(promptText), `${scenario} prompt`);
    if (scenario === 'compact') await withDeadline(driver.compact(), 'compact');
    // turn/completed 到达时 prompt 即解析，回执可能晚一个调度片才落盘 —— 短暂轮询而非撞运气。
    const receipt = await waitForReceipt(cli.receiptPath);
    await driver.settleChanges();
    await driver.dispose({ waitForSettle: true });
    const report = driver.finalize();
    return {
      data: {
        scenario,
        cwd,
        frames,
        inPayloads,
        outPayloads,
        promptText,
        threadId,
        cli,
        receipt,
        ...(scenario === 'resume'
          ? { resume: { threadId, phase1Frames, phase2Frames: allFrames.length - phase1Frames } }
          : {}),
      },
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
        out.push({ type: event.type, used: event.used, size: event.size });
        break;
      case 'turn.ended':
        out.push({
          type: event.type,
          turnId: event.turnId,
          stopReason: event.stopReason,
          backgroundPending: event.backgroundPending === true,
          ...(event.usage === undefined ? {} : { usage: summarizeUsage(event.usage) }),
        });
        break;
      case 'commands.update':
        out.push({ type: event.type, count: event.commands.length });
        break;
      case 'models.update':
        out.push({ type: event.type, current: event.current });
        break;
      case 'modes.update':
        out.push({ type: event.type, current: event.current, planMode: event.planMode === true });
        break;
      case 'goal.update':
        out.push({ type: event.type, goal: event.goal });
        break;
      case 'plan.update':
        out.push({ type: event.type, entries: event.entries });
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

/**
 * 出站帧归一：cwd 折回 `<cwd>`（时间/随机 id 由 normalizeTokens 统一令牌化）。
 * 提问回包的 answers 键是录制脱敏器的 `<q:hash>` 占位，适配器用真实 questionId ——
 * 键无法逐字对齐（与 claude 同因），单独按「键数 + 值」比对。
 */
function normalizeOutbound(frames: readonly Json[], cwd: string): Json[] {
  return frames.map((frame) => normalizeCwdValue(frame, cwd) as Json);
}

function normalizeAnswerKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeAnswerKeys);
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'answers' && item && typeof item === 'object' && !Array.isArray(item)) {
        const answers = item as Json;
        out[key] = {
          answerCount: Object.keys(answers).length,
          values: Object.values(answers).map(normalizeAnswerKeys),
        };
        continue;
      }
      out[key] = normalizeAnswerKeys(item);
    }
    return out;
  }
  return value;
}

/**
 * 录制 `<text:length=N>` 占位 ↔ 真实字符串的等形判定：
 *   · 录制里的占位原样出现在出站帧时（本轮 prompt 文本、回包正文）按字面相等；
 *   · 真实参数被脱敏成占位时（cwd 之外，如 approvalPolicy / parentThreadId），
 *     只要求**同长**——正文内容不作为契约。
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

/** wire 摘要：录制帧形状 + 假 app-server 实收回放出站帧 + 回放帧数回执。 */
function summarizeWire(data: ScenarioData, requests: readonly Json[]): Json {
  const receipt = data.receipt ?? readReceipt(data.cli.receiptPath);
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
      unmatched: receipt?.unmatched ?? [],
    },
    outbound: normalizeOutbound(requests, data.cwd),
  };
}

/**
 * 把 `system.notice` 统一提前（与 expected 比对前的稳定化；位置不是语义不变量）。
 * `events` 按事件对象的 `type` 判定，`eventTypes`（类型名序列）按字符串判定；两字段独立处理，
 * 缺任一不报错。只搬 notice，条数、重复项、内容与其余元素的相对顺序都保持不变。
 */
function canonicalizeNoticeOrder(value: unknown): Json {
  if (typeof value !== 'object' || value === null) return value as Json;
  const record = value as Json;
  const noticeFirst = <T>(items: readonly T[], isNotice: (item: T) => boolean): T[] => [
    ...items.filter(isNotice),
    ...items.filter((item) => !isNotice(item)),
  ];
  // `thread/list` 子代理模型回填与主线程 inbound 通知是两条并发异步通道：
  // Windows 与 POSIX 管道调度时序不同时，纯 `subagent` 元数据补丁 `tool.upsert`
  // 可能落在 usage/thinking 之前或之后。位置不是语义不变量 → 统一挪至 notice 之后比对。
  const isAsyncSubagentModelBackfill = (event: unknown): boolean => {
    if (typeof event !== 'object' || event === null) return false;
    const e = event as Record<string, unknown>;
    return (
      e.type === 'tool.upsert' &&
      typeof e.turnId === 'number' &&
      e.subagent !== undefined &&
      e.status === undefined &&
      e.text === undefined &&
      e.transcript === undefined &&
      e.toolKind === undefined &&
      e.toolName === undefined &&
      e.background === undefined
    );
  };
  const events = Array.isArray(record.events) ? (record.events as Json[]) : undefined;
  const eventTypes = Array.isArray(record.eventTypes) ? (record.eventTypes as unknown[]) : undefined;
  if (events === undefined && eventTypes === undefined) return record;
  const canonical: Json = { ...record };
  if (events !== undefined) {
    // 异步 notice / 子代理模型回填挪到队首后，原本被它们隔开的相邻同 turn delta 必须再次合并，
    // 否则 `thread/list` 回包穿插进两帧 `thinking.delta` 之间时会在比对阶段假红。
    canonical.events = coalesceDeltas(
      noticeFirst(
        noticeFirst(events, isAsyncSubagentModelBackfill),
        (event) =>
          typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'system.notice',
      ),
    );
  }
  if (eventTypes !== undefined) {
    canonical.eventTypes = noticeFirst(eventTypes, (type) => type === 'system.notice');
  }
  return canonical;
}

function summarizeRun(
  run: ScenarioRun,
  requests: readonly Json[],
  options: { omitUsageUpdates?: boolean } = {},
): Json {
  // resume：补发的历史 usage.update 与初始化的相对顺序不是语义不变量（见用例注释），
  // 摘要里剔除它、改用显式值断言 —— 但**不改** driver.events（只读，且其它断言要用）。
  const events = options.omitUsageUpdates
    ? run.driver.events.filter((event) => event.type !== 'usage.update')
    : run.driver.events;
  return {
    scenario: run.data.scenario,
    events: summarizeEvents(events, run.data.cwd),
    eventTypes: [...new Set(events.map((event) => event.type))],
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
  describe.skipIf(!scenarioAvailable(scenario))(`codex app-server 录制回放：${scenario}`, () => {
    it('夹具存在且元数据可审计', () => {
      const ref = REF_OF(scenario);
      expect(listScenarios(ENGINE)).toContain(scenario);
      const meta = readMeta(ref) as RecordedMeta;
      expect(meta.normalizer).toBe('codex.appServer');
      expect(meta.source).toBe('recorded');
      expect(meta.protocolGen).toBe('codex.appserver.v1');
      expect(meta.engineVersion).toBeTruthy();
      // 版本**一致性**由认证门禁唯一负责（test/engineCertification.snapshots.test.ts：
      // 夹具 ↔ 台账 ↔ 认证清单逐项比对，改任一字节即红）。这里再钉一个字面版本号会同时堵死
      // 两条正路：晋级 staging（refresh 重算期望时候选已是新版本）与归档回滚兼容验证
      // （要回放**旧版本**归档夹具）。这里只保留「证据来源可审计」这一条。
      expect(meta.engineVersionSource).toBe('probe');

      const frames = readWireFrames(ref);
      const inPayloads = procPayloads(frames, 'in');
      const outPayloads = procPayloads(frames, 'out');
      expect(frames.length).toBeGreaterThan(0);
      // 握手顺序：initialize → initialized → thread/start → （plan 场景多一次线程策略
      // 热同步 thread/settings/update）→ turn/start。所以 turn/start 不钉死下标。
      expect(outPayloads[0]?.method).toBe('initialize');
      expect(outPayloads[1]?.method).toBe('initialized');
      expect(outPayloads[2]?.method).toBe('thread/start');
      expect(outPayloads.some((payload) => payload.method === 'turn/start')).toBe(true);
      expect(inPayloads.length).toBeGreaterThan(0);
      expect(inPayloads.some((payload) => frameLabel(payload) === 'turn/completed')).toBe(true);
    });

    it('真实 CodexAdapter 回放录制 wire（foldMessages + 不变量）', async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);

      const run = await runScenario(scenario);
      const { data } = run;
      const requests = readJsonLines(data.cli.requestsPath);
      // resume：`thread/resume` 之后 codex 会补发一帧历史 `thread/tokenUsage/updated`，
      // 它与 models/modes 广播、turn.started 的**相对顺序**由进程时序决定（实测并行跑会抖）。
      // 这不是语义不变量，所以摘要里剔除 usage.update，改用下面的显式断言核对其值。
      if (scenario === 'resume') {
        const usageUpdates = run.driver.events.filter((event) => event.type === 'usage.update');
        expect(usageUpdates.length, 'resume 缺少恢复后的 usage.update').toBeGreaterThan(0);
        // 期望值取自**录制帧本身**：resume 的用量是会话累计，随每次录制的模型输出长度漂移
        // （实测同一版本三次录制分别 13177 / 13261 / 13350），写死历史值会让每次重录都假红，
        // 而它要守的其实是**映射口径**：used 取 `tokenUsage.total.totalTokens`（不是 last）、
        // size 取 `modelContextWindow`。取错字段这条断言照样会红。
        const wireUsage = data.inPayloads
          .filter((payload) => payload.method === 'thread/tokenUsage/updated')
          .map((payload) => (payload.params as Json | undefined)?.tokenUsage as Json | undefined)
          .filter((usage): usage is Json => usage !== undefined)
          .map((usage) => ({ used: (usage.total as Json | undefined)?.totalTokens, size: usage.modelContextWindow }));
        expect(wireUsage.length, 'resume 录制缺少 tokenUsage 帧').toBeGreaterThan(0);
        expect(usageUpdates[0]).toMatchObject(wireUsage[0]);
      }
      const summary = normalizeTokens(
        summarizeRun(run, requests, { omitUsageUpdates: scenario === 'resume' }),
      ) as Json;

      // ---- 语义层（与 expected 无关，任何模式都跑） ----------------------------
      const events = run.driver.events;
      const started = events.filter((event) => event.type === 'turn.started');
      const ended = events.filter(
        (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
      );
      // compact 连第一段一起回放（握手在 phase 1），所以是「普通回合 + 压缩回合」两次收尾。
      if (scenario === 'compact') {
        expect(started.length).toBeGreaterThanOrEqual(2);
        expect(ended).toHaveLength(started.length);
      } else {
        expect(started).toHaveLength(1);
        expect(ended).toHaveLength(1);
      }
      expect(ended[ended.length - 1]?.stopReason).toBe(EXPECTED_STOP_REASON[scenario]);
      expect(events.filter((event) => event.type === 'error')).toEqual([]);

      if (scenario === 'resume') {
        // 两段式：第二段必须走 thread/resume（同线程续接），而不是重新 thread/start。
        const resume = data.resume;
        expect(resume, 'resume 场景缺少切片信息').toBeDefined();
        expect(resume?.phase1Frames, '第一段必须有帧').toBeGreaterThan(0);
        expect(resume?.phase2Frames, '第二段必须有帧').toBeGreaterThan(0);
        const resumeRequest = requests.find((request) => request.method === 'thread/resume');
        expect(resumeRequest, '第二段没有发 thread/resume（等于新建了线程）').toBeDefined();
        expect(asRecord(resumeRequest?.params)?.threadId, 'thread/resume 的 threadId 不是第一段的').toBe(
          resume?.threadId,
        );
        expect(requests.some((request) => request.method === 'thread/start')).toBe(false);
      }

      if (scenario === 'plan') {
        // 场景级断言：plan 开关必须真的落到线程策略（thread/settings/update），
        // 并由适配器反映到 modes.update{planMode:true}（UI 模式胶囊靠它）。
        const settingsUpdate = requests.find((request) => request.method === 'thread/settings/update');
        expect(settingsUpdate, 'plan 场景没有下发 thread/settings/update（线程策略热同步）').toBeDefined();
        const planModes = events.filter(
          (event) =>
            event.type === 'modes.update' &&
            (event as Extract<EngineEvent, { type: 'modes.update' }>).planMode === true,
        );
        expect(planModes.length, 'plan 场景没有 modes.update{planMode:true}').toBeGreaterThan(0);
      }

      // 回放脚手架真实生效：假 app-server 收到全部录制 out 帧、按序写回全部录制 in 帧。
      expect(data.receipt?.scenario).toBe(scenario);
      expect(data.receipt?.frames).toBe(data.inPayloads.length);
      expect(data.receipt?.inbound).toBe(requests.length);
      expect(data.receipt?.unmatched).toEqual([]);
      expect(requests).toHaveLength(data.outPayloads.length);

      // 出站帧与录制 out 对齐（同长占位 + 提问答案键单独归一）。
      for (let index = 0; index < data.outPayloads.length; index += 1) {
        const actual = normalizeAnswerKeys(normalizeOutbound([requests[index] ?? {}], data.cwd)[0]);
        const recorded = normalizeAnswerKeys(data.outPayloads[index]);
        expect(
          matchesRecordedPlaceholder(actual, recorded),
          `${scenario} 第 ${index + 1} 条出站帧与录制不符：${JSON.stringify(actual)} vs ${JSON.stringify(recorded)}`,
        ).toBe(true);
      }
      // 握手参数可核：建链请求的 cwd 是临时 cwd；turn/start 的 threadId 是录制真实线程。
      // resume 场景没有 thread/start（走 thread/resume），按引擎入口分别核对。
      const openRequest = requests.find((request) =>
        scenario === 'resume' ? request.method === 'thread/resume' : request.method === 'thread/start',
      );
      expect(asRecord(openRequest?.params)?.cwd).toBe(data.cwd);
      const turnStart = requests.find((request) => request.method === 'turn/start');
      expect(asRecord(turnStart?.params)?.threadId).toBe(data.threadId);

      // 权限/提问卡：录制里每条服务端请求都必须真的出卡并被公开路径作答。
      const expectedPrompts = expectedPromptCount(data.inPayloads);
      const permissionEvents = events.filter((event) => event.type === 'permission.request');
      expect(permissionEvents).toHaveLength(expectedPrompts);
      expect(run.controller.answered).toBe(expectedPrompts);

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

      // 工具卡语义：edit 必须有 edit 类卡；subagent 必须有 toolName:'subagent' 卡。
      const toolUpserts = events.filter(
        (event): event is Extract<EngineEvent, { type: 'tool.upsert' }> => event.type === 'tool.upsert',
      );
      if (scenario === 'edit') {
        expect(
          toolUpserts.some(
            (event) => event.toolKind === 'edit' || /apply_patch|(^|_)edit$/i.test(event.toolName ?? ''),
          ),
        ).toBe(true);
      }
      if (scenario === 'subagent') {
        expect(toolUpserts.some((event) => event.toolName === 'subagent')).toBe(true);
        expect(
          run.driver.messages.some(
            (message) => message.kind === 'tool_call' && message.toolName === 'subagent',
          ),
        ).toBe(true);
      }
      if (scenario === 'cancel') {
        expect(run.controller.cancelled).toBe(true);
        const interrupt = requests.find((request) => request.method === 'turn/interrupt');
        expect(asRecord(interrupt?.params)?.turnId).toBeTruthy();
      }

      // 不变量监视器 + 变更串行链。
      expect(run.report.ok).toBe(true);
      expect(run.report.violations).toEqual([]);
      expect(run.report.openTurns).toEqual([]);
      expect(run.driver.errors).toEqual([]);
      assertBuildStreamProjection(run.driver.messages, run.driver.remoteMessages, `codex/${scenario}`);

      // ---- 结构层（expected.json） --------------------------------------------
      if (mode === 'refresh') {
        writeExpected(REF_OF(scenario), summary);
      } else if (mode !== 'eval') {
        const expected = readExpected(REF_OF(scenario));
        // 引擎告警 / 上下文压缩提示等 `system.notice` 的**相对位置**由 I/O chunk 边界决定
        // （响应帧 resolve 的 microtask 与紧随其后的通知谁先跑），同一条 wire 重放两次位置会漂
        // （compact 实测：期望里在前、重放里落到 text.delta 之前）。位置不是语义不变量 →
        // 比对前把两侧的 notice 统一提前（各自保持内部相对顺序），条数/内容与其余事件顺序照旧严格比对。
        expect(stableStringify(canonicalizeNoticeOrder(summary))).toBe(
          stableStringify(canonicalizeNoticeOrder(expected)),
        );
      }
    });
  });
}
