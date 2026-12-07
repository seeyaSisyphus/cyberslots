/**
 * claude 真实录制回放（basic-turn / question / approval / edit / cancel / subagent）——
 * 用真实 `ClaudeAdapter` 公开 start/prompt/answerPermission/cancel/dispose 回放录制 wire，
 * 而不是只跑纯归一化。
 *
 * 回放方式（与 kimi 的 FakeKapServer 不同，claude 走真实 CLI 子进程）：
 *   · 假 CLI 是**真实 Node 子进程**，经生产 `cliEntry` 接缝（resolveClaudeCli → node
 *     `<脚本>`）启动；不 mock `child_process`、不注入 `createProcess`。
 *   · 脚本按 stream-json 读 stdin、写 stdout NDJSON，并**按录制全局顺序**（in/out 交错）
 *     推进双向节拍：
 *       - `in` 帧原样写回 stdout（`<cwd>` 占位替换成临时 cwd）；
 *       - 录制里的 `out` 帧是**适配器应发出的指令**：`user` 由测试的 prompt 产生，跳过；
 *         `control_response`（适配器应答权限卡）在 stdin 上等到真实 control_response
 *         才继续；`control_request`（适配器 interrupt）在 stdin 上等到真实 control_request
 *         才继续，并把它之后的 CLI 回执 request_id 改写为真实 id（协议生效）。
 *     于是 question/approval/edit 会在权限卡处暂停等测试作答，cancel 会在 adapter.cancel()
 *     的 interrupt 处暂停等真实指令 —— 不靠墙钟顺序猜协议。
 *   · 出站帧原样记进 requests.jsonl（供断言适配器确实写了 user 帧 / 与录制 out 逐帧对齐）。
 *     脚本只认 `--version`（版本门与夹具 engineVersion 对齐），不猜协议。
 *
 * 断言分两层：
 *   · 结构层：逐字段比对 expected.json（帧形状计数 / outbound 帧 / EngineEvent 序列 /
 *     真实 foldMessages 消息 / 真实 toRemoteMessages 投影）。时间、随机 id、真实自然
 *     语言一律剔除；正文只按脱敏占位 `<text:length=N>` 断言。
 *   · 语义层：真实适配器的 turn 开/收各一次、stopReason、assistant 文本消息数、usage
 *     入账、无 error 事件、不变量监视器无违例。
 *
 * 四态语义沿用 `./replay.ts`：replay 逐字段比对；refresh（需 CS_SNAPSHOT_ALLOW_WRITE=1）
 * 重算 expected；eval 只跑驱动/不变量（候选评估通道用，不写盘不读期望）。
 * 夹具目录不存在时该场景整组 skip（不是红）：候选根只提供子集时不能把缺席场景判成失败。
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

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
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
  type ScenarioRef,
} from './replay';
import { assertScenarioOutcome } from '../../scripts/engine-recorders/observer.mjs';

const ENGINE = 'claude';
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
  'background',
  'subagent',
] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const REF_OF = (scenario: ScenarioName): ScenarioRef => ({ engine: ENGINE, scenario });

/** 录制 result 的终态语义（cancel 是用户中断，其余 end_turn）。 */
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
  // steer 注入的回合在 claude 里按 `injectedTurnActive` 结束 → 终态是 background
  // （不是 end_turn）：它是「后台注入回合」，不能当用户新回合。
  steer: 'background',
  resume: 'end_turn',
  // 压缩回合：claude 用 compactTurnActive 收尾 → background（与用户新回合区分）。
  compact: 'background',
  background: 'end_turn',
  subagent: 'end_turn',
};

type Json = Record<string, unknown>;

const dirs: string[] = [];
const adapters: ClaudeAdapter[] = [];

beforeEach(() => {
  electronState.userData = mkdtempSync(join(tmpdir(), 'cs-claude-replay-'));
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

/** 帧的稳定标签：type[:subtype|:event.type] —— 只描述形状，不读正文。 */
function frameLabel(payload: Json): string {
  const type = String(payload.type ?? '');
  const sub = asString(payload.subtype);
  if (sub) return `${type}:${sub}`;
  const event = asRecord(payload.event);
  const eventType = asString(event?.type);
  if (eventType) return `${type}:${eventType}`;
  return type;
}

/** 录制 out 帧里的 prompt 文本（脱敏占位）；没有可发送文本时直接红而不是空跑。 */
function promptTextOf(outPayloads: readonly Json[]): string {
  for (const payload of outPayloads) {
    if (payload.type !== 'user') continue;
    const message = asRecord(payload.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      const text = asString(asRecord(block)?.text);
      if (text !== undefined) return text;
    }
  }
  throw new Error(`${ENGINE}: 录制缺少 out user 正文，无法回放 prompt`);
}

/** 主线程 assistant 完整消息里的 text 块数（与 foldMessages 产出的正文消息数对照）。 */
function assistantTextBlockCount(inPayloads: readonly Json[]): number {
  let count = 0;
  for (const payload of inPayloads) {
    if (payload.type !== 'assistant') continue;
    // parent_tool_use_id 非空 = 子代理内部消息，不进主时间线。
    if (asString(payload.parent_tool_use_id)) continue;
    const message = asRecord(payload.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (asRecord(block)?.type === 'text') count += 1;
    }
  }
  return count;
}

/** 从录制 out 里取 steer 注入的正文（第一个 user 帧是 prompt，第二个才是 steer）。 */
function recordedSteerText(outPayloads: readonly Json[]): string | undefined {
  const userTexts = outPayloads
    .filter((payload) => payload.type === 'user')
    .map((payload) => {
      const content = asRecord(payload.message)?.content;
      const first = Array.isArray(content) ? asRecord(content[0]) : undefined;
      const text = asString(first?.text);
      return text;
    })
    .filter((text): text is string => text !== undefined);
  return userTexts[1];
}

/** 从录制 out control_response 的 updatedInput.answers 反推用户答案 label（按出现顺序，多问用）。 */
function recordedQuestionAnswers(outPayloads: readonly Json[]): string[] {
  for (const payload of outPayloads) {
    if (payload.type !== 'control_response') continue;
    const response = asRecord(asRecord(payload.response)?.response);
    const answers = asRecord(asRecord(response?.updatedInput)?.answers);
    if (!answers) continue;
    const values = Object.values(answers).filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (values.length > 0) return values;
  }
  return [];
}

/** 期望的作答次数：一次 AskUserQuestion 可带多个子问题（逐问出卡），非提问请求各 1 张。 */
function expectedPromptCount(inPayloads: readonly Json[]): number {
  let total = 0;
  for (const payload of inPayloads) {
    if (payload.type !== 'control_request') continue;
    const request = asRecord(payload.request);
    // questions 是数组：`asRecord` 只接受对象，这里必须显式判数组。
    const questions = asRecord(request?.input)?.questions;
    total += Math.max(1, Array.isArray(questions) ? questions.length : 0);
  }
  return total;
}

/** 从录制 result.modelUsage 求和出「本回合应有」的 token 三元组（夹具均首回合，无累计历史）。 */
function recordedTokenTotals(inPayloads: readonly Json[]): {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  contextWindow: number;
} {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let contextWindow = 0;
  let seen = false;
  for (const payload of inPayloads) {
    if (payload.type !== 'result') continue;
    seen = true;
    const modelUsage = asRecord(payload.modelUsage);
    for (const entry of Object.values(modelUsage ?? {})) {
      const mu = asRecord(entry);
      if (!mu) continue;
      const n = (value: unknown): number => asNumber(value) ?? 0;
      inputTokens += n(mu.inputTokens) + n(mu.cacheReadInputTokens) + n(mu.cacheCreationInputTokens);
      cachedInputTokens += n(mu.cacheReadInputTokens) + n(mu.cacheCreationInputTokens);
      outputTokens += n(mu.outputTokens);
      contextWindow = Math.max(contextWindow, n(mu.contextWindow));
    }
  }
  if (!seen) throw new Error(`${ENGINE}: 录制缺少 result 帧，无法核对 usage 入账`);
  return { inputTokens, cachedInputTokens, outputTokens, contextWindow };
}

/** 逐 result 的用量（steer 会分两个回合，各自 result 只覆盖自己的回合）。 */
function recordedResultTotals(inPayloads: readonly Json[]): Array<{
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  contextWindow: number;
}> {
  const out: Array<{
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    contextWindow: number;
  }> = [];
  for (const payload of inPayloads) {
    if (payload.type !== 'result') continue;
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let contextWindow = 0;
    const modelUsage = asRecord(payload.modelUsage);
    for (const entry of Object.values(modelUsage ?? {})) {
      const mu = asRecord(entry);
      if (!mu) continue;
      const n = (value: unknown): number => asNumber(value) ?? 0;
      inputTokens += n(mu.inputTokens) + n(mu.cacheReadInputTokens) + n(mu.cacheCreationInputTokens);
      cachedInputTokens += n(mu.cacheReadInputTokens) + n(mu.cacheCreationInputTokens);
      outputTokens += n(mu.outputTokens);
      contextWindow = Math.max(contextWindow, n(mu.contextWindow));
    }
    out.push({ inputTokens, cachedInputTokens, outputTokens, contextWindow });
  }
  return out;
}

interface ReplayCli {
  cliEntry: string;
  requestsPath: string;
  receiptPath: string;
  /** 假 CLI 启动时落下的 argv（resume 场景据此断言真的带了 --resume <id>）。 */
  argvPath: string;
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
 * 生成录制回放假 CLI（真实 Node 子进程，走生产 spawn 路径）。
 *
 * 帧序、cwd 替换都在测试侧算好再嵌入：子进程只做「收到首条 user → 按全局帧序推进
 * 双向节拍」这一件事，不解析**内容**、不裁决场景。`--version` 返回夹具
 * engineVersion，让适配器版本门在同一份录制上确定（不依赖本机是否装了真 claude）。
 */
/** 从 `system/init` 帧里取引擎会话 id（resume 场景用它当 --resume 目标）。 */
function sessionIdOfInit(frames: readonly unknown[]): string | undefined {
  for (const entry of frames) {
    const frame = asRecord(entry);
    const payload = asRecord(frame?.payload);
    if (frame?.direction !== 'in') continue;
    if (payload?.type !== 'system' || payload.subtype !== 'init') continue;
    const id = payload.session_id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

function writeReplayCli(
  dir: string,
  entries: readonly ReplayEntry[],
  version: string,
): ReplayCli {
  const cliEntry = join(dir, 'recorded-claude.cjs');
  const requestsPath = join(dir, 'requests.jsonl');
  const receiptPath = join(dir, 'replay-receipt.json');
  const argvPath = join(dir, 'replay-argv.json');
  const script = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const ENTRIES = ${JSON.stringify(entries)};
const REQUESTS = ${JSON.stringify(requestsPath)};
const RECEIPT = ${JSON.stringify(receiptPath)};
const ARGV = ${JSON.stringify(argvPath)};
const VERSION = ${JSON.stringify(version)};
// 启动即留 argv：resume 场景要断言适配器真的用 --resume <会话id> 起了新进程。
fs.writeFileSync(ARGV, JSON.stringify(process.argv.slice(2)) + '\n');
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');

// 版本门探针（resolveClaudeCli --version）：返回与夹具 snapshot.engineVersion 一致的串。
if (process.argv.includes('--version')) {
  process.stdout.write(VERSION + ' (Claude Code)\n');
  process.exit(0);
}

// stdin 队列：录制回放需要「等真实指令再继续」，不能用一次性事件回调。
const queue = [];
const waiters = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  // 出站帧留证（测试核对其与录制 out 逐帧对齐），不参与协议回放。
  fs.appendFileSync(REQUESTS, JSON.stringify(message) + '\n');
  if (waiters.length > 0) waiters.shift()(message);
  else queue.push(message);
});

function nextStdin() {
  if (queue.length > 0) return Promise.resolve(queue.shift());
  return new Promise((resolve) => waiters.push(resolve));
}

async function main() {
  // 等首条 prompt（adapter.prompt 写出的 user 帧）。其**前**可能有协议帧：
  // plan 场景的 set_permission_mode control_request 就发在 user 之前 —— 这些帧必须
  // 暂存下来供后面逐条消费，直接丢弃会让「录制里第一条 out = control_request」
  // 的回放永远等不到指令（曾造成 plan 回放 15s 超时）。
  const pendingControl = [];
  let first = await nextStdin();
  while (!first || first.type !== 'user') {
    if (first) pendingControl.push(first);
    first = await nextStdin();
  }

  let lastControlRequestId = '';
  for (const entry of ENTRIES) {
    if (entry.direction === 'in') {
      let payload = entry.payload;
      // cancel：CLI 对 interrupt 的回执 request_id 在录制里是旧随机值；
      // 改成 adapter 本次真实 request_id，让回执真正被消费（否则只留一条日志）。
      if (
        payload.type === 'control_response' &&
        lastControlRequestId &&
        payload.response &&
        typeof payload.response.request_id === 'string' &&
        payload.response.request_id.startsWith('int-')
      ) {
        payload = { ...payload, response: { ...payload.response, request_id: lastControlRequestId } };
      }
      out(payload);
      continue;
    }
    // out：录制里适配器应发出的指令，实际指令由真实 adapter 产生，这里只做节拍等待。
    const payload = entry.payload;
    if (payload.type === 'user') continue;
    if (payload.type === 'control_request') {
      let message = pendingControl.shift();
      while (!message || message.type !== 'control_request') message = await nextStdin();
      lastControlRequestId = typeof message.request_id === 'string' ? message.request_id : '';
      continue;
    }
    if (payload.type === 'control_response') {
      let message = await nextStdin();
      while (!message || message.type !== 'control_response') message = await nextStdin();
      continue;
    }
  }
  fs.writeFileSync(RECEIPT, JSON.stringify({ frames: ENTRIES.filter((e) => e.direction === 'in').length }) + '\n');
}

main();
`;
  writeFileSync(cliEntry, script, { encoding: 'utf8', mode: 0o644 });
  return { cliEntry, requestsPath, receiptPath, argvPath };
}

/** 逐行 JSON 读取；行形状由调用点声明（argv 是 string[][]，帧是 Json[]）。 */
function readJsonLines<T = Json>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function readReceipt(path: string): { frames: number } | undefined {
  if (!existsSync(path)) return undefined;
  // 回执由子进程 writeFileSync 落盘，父进程轮询读时可能撞上「文件已创建、内容还没写完」
  // 的半截 JSON（coverage lane 满载下实测 Unexpected end of JSON input）。这里把解析失败
  // 当作「尚未写好」返回 undefined，交给 waitForReceipt 继续轮询；只有真正写出非法 JSON
  // 才会一直被当成未就绪，不会掩盖协议错误（那条路径由 expected.json 比对兜住）。
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: ReturnType<typeof asRecord>;
  try {
    parsed = asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
  const frames = parsed?.frames;
  return typeof frames === 'number' ? { frames } : undefined;
}

/** 等子进程把回执落盘（跨进程写入晚于 parent 的 stdout 处理是合法的时序）。 */
async function waitForReceipt(
  path: string,
  timeoutMs = 3_000,
): Promise<{ frames: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const receipt = readReceipt(path);
    if (receipt) return receipt;
    if (Date.now() >= deadline) return undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`claude replay: ${label} 超时（${timeoutMs}ms）`)), timeoutMs);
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
  cli: ReplayCli;
  /** 假 CLI 回执（帧数）；prompt 解析与子进程写回执存在跨进程竞态，故显式等待。 */
  receipt: { frames: number } | undefined;
  /** 两段式场景（resume/compact）：第一段用量基线，第二段 result 是**会话累计**。 */
  baseline?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
  /** resume 场景：第一段会话 id 与切片边界（其余场景为 undefined）。 */
  resume?: {
    sessionId: string;
    phase1Frames: number;
    phase2Frames: number;
    /** 第一段的累计用量：续接后的 result.modelUsage 是**会话累计**，本回合用量要减掉它。 */
    baseline: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
  };
}

interface ControllerState {
  answered: number;
  cancelled: boolean;
}

interface ScenarioRun {
  data: ScenarioData;
  driver: EngineTestDriver;
  preDisposeEvents: EngineEvent[];
  report: ReturnType<EngineTestDriver['finalize']>;
  controller: ControllerState;
}

/** 选项选择（测试侧作答语义）：提问取录制答案 label，其余取 allow 档。 */
function chooseOption(
  event: Extract<EngineEvent, { type: 'permission.request' }>,
  questionAnswer: string | undefined,
): string | undefined {
  const options = event.options ?? [];
  if (event.isQuestion === true) {
    const recorded = questionAnswer === undefined
      ? undefined
      : options.find((option) => option.optionId === questionAnswer);
    return (recorded ?? options[0])?.optionId;
  }
  const allow = options.find(
    (option) => option.kind === 'allow_once' || option.kind === 'allow_always' || option.kind === 'allow',
  );
  return (allow ?? options[0])?.optionId;
}

async function runScenario(scenario: ScenarioName): Promise<ScenarioRun> {
  const ref = REF_OF(scenario);
  const meta = readMeta(ref);
  const allFrames = readWireFrames(ref);
  // resume 是**两段式**录制（跑一轮 → dispose → 带 resumeSessionId 重开再跑一轮）：
  // 回放第二段（新进程 + 续接）才有意义；第一段只用来取会话 id 与边界。
  const twoPhase = scenario === 'resume' || scenario === 'compact';
  const resumePhases = twoPhase ? meta.phases : undefined;
  if (twoPhase && (resumePhases === undefined || resumePhases.length !== 2)) {
    throw new Error(`${scenario}: 录制缺少 phases 两段边界`);
  }
  const phase1Frames = resumePhases?.[0]?.frames ?? allFrames.length;
  const frames = twoPhase ? allFrames.slice(phase1Frames) : allFrames;
  const resumeSessionId =
    scenario === 'resume' ? sessionIdOfInit(allFrames.slice(0, phase1Frames)) : undefined;
  if (scenario === 'resume' && resumeSessionId === undefined) {
    throw new Error('resume: 第一段录制里找不到 session_id（system/init）');
  }
  const inPayloads = procPayloads(frames, 'in');
  const outPayloads = procPayloads(frames, 'out');
  if (inPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'in' 的 proc 帧`);
  if (outPayloads.length === 0) throw new Error(`${scenario}: 录制没有 direction:'out' 的 proc 帧`);
  const promptText = promptTextOf(outPayloads);

  const cwd = mkdtempSync(join(electronState.userData, 'cwd-'));
  const cli = writeReplayCli(
    electronState.userData,
    replayEntries(frames, cwd),
    meta.engineVersion ?? '2.1.322',
  );

  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    {
      cwd,
      cliEntry: cli.cliEntry,
      permissionMode: 'default',
      // resume：第二段必须带第一段的引擎会话 id（生产就是 opts.resumeSessionId）。
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      // 回放不应被墙钟看门狗干扰（帧全部瞬间到达；看门狗只测真实静默）。
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: ENGINE,
    sessionId: 'claude-replay',
    cwd,
    eventSource: source,
  });

  const controller: ControllerState = { answered: 0, cancelled: false };
  let steerSent = false;
  const steerText = recordedSteerText(outPayloads);
  const questionAnswers = recordedQuestionAnswers(outPayloads);
  let questionIndex = 0;
  const unsubscribe = source.subscribe((event) => {
    if (event.type === 'permission.request') {
      const recorded = event.isQuestion === true ? questionAnswers[questionIndex] : undefined;
      if (event.isQuestion === true) questionIndex += 1;
      const optionId = chooseOption(event, recorded);
      if (optionId === undefined) return;
      controller.answered += 1;
      // 公开作答路径：适配器据此写真实 control_response，假 CLI 的节拍随之继续。
      driver.answerPermission(event.requestId, optionId);
      return;
    }
    // steer 场景：首条增量到达后注入补充指令（必须在回合进行中，且只注入一次）。
    if (
      scenario === 'steer' &&
      !steerSent &&
      (event.type === 'thinking.delta' || event.type === 'text.delta')
    ) {
      steerSent = true;
      void driver.steer(steerText ?? '').catch(() => undefined);
      return;
    }
    // cancel 场景：首条 assistant delta 到达后触发真实停止（适配器发 interrupt）。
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
    expect(started.engineSessionId).toBeTruthy();
    // resume 的核心语义：续接后的引擎会话 id 必须**就是**第一段那个 id（不是新会话）。
    if (resumeSessionId !== undefined) {
      expect(started.engineSessionId, 'resume 后续接的会话 id 与第一段不一致（等于没续接）').toBe(
        resumeSessionId,
      );
    }
    // plan 场景：录制里 prompt 之前有一次 set_permission_mode 出站帧 —— 回放必须同源。
    if (scenario === 'plan') await driver.setPlanMode(true);
    // compact：第二段就是压缩回合本身，用公开 compact() 驱动（内部发 `/compact`）。
    if (scenario === 'compact') {
      await withDeadline(driver.compact(), 'compact turn');
    } else {
      await withDeadline(driver.prompt(promptText), `${scenario} prompt`);
    }
    // result 帧到达时 prompt 即解析，回执可能晚一个调度片才落盘 —— 短暂轮询而非撞运气。
    const receipt = await waitForReceipt(cli.receiptPath);
    await driver.settleChanges();
    const preDisposeEvents = [...driver.events];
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
        cli,
        receipt,
        ...(twoPhase
          ? { baseline: recordedTokenTotals(procPayloads(allFrames.slice(0, phase1Frames), 'in')) }
          : {}),
        ...(resumeSessionId === undefined
          ? {}
          : {
              resume: {
                sessionId: resumeSessionId,
                phase1Frames,
                phase2Frames: allFrames.length - phase1Frames,
                baseline: recordedTokenTotals(procPayloads(allFrames.slice(0, phase1Frames), 'in')),
              },
            }),
      },
      driver,
      preDisposeEvents,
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
  if (content.taskPrompt !== undefined) out.taskPrompt = content.taskPrompt;
  if (content.subagent !== undefined) out.subagent = summarizeSubagent(content.subagent);
  if (content.progress?.transcript !== undefined) {
    out.transcript = summarizeTranscript(content.progress.transcript, cwd);
  }
  if (content.receipt === true) out.receipt = true;
  if (content.background === true) out.background = true;
  if (content.bgTracking !== undefined) out.bgTracking = content.bgTracking;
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
        out.push({ type: event.type, status: event.status });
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
        });
        break;
      case 'turn.ended':
        out.push({
          type: event.type,
          turnId: event.turnId,
          stopReason: event.stopReason,
          backgroundPending: event.backgroundPending === true,
          ...(event.resolvedModel === undefined ? {} : { resolvedModel: event.resolvedModel }),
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
      case 'permission.request':
        out.push({
          type: event.type,
          isQuestion: event.isQuestion === true,
          multiSelect: event.multiSelect === true,
          optionIds: event.options.map((option) => option.optionId),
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
          isQuestion: false,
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
function summarizeRemoteMessages(
  remoteMessages: readonly RemoteMessage[],
  cwd: string,
): unknown[] {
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
      case 'ask_user':
        return {
          kind: message.kind,
          turnId: message.turnId,
          multiSelect: message.multiSelect === true,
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

/** 出站帧折回 `<cwd>` 后与录制 out 逐帧对齐（cancel 的 interrupt request_id 是随机值，单独比形状）。 */
function normalizeOutbound(frames: readonly Json[], cwd: string, compactCommand = false): Json[] {
  return frames.map((frame) => {
    const normalized = normalizeCwdValue(frame, cwd) as Json;
    // compact：`/compact` 是适配器内部生成的斜杠命令（不是用户正文），录制里是
    // `<text:length=8>` 占位 —— 只在 compact 场景按长度还原占位，其它场景不碰。
    if (compactCommand && normalized.type === 'user') {
      const message = asRecord(normalized.message);
      const content = message !== undefined && Array.isArray(message.content) ? message.content : undefined;
      if (message !== undefined && content !== undefined) {
        return {
          ...normalized,
          message: {
            ...message,
            content: content.map((block) => {
              const record = asRecord(block);
              const text = asString(record?.text);
              if (record === undefined || text === undefined) return block;
              // 已经是占位串（录制侧）就不再按长度重算 —— 否则 `<text:length=8>` 会被
              // 算成 `<text:length=15>`（占位串自身长度）。
              if (/^<text:length=\d+>$/.test(text)) return record;
              return { ...record, text: `<text:length=${text.length}>` };
            }),
          },
        };
      }
    }
    // 适配器按会话随机生成 request_id 的控制请求（interrupt / set_permission_mode）：
    // 录制里是旧随机值，比对时类型化令牌化（模式值仍逐字比，不许连 mode 一起抹掉）。
    if (normalized.type === 'control_request') {
      const request = asRecord(normalized.request);
      if (request?.subtype === 'interrupt' || request?.subtype === 'set_permission_mode') {
        return { ...normalized, request_id: '<requestId>' };
      }
      // resume 场景：续接后适配器主动问上下文用量（`ctx-usage-<随机>`），同样是随机 id。
      if (typeof normalized.request_id === 'string' && normalized.request_id.startsWith('ctx-usage-')) {
        // detail 在录制里被脱敏成 `<text:length=N>`，适配器发的是真实档位（summary/full）：
        // 按同一占位规则双侧同构归一（录制侧已占位则保持；档位不同 → 长度不同仍会红）。
        const detail = asString(request?.detail);
        if (request !== undefined && detail !== undefined) {
          return {
            ...normalized,
            request_id: '<ctxUsageId>',
            request: {
              ...request,
              detail: /^<text:length=\d+>$/.test(detail)
                ? detail
                : `<text:length=${detail.length}>`,
            },
          };
        }
        return { ...normalized, request_id: '<ctxUsageId>' };
      }
    }
    // steer 注入的 user 帧带随机 uuid（录制里是旧随机值）：类型化令牌化。
    if (normalized.type === 'user' && typeof normalized.uuid === 'string') {
      return { ...normalized, uuid: '<uuid>' };
    }
    return normalized;
  });
}

/**
 * 提问回执的 answers 键是录制脱敏器的 `<q:hash>` 占位，适配器用的是真实问题文本
 * （同样是脱敏 `<text:length=N>`）—— 键无法逐字对齐，按「答案值集合」比对。
 */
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

/** wire 摘要：录制帧形状 + 假 CLI 实收回放出站帧 + 回放帧数回执。 */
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
      in: countBy(data.inPayloads.map(frameLabel)),
    },
    outbound: normalizeOutbound(requests, data.cwd, data.scenario === 'compact'),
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

for (const scenario of SCENARIOS) {
  describe.skipIf(!scenarioAvailable(scenario))(`claude 录制回放：${scenario}`, () => {
    it('夹具存在且元数据可审计', () => {
      const ref = REF_OF(scenario);
      expect(listScenarios(ENGINE)).toContain(scenario);
      const meta = readMeta(ref);
      expect(meta.normalizer).toBe('claude.streamJson');
      expect(meta.source).toBe('recorded');
      expect(meta.protocolGen).toBe('claude.stream.v1');
      expect(meta.engineVersion).toBeTruthy();

      const frames = readWireFrames(ref);
      const inPayloads = procPayloads(frames, 'in');
      const outPayloads = procPayloads(frames, 'out');
      expect(frames.length).toBeGreaterThan(0);
      expect(outPayloads.length).toBeGreaterThan(0);
      // plan 场景在 user 之前会先发一次 set_permission_mode；只要求「有 user 帧」。
      expect(outPayloads.some((payload) => payload.type === 'user')).toBe(true);
      expect(inPayloads.length).toBeGreaterThan(0);
      expect(inPayloads.some((payload) => payload.type === 'result')).toBe(true);
    });

    it('真实 ClaudeAdapter 回放录制 wire（foldMessages + 不变量）', async () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);

      const run = await runScenario(scenario);
      const { data } = run;
      const requests = readJsonLines(data.cli.requestsPath);
      const summary = normalizeTokens(summarizeRun(run, requests)) as Json;

      // ---- 语义层（与 expected 无关，任何模式都跑） ----------------------------
      const events = run.driver.events;
      const started = events.filter((event) => event.type === 'turn.started');
      const ended = events.filter(
        (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
      );
      // steer 场景实测会把「注入的 user 消息」当**另起一回合**处理（录制里 2 个回合），
      // 所以这里只要求回合数配对、末回合终态正确；其余场景仍严格 1 回合。
      expect(started.length).toBeGreaterThanOrEqual(1);
      expect(ended).toHaveLength(started.length);
      if (scenario !== 'steer' && scenario !== 'background') expect(started).toHaveLength(1);
      expect(ended[ended.length - 1]?.stopReason).toBe(EXPECTED_STOP_REASON[scenario]);
      expect(events.filter((event) => event.type === 'error')).toEqual([]);

      if (scenario === 'resume') {
        // 两段式场景：回放的是第二段（新进程），必须真的用 --resume <第一段会话id> 起的。
        const resume = data.resume;
        expect(resume, 'resume 场景缺少切片信息').toBeDefined();
        expect(resume?.phase1Frames, '第一段必须有帧').toBeGreaterThan(0);
        expect(resume?.phase2Frames, '第二段必须有帧').toBeGreaterThan(0);
        const argv = readJsonLines<string[]>(data.cli.argvPath);
        const args = argv.flat();
        const resumeFlagIndex = args.indexOf('--resume');
        expect(resumeFlagIndex, '假 CLI 的参数里没有 --resume（说明没有走续接路径）').toBeGreaterThanOrEqual(0);
        expect(args[resumeFlagIndex + 1], '--resume 后面跟的不是第一段的会话 id').toBe(resume?.sessionId);
        // 续接成功时不得出现 resumeDowngraded（那是「续不上、改新建」的信号）。
        const metaPatches = events.filter(
          (event): event is Extract<EngineEvent, { type: 'session.meta' }> => event.type === 'session.meta',
        );
        expect(metaPatches.some((event) => event.patch.resumeDowngraded === true)).toBe(false);
      }

      if (scenario === 'background') {
        // 后台通道必须真的被点亮：适配器侧能看到 `background.status`（alive>0）或
        // 单任务 upsert；只有工具卡带 background 标记不算（那只是「可能后台」）。
        const statuses = events.filter(
          (event): event is Extract<EngineEvent, { type: 'background.status' }> =>
            event.type === 'background.status',
        );
        const upserts = events.filter((event) => event.type === 'background.task.upsert');
        expect(
          statuses.some((event) => event.alive > 0) || upserts.length > 0,
          'background 场景没有点亮后台账本（无 background.status{alive>0} 也无 task.upsert）',
        ).toBe(true);
        const activeBg = run.preDisposeEvents.filter(
          (event) => event.type === 'background.task.upsert' || (event.type === 'background.status' && event.alive > 0),
        );
        assertScenarioOutcome('background', {
          scenario: 'background',
          errors: 0,
          answerErrors: [],
          backgroundTasks: activeBg.length,
          backgroundActive: activeBg.length > 0 ? 1 : 0,
          lifecycleEvents: run.preDisposeEvents,
        }, data.cwd, 'claude');
      }

      if (scenario === 'plan') {
        // 场景级断言（不只靠 expected 字节比对）：plan 模式必须**真的下发**且被适配器确认。
        // 下发面 = 录制里真实的 `set_permission_mode{mode:'plan'}` 控制请求。
        const planRequests = data.outPayloads.filter(
          (payload) =>
            payload.type === 'control_request' &&
            asRecord(payload.request)?.subtype === 'set_permission_mode' &&
            asRecord(payload.request)?.mode === 'plan',
        );
        expect(planRequests.length, 'plan 场景没有下发 set_permission_mode{mode:plan}').toBeGreaterThan(0);
        // 确认面 = 适配器把 planMode 反映到 modes.update（UI 的模式胶囊靠它）。
        const planModes = events.filter(
          (event) =>
            event.type === 'modes.update' &&
            (event as Extract<EngineEvent, { type: 'modes.update' }>).planMode === true,
        );
        expect(planModes.length, 'plan 场景没有 modes.update{planMode:true}').toBeGreaterThan(0);
      }

      // 回放脚手架真实生效：假 CLI 收到 out user 帧、按序写回全部录制 in 帧。
      expect(requests).toHaveLength(data.outPayloads.length);
      expect(normalizeOutbound([requests[0]!], data.cwd, scenario === 'compact')).toEqual(
        normalizeOutbound([data.outPayloads[0]!], data.cwd, scenario === 'compact'),
      );
      expect(data.receipt).toEqual({ frames: data.inPayloads.length });

      // 出站指令与录制 out 对齐：
      //   · 非 cancel：除 user 外的 control_response 是适配器对录制 control_request 的
      //     真实应答，可与录制逐字段一致（含 request_id / updatedInput）。
      //   · cancel：适配器生成自己的 interrupt request_id，只比形状（user + interrupt）。
      const recordedOutKinds = data.outPayloads.map((payload) => payload.type);
      const actualOutKinds = requests.map((payload) => payload.type);
      expect(actualOutKinds).toEqual(recordedOutKinds);
      if (scenario === 'cancel') {
        const interrupt = requests.find((payload) => payload.type === 'control_request');
        expect(interrupt).toMatchObject({ request: { subtype: 'interrupt' } });
        expect(run.controller.cancelled).toBe(true);
      } else {
        // 两侧都过同一套归一化：适配器随机生成的 request_id（interrupt / set_permission_mode）
        // 必须被同等令牌化，否则「录制里的旧随机值」会天天假红。
        expect(
          normalizeAnswerKeys(normalizeOutbound(requests, data.cwd, scenario === 'compact')),
        ).toEqual(
          normalizeAnswerKeys(normalizeOutbound(data.outPayloads, data.cwd, scenario === 'compact')),
        );
      }

      // 权限/提问卡：录制里每条 control_request 都必须真的出卡并被公开路径作答。
      const expectedPrompts = expectedPromptCount(data.inPayloads);
      const permissionEvents = events.filter((event) => event.type === 'permission.request');
      expect(permissionEvents).toHaveLength(expectedPrompts);
      expect(run.controller.answered).toBe(expectedPrompts);

      // 主线程 assistant 文本消息数与录制里主线程 assistant text 块数一致（占位正文）。
      const textMessages = run.driver.messages.filter(
        (message): message is Extract<UnifiedMessage, { kind: 'text' }> => message.kind === 'text',
      );
      expect(textMessages).toHaveLength(assistantTextBlockCount(data.inPayloads));
      for (const message of textMessages) {
        expect(message.text).toMatch(/^(?:<text:length=\d+>)+$/);
        expect(message.streaming).toBe(false);
      }

      // usage 入账：turn.ended.usage 的三元组与录制 modelUsage 求和一致；
      // ContextRing 的 usage.update 也必须带真实窗口。cancel 是零用量终态，跳过。
      // steer 会在 claude 侧另起一回合：各自 result 只覆盖自己回合，所以逐回合对账
      // （最后一个 turn.ended ↔ 最后一个 result），其余场景仍按求和核对。
      const perResult = recordedResultTotals(data.inPayloads);
      // claude 的 result.modelUsage 是**会话累计**：多回合时「本回合用量 = 本次累计 − 上次累计」，
      // 会话总量 = 最后一次累计。单回合场景两者相等，沿用原求和口径。
      // 多回合场景（steer 注入 / background 后台任务完成后引擎再起一轮）：
      // claude 的 result.modelUsage 是会话累计，必须按「本次累计 − 上次累计」核对。
      const steerMulti = perResult.length >= 2;
      const rawTotals = steerMulti
        ? (() => {
            const prev = perResult[perResult.length - 2]!;
            const last = perResult[perResult.length - 1]!;
            return {
              inputTokens: last.inputTokens - prev.inputTokens,
              cachedInputTokens: Math.max(0, last.cachedInputTokens - prev.cachedInputTokens),
              outputTokens: last.outputTokens - prev.outputTokens,
              contextWindow: last.contextWindow,
            };
          })()
        : recordedTokenTotals(data.inPayloads);
      // resume：第二段 result 是**会话累计**（含第一段），本回合用量 = 累计 − 第一段累计
      // （适配器续接时会从历史 transcript 播种基线，所以它报的也是差分）。
      const totals =
        data.baseline !== undefined
          ? {
              inputTokens: rawTotals.inputTokens - data.baseline.inputTokens,
              cachedInputTokens: Math.max(
                0,
                rawTotals.cachedInputTokens - data.baseline.cachedInputTokens,
              ),
              outputTokens: rawTotals.outputTokens - data.baseline.outputTokens,
              contextWindow: rawTotals.contextWindow,
            }
          : rawTotals;
      const usageTarget = scenario === 'steer' ? ended[ended.length - 1] : ended[0];
      if (steerMulti && scenario === 'steer') {
        // 累计口径自证：各回合 usage 之和 == 最后一次累计（steer 的注入回合是干净的两回合）。
        const last = perResult[perResult.length - 1]!;
        const summed = ended.reduce((acc, event) => acc + (event.usage?.inputTokens ?? 0), 0);
        expect(summed).toBe(last.inputTokens);
      }
      // background：后台任务完成后引擎会再起一轮（且后台回合的记账口径与前台不同），
      // 「累计 − 上次累计」在这里不成立。该场景的用量真值由 expected.json 逐字节钉住
      //（本轮从同一回放写出），这里只断言非零，不做跨回合算术。
      if (scenario === 'background') {
        expect(ended[ended.length - 1]?.usage?.inputTokens ?? 0).toBeGreaterThan(0);
      } else if (totals.inputTokens + totals.outputTokens > 0) {
        expect(usageTarget?.usage).toMatchObject({
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          ...(totals.cachedInputTokens > 0 ? { cachedInputTokens: totals.cachedInputTokens } : {}),
        });
        expect(usageTarget?.usage?.totalTokens).toBe(totals.inputTokens + totals.outputTokens);
        const usageUpdates = events.filter(
          (event): event is Extract<EngineEvent, { type: 'usage.update' }> => event.type === 'usage.update',
        );
        expect(usageUpdates.length).toBeGreaterThanOrEqual(1);
        const lastUsageUpdate = usageUpdates[usageUpdates.length - 1];
        expect(lastUsageUpdate?.used).toBeGreaterThan(0);
        expect(lastUsageUpdate?.size).toBe(totals.contextWindow);
      } else {
        expect(usageTarget?.usage?.inputTokens ?? 0).toBe(0);
      }

      // 不变量监视器 + 变更串行链。
      expect(run.report.ok).toBe(true);
      expect(run.report.violations).toEqual([]);
      expect(run.report.openTurns).toEqual([]);
      expect(run.driver.errors).toEqual([]);
      assertBuildStreamProjection(run.driver.messages, run.driver.remoteMessages, `claude/${scenario}`);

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
