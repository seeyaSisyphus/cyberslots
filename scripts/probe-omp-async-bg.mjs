/**
 * probe-omp-async-bg.mjs — omp(oh-my-pi) ACP 面「bash 自动后台化」实测（一次真跑，约 2.5-3 分钟）。
 *
 * 背景（真实事故）：omp 对超过 ~60s 的 bash 调用自动后台化，工具结果变成
 *   "Backgrounded as job bg_N; result will be delivered automatically."
 *   + details.async={state:'running',jobId,type:'bash'}；
 * 作业完成时若没有 prompt 在跑，omp 会注入 async-result 自定义消息并**自发开一个
 * 接续回合**（transcript 里再落一条 agent_end）。但 CyberSlots 在 ACP 线上收到 0 条
 * 与之对应的通知 ⇒ 本探针要拿到「接续回合到底有没有线上信号」的线级证据。
 *
 * 探针协议（严格按 spec）：
 *   1. initialize → session/new（记 sessionId + 引擎版本串）
 *   2. 发一条 prompt：echo probe-start && sleep N && echo probe-done（N=75 > 60s 自动后台化）
 *   3. prompt#1 返回后，在 +3s/+15s/+30s/+45s 各发一条 "ping"（第一次 busy 即停）
 *   4. 首个 busy 后立刻发 session/prompt + { streamingBehavior: 'followUp' }（裸对象，测引擎侧排队）
 *   5. 连接保持到 prompt#1 发出后 ~150s，全程把每条 JSON-RPC 帧落 traffic.jsonl
 *   6. 收尾解析 ~/.omp transcript：async-result / agent_end / 后台派发回执 的时间线
 *
 * 分层（谁触发什么）：本脚本自己实现薄 JSON-RPC 客户端（LF 分帧 / ndjson），而不是用
 * @agentclientprotocol/sdk 的 ClientSideConnection —— 因为要 (a) 逐帧原样落盘，
 * (b) 能发 streamingBehavior 这种 SDK 类型面之外的裸字段，(c) 记录 error 的
 * code/message/data 原形。握手/通知语义与 SDK 同构（同 probe-omp-thinking.mjs）。
 *
 * 用法：node scripts/probe-omp-async-bg.mjs
 *   --model <slug>   覆盖模型（默认 google-antigravity/gemini-3.8-flash）
 *   --keep           收尾不杀进程（默认 taskkill /T /F）
 * 环境变量（调试用，默认即正式参数）：PROBE_SLEEP_SEC / PROBE_WATCH_MS / PROBE_HARD_TIMEOUT_MS / PROBE_PING_PLAN
 * 凭据走用户真实 ~/.omp（**不设** PI_CODING_AGENT_DIR，**不碰**既有会话）；
 * 只在本仓 .dev/omp-async-probe/ 下写流量与结果文件。
 */
 *
 * ⚠ 历史探针（ACP 考古）：omp 的 ACP 适配器已从本程序移除，本脚本仅保留
 *   上游协议事实的复现步骤作见；其 import/路径已指向共享件 ompShared，
 *   运行前请自行核对当前代码结构。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ------------------------------------------------------------------ 常量 / 参数
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORK_DIR = join(ROOT, '.dev', 'omp-async-probe');
mkdirSync(WORK_DIR, { recursive: true });

const RUN_TAG = process.env.PROBE_RUN_TAG ? '-' + process.env.PROBE_RUN_TAG : '';
const TRAFFIC_PATH = join(WORK_DIR, 'traffic' + RUN_TAG + '.jsonl');
const RESULT_PATH = join(WORK_DIR, 'probe-result' + RUN_TAG + '.json');
const STDOUT_PATH = join(WORK_DIR, 'stdout' + RUN_TAG + '.raw.log');

const argVal = (flag) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const MODEL = argVal('--model') ?? 'google-antigravity/gemini-3.8-flash';
const KEEP_CHILD = process.argv.includes('--keep');

const envNum = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
/** prompt#1 之后到收网的观测窗（毫秒）。 */
const WATCH_MS = envNum('PROBE_WATCH_MS', 150_000);
/** 硬超时：整轮超过即杀进程并报告已有产物（spec 的 ~6 分钟时间盒）。 */
const HARD_TIMEOUT_MS = envNum('PROBE_HARD_TIMEOUT_MS', 330_000);
/** prompt#1 的等待上限（tool 60s 后台化 + 模型收尾，给足余量）。 */
const PROMPT_1_TIMEOUT_MS = envNum('PROBE_PROMPT1_TIMEOUT_MS', 240_000);
/** ping 的等待上限（正常应被 busy 秒拒）。 */
const PING_TIMEOUT_MS = envNum('PROBE_PING_TIMEOUT_MS', 45_000);
/** ping 计划：prompt#1 resolve 之后的相对偏移。 */
const PING_PLAN_MS = (process.env.PROBE_PING_PLAN ? process.env.PROBE_PING_PLAN.split(',') : ['3000', '15000', '30000', '45000'])
  .map(Number)
  .filter((n) => Number.isFinite(n));
/** 长命令的 sleep 秒数（调试可调小；默认 75 > 60s 自动后台化阈值）。 */
const SLEEP_SEC = envNum('PROBE_SLEEP_SEC', 75);
const AUTO_BG_THRESHOLD_MS = 60_000;

/** 接续回合的后置任务书（PROBE_CONTINUATION_TASK 覆盖，默认空 = 纯被动等待）。 */
const CONTINUATION_TASK = process.env.PROBE_CONTINUATION_TASK ?? '';

const PROMPT_1 = [
  'Use the bash tool exactly once with this command: echo probe-start && sleep ' + SLEEP_SEC + ' && echo probe-done .',
  'When the bash tool returns, reply with just: PROBE-DONE and then STOP the turn immediately.',
  'After that, do nothing at all: do NOT call any tool (no job-status / hub / polls / re-runs), do NOT check the background job,',
  'do NOT wait for it and do NOT mention it. Whatever message arrives later is delivered by the system — just let it arrive.',
  CONTINUATION_TASK,
].filter(Boolean).join(' ');

const PROMPT_1_RETRY = [
  'Call the bash tool exactly once with the argument { command: "echo probe-start && sleep ' + SLEEP_SEC + ' && echo probe-done", timeout: ' + (SLEEP_SEC + 45) + ' }.',
  'When the tool result comes back, reply with just: PROBE-DONE and end the turn. Do not call any other tool afterwards and do not poll for the result.',
].join(' ');

// ------------------------------------------------------------------ 日志基建
let trafficSeq = 0;
const traffic = [];
function emit(entry) {
  const rec = { seq: ++trafficSeq, wall: new Date().toISOString(), t: Date.now(), ...entry };
  traffic.push(rec);
  try {
    appendFileSync(TRAFFIC_PATH, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.error('[probe] traffic write failed:', e?.message ?? e);
  }
  const { dir, tag, snippet, ...rest } = rec;
  const extra = Object.entries(rest)
    .filter(([k]) => !['seq', 'wall', 't'].includes(k))
    .map(([k, v]) => k + '=' + (typeof v === 'string' ? v : safeJson(v)))
    .join(' ');
  console.log('[' + rec.wall.slice(11, 23) + '] ' + dir + ' ' + tag + ' ' + extra + (snippet ? ' :: ' + snippet : ''));
}

const clip = (v, n = 300) => {
  let s;
  if (typeof v === 'string') s = v;
  else {
    try { s = JSON.stringify(v); } catch { s = String(v); }
  }
  if (s === undefined) s = String(v);
  return s.length > n ? s.slice(0, n) + '…(+' + (s.length - n) + ')' : s;
};
function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

/** 一行 JSON-RPC 帧 → 人类可读 tag + <=300 字符 snippet。 */
function describeFrame(msg) {
  if (msg == null || typeof msg !== 'object') return { tag: 'garbage', snippet: clip(String(msg)) };
  const method = typeof msg.method === 'string' ? msg.method : undefined;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null;
  if (method && hasId) {
    return { tag: 'REQ ' + method, method, snippet: clip(msg.params) };
  }
  if (method) {
    const update = msg.params?.update;
    const kind = update?.sessionUpdate ? String(update.sessionUpdate) : undefined;
    const detail = update
      ? {
          sessionUpdate: kind,
          toolCallId: update.toolCallId,
          title: update.title,
          status: update.status,
          kind2: update.kind,
          text: typeof update.content?.text === 'string' ? clip(update.content.text, 200) : undefined,
          rawOutputHasAsync: Boolean(update.rawOutput?.details?.async),
          asyncState: update.rawOutput?.details?.async?.state,
          jobId: update.rawOutput?.details?.async?.jobId,
        }
      : msg.params;
    return {
      tag: 'NOTIFY ' + method + (kind ? '[' + kind + ']' : ''),
      method,
      sessionUpdate: kind,
      snippet: clip(detail),
    };
  }
  if (hasId) {
    const pend = outstanding.get(msg.id);
    if (msg.error) {
      return {
        tag: 'RESP id=' + msg.id + ' ERROR',
        method: pend?.method,
        errorCode: msg.error.code,
        errorMessage: msg.error.message,
        errorData: msg.error.data,
        snippet: clip(msg.error),
      };
    }
    return { tag: 'RESP id=' + msg.id + ' ok', method: pend?.method, snippet: clip(msg.result) };
  }
  return { tag: 'UNKNOWN', snippet: clip(msg) };
}

// ------------------------------------------------------------------ CLI 解析（同 src/main/engine/ompShared/resolveOmp.ts 顺序）
function resolveOmp() {
  if (process.env.OMP_BIN) return { command: process.env.OMP_BIN, args: [] };
  const installer = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'omp', 'omp.exe') : '';
  if (installer && existsSync(installer)) return { command: installer, args: [] };
  const npmDir = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '';
  const bunCmd = npmDir ? join(npmDir, 'bun.cmd') : '';
  const cliJs = npmDir ? join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js') : '';
  if (bunCmd && cliJs && existsSync(bunCmd) && existsSync(cliJs)) {
    return { command: bunCmd, args: [cliJs], shell: true, cliJs };
  }
  return { command: 'omp', args: [], shell: true };
}

// ------------------------------------------------------------------ JSON-RPC 客户端
const spec = resolveOmp();
// spawn 形态与 OmpAdapter.buildSpawnArgs() 对齐（yolo 档 = --auto-approve）
const SPAWN_ARGS = [...spec.args, 'acp', '--auto-approve', '--no-extensions', '--model', MODEL];
const child = spawn(spec.command, SPAWN_ARGS, {
  cwd: WORK_DIR,
  shell: spec.shell ?? false,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

const startedAt = Date.now();
const outstanding = new Map(); // id -> { method, sentAt, resolve }
let nextId = 1;
let rxBuf = '';
let childExited = false;
let childExitInfo = '(still running)';
const notifications = []; // 所有 agent -> client 帧（含墙钟）
const responseLog = new Map(); // id -> frame

/** 发一条 JSON-RPC request，返回 { ok, result | error, frame }（永不 throw JSON-RPC 错误）。 */
function send(method, params) {
  const id = nextId++;
  const frame = { jsonrpc: '2.0', id, method, params };
  const sentAt = Date.now();
  emit({ dir: 'OUT', tag: 'REQ id=' + id + ' ' + method, method, id, snippet: clip(params) });
  return new Promise((resolve) => {
    outstanding.set(id, {
      method,
      sentAt,
      resolve: (r) => {
        const latencyMs = Date.now() - sentAt;
        if (r.error) {
          emit({
            dir: 'RESULT',
            tag: 'REQ id=' + id + ' ' + method + ' → ERROR',
            method, id, latencyMs,
            errorCode: r.error.code,
            errorMessage: r.error.message,
            errorData: r.error.data,
            snippet: clip(r.error),
          });
        } else {
          emit({ dir: 'RESULT', tag: 'REQ id=' + id + ' ' + method + ' → ok', method, id, latencyMs, snippet: clip(r.result) });
        }
        resolve(r);
      },
    });
    try {
      child.stdin.write(JSON.stringify(frame) + '\n');
    } catch (e) {
      outstanding.delete(id);
      emit({ dir: 'RESULT', tag: 'REQ id=' + id + ' ' + method + ' → write failed', method, id, snippet: clip(String(e?.message ?? e)) });
      resolve({ error: { code: 'client-write-error', message: String(e?.message ?? e) } });
    }
  });
}

function post(msg) {
  try {
    child.stdin.write(JSON.stringify(msg) + '\n');
  } catch (e) {
    emit({ dir: 'OUT', tag: 'reply write failed', snippet: clip(String(e?.message ?? e)) });
  }
}

function onFrame(msg) {
  const rec = { dir: 'IN', ...describeFrame(msg) };
  emit(rec);
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return;
  if (msg.method === 'session/update') sniffFrame(msg);
  // --- agent → client 请求（需要应答）---
  if (Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null) {
    switch (msg.method) {
      case 'session/request_permission':
        emit({ dir: 'OUT', tag: 'reply id=' + msg.id + ' session/request_permission → cancelled', note: '--auto-approve 理论上不触发' });
        post({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
        break;
      case 'fs/read_text_file':
        post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'probe: fs/read_text_file disabled' } });
        break;
      case 'fs/write_text_file':
        post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'probe: fs/write_text_file disabled' } });
        break;
      default:
        post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'probe: unimplemented client method ' + msg.method } });
    }
  }
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  try { appendFileSync(STDOUT_PATH, chunk, 'utf8'); } catch { /* ignore */ }
  rxBuf += chunk;
  let nl;
  while ((nl = rxBuf.indexOf('\n')) !== -1) {
    const line = rxBuf.slice(0, nl).replace(/\r$/, '');
    rxBuf = rxBuf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      emit({ dir: 'IN', tag: 'NON-JSON LINE', snippet: clip(line) });
      continue;
    }
    const isResponse = Object.prototype.hasOwnProperty.call(msg, 'id') && !('method' in msg);
    if (isResponse) {
      const pend = outstanding.get(msg.id);
      if (pend) {
        outstanding.delete(msg.id);
        responseLog.set(msg.id, msg);
        pend.resolve({ ok: !msg.error, result: msg.result, error: msg.error, frame: msg });
        continue;
      }
    }
    notifications.push({ at: Date.now(), msg });
    onFrame(msg);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => {
  for (const line of String(d).split(/\r?\n/)) if (line.trim()) emit({ dir: 'STDERR', tag: 'omp', snippet: clip(line, 400) });
});
child.on('exit', (code, signal) => {
  childExited = true;
  childExitInfo = 'code=' + code + ' signal=' + (signal ?? 'none') + ' elapsedMs=' + (Date.now() - startedAt);
  emit({ dir: 'SYS', tag: 'omp acp exited', snippet: childExitInfo });
});
child.on('error', (e) => emit({ dir: 'SYS', tag: 'spawn error', snippet: clip(String(e?.message ?? e)) }));

// ------------------------------------------------------------------ 观测态
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sinceStart = () => Date.now() - startedAt;

let bgReceiptAt = null;
let continuationSignalAt = null;
const toolCallIds = [];
let prompt1SentWall = null;
let prompt1ResolvedWall = null;

/** 与 OmpAdapter.sniffBackgroundDispatch/sniffBackgroundSettle 同源的线上标记探测。 */
function sniffFrame(msg) {
  const u = msg.params?.update;
  if (!u) return;
  const isTool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update';
  if (isTool && u.toolCallId && !toolCallIds.includes(u.toolCallId)) toolCallIds.push(u.toolCallId);
  const text = typeof u.content?.text === 'string' ? u.content.text : '';
  if (isTool && (text.includes('Backgrounded as job') || u.rawOutput?.details?.async) && !bgReceiptAt) {
    bgReceiptAt = Date.now();
    emit({
      dir: 'SYS',
      tag: 'MARK backgrounded receipt on wire',
      sessionUpdate: u.sessionUpdate,
      toolCallId: u.toolCallId,
      status: u.status,
      asyncState: u.rawOutput?.details?.async?.state ?? null,
      snippet: clip({ text, rawOutput: u.rawOutput }),
    });
  }
  if (!continuationSignalAt && (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk')) {
    if (text.trim()) {
      continuationSignalAt = Date.now();
      emit({
        dir: 'SYS',
        tag: 'MARK visible-text update [' + u.sessionUpdate + ']',
        sincePrompt1ResponseMs: prompt1ResolvedWall ? continuationSignalAt - prompt1ResolvedWall : null,
        snippet: clip(text),
      });
    }
  }
}

// ------------------------------------------------------------------ 主流程
const result = {
  script: 'scripts/probe-omp-async-bg.mjs',
  workDir: WORK_DIR,
  trafficPath: TRAFFIC_PATH,
  stdoutPath: STDOUT_PATH,
  model: MODEL,
  spawn: { command: spec.command, args: SPAWN_ARGS, shell: Boolean(spec.shell) },
  startedAt: new Date(startedAt).toISOString(),
  initialize: null,
  version: null,
  sessionId: null,
  prompt1: null,
  prompt1Deviation: null,
  pingAttempts: [],
  busyError: null,
  followUp: null,
  timeline: [],
  keyA_afterPrompt1Response: [],
  keyB_busy: null,
  keyC_backgroundCompletionOnWire: [],
  notificationTypeCounts: {},
  allNotificationKindsInOrder: [],
  unexpectedNotificationTypes: [],
  transcriptPath: null,
  transcript: null,
  childExit: null,
  hardTimeout: false,
  notes: [],
};

const mark = (label, extra) => {
  const entry = {
    at: new Date().toISOString(),
    sinceStartMs: Date.now() - startedAt,
    sincePrompt1ResponseMs: prompt1ResolvedWall ? Date.now() - prompt1ResolvedWall : null,
    label,
    ...extra,
  };
  result.timeline.push(entry);
  emit({ dir: 'SYS', tag: 'TIMELINE ' + label, ...(extra ?? {}) });
};

/** 一次 prompt：等响应或客户端超时。 */
async function runPrompt(attemptNo, label, params, timeoutMs, note) {
  const t0 = Date.now();
  emit({
    dir: 'SYS',
    tag: 'PROMPT START ' + label,
    note,
    promptText: params.prompt?.[0]?.text,
    extraParams: Object.keys(params).filter((k) => k !== 'sessionId' && k !== 'prompt'),
  });
  const res = await Promise.race([
    send('session/prompt', params),
    sleep(timeoutMs).then(() => ({ timedOut: true })),
  ]);
  const elapsedMs = Date.now() - t0;
  const rec = {
    attemptNo,
    label,
    elapsedMs,
    timedOut: Boolean(res.timedOut),
    stopReason: res.result?.stopReason ?? null,
    error: res.error ?? null,
    raw: res.timedOut ? '(client timeout)' : res.frame ?? res,
  };
  emit({
    dir: 'SYS',
    tag: 'PROMPT END ' + label,
    elapsedMs,
    timedOut: rec.timedOut,
    stopReason: rec.stopReason,
    error: rec.error ? clip(rec.error) : undefined,
  });
  return rec;
}

let hardTimeoutFired = false;
const hardTimer = setTimeout(() => {
  hardTimeoutFired = true;
  emit({ dir: 'SYS', tag: 'HARD TIMEOUT — 收网并杀进程', elapsedMs: sinceStart() });
}, HARD_TIMEOUT_MS);

try {
  // --- 1. initialize ---
  const init = await Promise.race([
    send('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }),
    sleep(45_000).then(() => ({ timedOut: true })),
  ]);
  if (init.timedOut || init.error) throw new Error('initialize failed: ' + clip(init.error ?? 'timeout', 200));
  const initResult = init.result ?? {};
  result.initialize = initResult;
  result.version =
    initResult.agentInfo?.version ??
    initResult.agent_info?.version ??
    initResult.version ??
    initResult.agentCapabilities?.version ??
    null;
  emit({ dir: 'SYS', tag: 'initialize done', version: result.version, snippet: clip(initResult, 600) });

  // --- 2. session/new ---
  const sess = await Promise.race([
    send('session/new', { cwd: WORK_DIR, mcpServers: [] }),
    sleep(45_000).then(() => ({ timedOut: true })),
  ]);
  if (sess.error || sess.timedOut) throw new Error('session/new failed: ' + clip(sess.error ?? 'timeout', 200));
  result.sessionId = sess.result?.sessionId ?? null;
  emit({ dir: 'SYS', tag: 'session/new done', sessionId: result.sessionId, snippet: clip(sess.result, 400) });
  if (!result.sessionId) throw new Error('session/new 未返回 sessionId');

  // --- 3. prompt#1（唯一的真回合）---
  prompt1SentWall = Date.now();
  mark('prompt#1 sent', { prompt: PROMPT_1, sleepSec: SLEEP_SEC });
  let p1 = await runPrompt(1, 'prompt#1', { sessionId: result.sessionId, prompt: [{ type: 'text', text: PROMPT_1 }] }, PROMPT_1_TIMEOUT_MS, 'expect auto-background at ~60s');

  // 模型拒跑长命令的兜底（spec 允许 2 次内迭代 prompt）
  if (bgReceiptAt === null && !p1.timedOut && p1.elapsedMs < 30_000 && SLEEP_SEC < AUTO_BG_THRESHOLD_MS / 1000) {
    result.prompt1Deviation = { reason: 'prompt#1 在 30s 内返回且线上无后台化回执 → 疑似模型未跑长命令', firstAttempt: p1 };
    emit({ dir: 'SYS', tag: 'DEVIATION prompt#1 未触发后台化，重试（retry#1）', snippet: clip(p1.raw, 500) });
    p1 = await runPrompt(2, 'prompt#1-retry', { sessionId: result.sessionId, prompt: [{ type: 'text', text: PROMPT_1_RETRY }] }, PROMPT_1_TIMEOUT_MS, '显式 timeout 参数 + 禁止轮询');
    result.prompt1Deviation = { ...result.prompt1Deviation, retry: p1 };
  }
  result.prompt1 = p1;
  prompt1ResolvedWall = Date.now();
  mark('prompt#1 response resolved', {
    elapsedMs: p1.elapsedMs,
    stopReason: p1.stopReason,
    error: p1.error,
    bgReceiptOnWire: bgReceiptAt !== null,
    bgReceiptAtSinceStartMs: bgReceiptAt ? bgReceiptAt - startedAt : null,
    expectedJobDoneAtMs: AUTO_BG_THRESHOLD_MS + Math.max(0, SLEEP_SEC - 60) * 1000,
  });

  const deadline = prompt1ResolvedWall + Math.max(1000, Number(process.env.PROBE_WATCH_OVERRIDE_MS) || WATCH_MS);
  const pingPlan = PING_PLAN_MS.map((off) => prompt1ResolvedWall + off);
  let pingIdx = 0;
  let busyError = null;

  while (Date.now() < deadline && !hardTimeoutFired) {
    if (!busyError && pingIdx < pingPlan.length && Date.now() >= pingPlan[pingIdx]) {
      const attemptNo = pingIdx + 1;
      const since = ((Date.now() - prompt1ResolvedWall) / 1000).toFixed(1);
      const r = await runPrompt(attemptNo, 'ping#' + attemptNo + ' (+' + since + 's)', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'ping' }] }, PING_TIMEOUT_MS, '探 busy 拒绝形状');
      result.pingAttempts.push(r);
      if (r.error) {
        busyError = r.error;
        result.busyError = {
          at: new Date().toISOString(),
          sincePrompt1ResponseMs: Date.now() - prompt1ResolvedWall,
          code: r.error.code,
          message: r.error.message,
          data: r.error.data ?? null,
          rawResponse: r.raw,
        };
        result.keyB_busy = {
          pingLabel: r.label,
          code: r.error.code,
          message: r.error.message,
          data: r.error.data ?? null,
          rawResponse: r.raw,
        };
        mark('first busy error on ping', { code: r.error.code, message: r.error.message, data: r.error.data ?? null });
      }
      pingIdx += 1;
      continue;
    }

    // 首个 busy 后立刻试 streamingBehavior:'followUp'（裸对象原样发）
    if (busyError && result.followUp === null) {
      const t0 = Date.now();
      const res = await Promise.race([
        send('session/prompt', {
          sessionId: result.sessionId,
          prompt: [{ type: 'text', text: 'ping-followup' }],
          streamingBehavior: 'followUp',
        }),
        sleep(PING_TIMEOUT_MS).then(() => ({ timedOut: true })),
      ]);
      result.followUp = {
        at: new Date().toISOString(),
        sinceBusyMs: Date.now() - t0,
        timedOut: Boolean(res.timedOut),
        accepted: Boolean(!res.error && !res.timedOut),
        result: res.result ?? null,
        error: res.error ?? null,
        raw: res.timedOut ? '(client timeout)' : res.frame ?? res,
      };
      mark('streamingBehavior:followUp sent', {
        followUpAccepted: result.followUp.accepted,
        followUpError: result.followUp.error,
        followUpResult: result.followUp.result,
      });
      continue;
    }

    await sleep(500);
  }
  mark('watch window closed', { watchMs: WATCH_MS });
} catch (e) {
  result.notes.push('run error: ' + (e?.stack ?? e));
  emit({ dir: 'SYS', tag: 'RUN ERROR', snippet: clip(String(e?.stack ?? e), 900) });
} finally {
  clearTimeout(hardTimer);
  result.hardTimeout = hardTimeoutFired;
  result.childExit = childExited
    ? childExitInfo
    : (() => {
        if (KEEP_CHILD) return '(left running by --keep)';
        try {
          if (process.platform === 'win32' && child.pid) {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
          } else {
            child.kill();
          }
        } catch (e) {
          emit({ dir: 'SYS', tag: 'kill failed', snippet: clip(String(e?.message ?? e)) });
        }
        return 'killed at end of run';
      })();
  const runEndIso = new Date().toISOString();
  await sleep(800);

  // ---- transcript 定位与解析 ----
  try {
    const t = findTranscript(result.sessionId);
    result.transcriptPath = t;
    if (t) result.transcript = analyzeTranscript(t, startedAt, runEndIso);
  } catch (e) {
    result.notes.push('transcript parse failed: ' + (e?.message ?? e));
  }

  // ---- Key A：prompt#1 响应之后到达的通知 ----
  const cut = prompt1ResolvedWall ?? Date.now();
  const after = [];
  for (const n of notifications) {
    if (n.at < cut) continue;
    const u = n.msg.params?.update ?? {};
    after.push({
      at: new Date(n.at).toISOString(),
      sincePrompt1ResponseMs: n.at - cut,
      method: n.msg.method,
      sessionUpdate: u.sessionUpdate ?? null,
      toolCallId: u.toolCallId ?? null,
      status: u.status ?? null,
      text: typeof u.content?.text === 'string' ? clip(u.content.text, 400) : null,
      hasAsyncDetails: Boolean(u.rawOutput?.details?.async),
      asyncDetails: u.rawOutput?.details?.async ?? null,
      jobs: u.rawOutput?.details?.jobs ?? null,
      raw: clip(n.msg, 1500),
    });
  }
  result.keyA_afterPrompt1Response = after;

  // ---- 通知类型计数 / 顺序 / 意外类型 ----
  const counts = {};
  for (const n of notifications) {
    const tag = n.msg.method + (n.msg.params?.update?.sessionUpdate ? '[' + n.msg.params.update.sessionUpdate + ']' : '');
    counts[tag] = (counts[tag] ?? 0) + 1;
  }
  result.notificationTypeCounts = counts;
  result.allNotificationKindsInOrder = notifications.map((n) => ({
    at: new Date(n.at).toISOString(),
    sinceStartMs: n.at - startedAt,
    kind: n.msg.method + (n.msg.params?.update?.sessionUpdate ? '[' + n.msg.params.update.sessionUpdate + ']' : ''),
  }));

  const KNOWN = new Set([
    'agent_message_chunk',
    'agent_thought_chunk',
    'user_message_chunk',
    'tool_call',
    'tool_call_update',
    'plan',
    'available_commands_update',
    'current_mode_update',
    'config_option_update',
    'usage_update',
    'session_info_update',
  ]);
  result.unexpectedNotificationTypes = [
    ...new Set(
      notifications
        .map((n) => n.msg.params?.update?.sessionUpdate)
        .filter((k) => k && !KNOWN.has(k)),
    ),
  ];

  // ---- Key C：payload 里带后台作业终态线索的帧 ----
  for (const n of notifications) {
    const u = n.msg.params?.update ?? {};
    const det = u.rawOutput?.details;
    const hay = safeJson({ async: det?.async, jobs: det?.jobs, cancelled: det?.cancelled, content: u.content }) ?? '';
    const looksTerminal =
      (det?.async && det.async.state && det.async.state !== 'running') ||
      (Array.isArray(det?.jobs) && det.jobs.some((j) => j && j.status && j.status !== 'running')) ||
      /completed|failed|exited|probe-done|async-result/i.test(hay);
    if (looksTerminal) {
      result.keyC_backgroundCompletionOnWire.push({
        at: new Date(n.at).toISOString(),
        sinceStartMs: n.at - startedAt,
        afterPrompt1Response: n.at >= cut,
        sessionUpdate: u.sessionUpdate ?? null,
        toolCallId: u.toolCallId ?? null,
        status: u.status ?? null,
        raw: clip(n.msg, 2000),
      });
    }
  }

  writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2), 'utf8');
  emit({ dir: 'SYS', tag: 'done', resultPath: RESULT_PATH, trafficLines: traffic.length, notifications: notifications.length });
  console.log('\n==== SUMMARY ====');
  console.log(
    JSON.stringify(
      {
        version: result.version,
        sessionId: result.sessionId,
        spawn: result.spawn,
        prompt1: result.prompt1 && {
          elapsedMs: result.prompt1.elapsedMs,
          stopReason: result.prompt1.stopReason,
          error: result.prompt1.error,
          timedOut: result.prompt1.timedOut,
        },
        prompt1Deviation: result.prompt1Deviation ? 'YES — see probe-result.json' : null,
        bgReceiptAtSinceStartMs: bgReceiptAt ? bgReceiptAt - startedAt : null,
        notificationsAfterPrompt1Response: after.length,
        notificationsAfterPrompt1ResponseKinds: [...new Set(after.map((n) => n.method + (n.sessionUpdate ? '[' + n.sessionUpdate + ']' : '')))],
        notificationTypeCounts: counts,
        unexpectedNotificationTypes: result.unexpectedNotificationTypes,
        pingAttempts: result.pingAttempts.map((p) => ({
          label: p.label,
          elapsedMs: p.elapsedMs,
          stopReason: p.stopReason,
          error: p.error && { code: p.error.code, message: p.error.message, data: p.error.data },
          timedOut: p.timedOut,
        })),
        keyB_busy: result.keyB_busy && { pingLabel: result.keyB_busy.pingLabel, code: result.keyB_busy.code, message: result.keyB_busy.message, data: result.keyB_busy.data },
        followUp: result.followUp && { accepted: result.followUp.accepted, error: result.followUp.error, result: result.followUp.result },
        keyC_frames: result.keyC_backgroundCompletionOnWire.length,
        transcriptPath: result.transcriptPath,
        transcript: result.transcript && {
          totalLines: result.transcript.totalLines,
          prompts: result.transcript.prompts,
          backgroundedToolResults: result.transcript.backgroundedToolResults.map((b) => ({ line: b.line, ts: b.ts, text: b.text, jobId: b.jobId, state: b.state })),
          asyncResults: result.transcript.asyncResults.map((a) => ({ line: a.line, ts: a.ts, kind: a.kind, text: a.text })),
          agentEnds: result.transcript.agentEnds.map((a) => ({ line: a.line, ts: a.ts, fields: a.fields })),
        },
        childExit: result.childExit,
        hardTimeout: result.hardTimeout,
        notes: result.notes,
      },
      null,
      2,
    ),
  );
  console.log('traffic =', TRAFFIC_PATH);
  console.log('result  =', RESULT_PATH);
  console.log('stdout  =', STDOUT_PATH);
}

// ------------------------------------------------------------------ transcript 工具
/** 会话 transcript 定位：~/.omp/agent/sessions/<encoded-cwd>/<ts>_<sessionId>.jsonl */
function findTranscript(sessionId) {
  if (!sessionId) return null;
  const root = join(homedir(), '.omp', 'agent', 'sessions');
  if (!existsSync(root)) return null;
  const hits = [];
  for (const dir of readdirSync(root)) {
    const d = join(root, dir);
    let st;
    try { st = statSync(d); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of readdirSync(d)) {
      if (f.includes(sessionId) && f.endsWith('.jsonl')) hits.push(join(d, f));
    }
  }
  return hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

function textOf(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.text ?? safeJson(x))).join('');
  if (typeof v === 'object') return v.text ?? v.content ?? safeJson(v);
  return String(v);
}

/** 解析 transcript：async-result 注入 / agent_end / 后台派发回执 三条线。 */
function analyzeTranscript(p, runStartMs, runEndIso) {
  const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean);
  const out = {
    path: p,
    totalLines: lines.length,
    parseErrors: 0,
    prompts: [],
    backgroundedToolResults: [],
    asyncResults: [],
    agentEnds: [],
    first6: lines.slice(0, 6).map((l) => clip(l, 600)),
    rawTail: lines.slice(-6).map((l) => clip(l, 600)),
  };
  for (const [i, line] of lines.entries()) {
    let rec;
    try { rec = JSON.parse(line); } catch { out.parseErrors += 1; continue; }
    const ts = rec.timestamp ?? rec.ts ?? rec.time ?? null;
    const kind = rec.type ?? rec.role ?? null;
    const blob = safeJson(rec) ?? '';
    if (kind === 'agent_end' || /"type"\s*:\s*"agent_end"/.test(blob)) {
      out.agentEnds.push({ line: i + 1, ts, fields: { keys: Object.keys(rec).slice(0, 30), stopReason: rec.stopReason ?? rec.stop_reason ?? null }, raw: clip(rec, 1500) });
    }
    if (/async-result/.test(blob)) {
      out.asyncResults.push({
        line: i + 1,
        ts,
        kind,
        text: clip(textOf(rec.content ?? rec.text ?? rec.message?.content), 600),
        keys: Object.keys(rec).slice(0, 30),
        raw: clip(rec, 2000),
      });
    }
    if (/Backgrounded as job/.test(blob) || (/"async"\s*:/.test(blob) && /"jobId"\s*:/.test(blob))) {
      out.backgroundedToolResults.push({
        line: i + 1,
        ts,
        kind,
        text: clip(textOf(rec.content ?? rec.text ?? rec.result?.content), 400),
        jobId: rec.details?.async?.jobId ?? rec.content?.details?.async?.jobId ?? null,
        state: rec.details?.async?.state ?? rec.content?.details?.async?.state ?? null,
        raw: clip(rec, 1200),
      });
    }
    if (kind === 'user_message' || (kind === 'message' && rec.role === 'user')) {
      out.prompts.push({ line: i + 1, ts, text: clip(textOf(rec.content ?? rec.text), 200) });
    }
  }
  out.runStartMs = runStartMs;
  out.runEndIso = runEndIso;
  return out;
}
