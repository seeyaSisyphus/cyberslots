import { spawn } from 'node:child_process';

import type { UsageInfo } from '@shared/types';

import { log } from '../../log/logger';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import { createStdioLineReader } from '../stdioLines';
import { bucketsToBreakdown, usageFromBreakdown } from '../turnUsage';
import { num, str } from './antigravityProtocol';
import { agyRecord, parseAgyJsonRecord } from './dialect/wireParse';
import {
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  antigravityVersionAtLeast,
  cachedAntigravityVersion,
  resolveAntigravityCli,
} from './resolveAntigravity';

export interface AntigravityHeadlessStep {
  conversationId?: string;
  index: number;
  state: 'ACTIVE' | 'DONE' | 'ERROR' | string;
  type: string;
  textDelta?: string;
  toolName?: string;
  toolInfo?: Record<string, unknown>;
  subagentInfo?: Record<string, unknown>;
  usage?: UsageInfo;
  raw: Record<string, unknown>;
}

export interface AntigravityHeadlessResult {
  conversationId?: string;
  status: string;
  response: string;
  error?: string;
  durationSeconds?: number;
  command?: { name: string; data?: Record<string, unknown> };
}

export interface AntigravityHeadlessController {
  readonly pid: number | undefined;
  readonly result: Promise<AntigravityHeadlessResult>;
  cancel(): Promise<void>;
}

export interface AntigravityHeadlessOptions {
  cwd: string;
  prompt: string;
  subcommand?: 'usage';
  conversationId?: string;
  modelId?: string;
  effort?: string;
  cliPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  printTimeout?: string;
  dangerouslySkipPermissions?: boolean;
  onInit?: (conversationId: string | undefined, raw: Record<string, unknown>) => void;
  onStep?: (step: AntigravityHeadlessStep) => void;
}

function stepUsage(rawValue: unknown): UsageInfo | undefined {
  const raw = agyRecord(rawValue);
  if (!raw) return undefined;
  const input = Math.max(0, Math.round(num(raw.input_tokens) ?? 0));
  const output = Math.max(0, Math.round(num(raw.output_tokens) ?? 0));
  const cacheRead = Math.max(0, Math.round(num(raw.cache_read_tokens) ?? 0));
  const total = num(raw.total_tokens);
  const excludesCache = total === undefined || Math.abs(total - (input + output + cacheRead)) <= 1;
  return usageFromBreakdown(
    bucketsToBreakdown({ input: excludesCache ? input : Math.max(0, input - cacheRead), cacheRead, output }),
    { apiCalls: 1 },
  );
}

/** agy 未登录时的 stderr 特征（见 runAntigravityHeadless 内的注释）。 */
const AUTH_REQUIRED_OUTPUT_RE = /authentication required|waiting for authentication|please sign in/i;

export function runAntigravityHeadless(options: AntigravityHeadlessOptions): AntigravityHeadlessController {
  const args =
    options.subcommand === 'usage'
      ? ['usage', '--output-format', 'stream-json', ...(options.extraArgs ?? [])]
      : ['-p', options.prompt, '--output-format', 'stream-json', '--print-timeout', options.printTimeout ?? '30m', ...(options.extraArgs ?? [])];
  if (options.conversationId) args.push('--conversation', options.conversationId);
  if (options.modelId) args.push('--model', options.modelId);
  if (options.effort && /^claude/i.test(options.modelId ?? '') && !/thinking/i.test(options.modelId ?? '')) {
    args.push('--effort', options.effort);
  }
  if (options.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
  const spec = resolveAntigravityCli(args, options.cliPath);
  // 未安装时不得 spawn（Windows 上 .cmd 是同步 EINVAL）；同步抛出可读文案 ——
  // 唯一的调用方 `AntigravityAccountPool.fetchUsage` 在 try 内 await，落成账号级错误。
  if (spec.missing) throw new Error(antigravityCliMissingMessage(options.cliPath));
  const child = spawn(spec.command, spec.args, {
    cwd: options.cwd,
    env: antigravitySpawnEnv(spec, options.env),
    shell: spec.shell === true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const childPid = child.pid;
  if (childPid && process.platform === 'darwin') {
    registerDarwinManagedChild({
      pid: childPid,
      pathHint: managedChildPathHint(spec.command, spec.args, 'agy'),
      kind: 'antigravity-headless',
    });
  }
  const stderrTail: string[] = [];
  let resultFrame: AntigravityHeadlessResult | undefined;
  let settled = false;
  let authRequired = false;
  let resolveResult: (result: AntigravityHeadlessResult) => void = () => undefined;
  let rejectResult: (error: Error) => void = () => undefined;
  const result = new Promise<AntigravityHeadlessResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const reader = createStdioLineReader({
    maxBufferedBytes: 8 * 1024 * 1024,
    onOverflow: () => {
      log.warn('engine.antigravity', 'headless stdout buffer overflow — killing process', { pid: child.pid });
      killEngineTree(child, { group: process.platform !== 'win32' });
    },
    onLine: (line) => {
      const text = line.trim();
      if (!text) return;
      const frame = parseAgyJsonRecord(text);
      if (!frame) {
        log.warn('engine.antigravity', 'malformed headless JSON line dropped', { chars: text.length });
        return;
      }
      const event = str(frame.event);
      if (event === 'init') {
        const init = agyRecord(frame.init) ?? {};
        options.onInit?.(str(init.conversation_id) ?? str(frame.conversation_id), frame);
        return;
      }
      if (event === 'step_update') {
        const step = agyRecord(frame.step_update) ?? {};
        const toolInfo = agyRecord(step.tool_info);
        const subagentInfo = agyRecord(step.subagent_info);
        options.onStep?.({
          conversationId: str(step.conversation_id),
          index: num(step.step_index) ?? -1,
          state: str(step.state) ?? '',
          type: str(step.step_type) ?? '',
          ...(str(step.text_delta) ? { textDelta: str(step.text_delta) } : {}),
          ...(str(step.tool_name) ? { toolName: str(step.tool_name) } : {}),
          ...(toolInfo ? { toolInfo } : {}),
          ...(subagentInfo ? { subagentInfo } : {}),
          ...(stepUsage(step.usage) ? { usage: stepUsage(step.usage) } : {}),
          raw: step,
        });
        return;
      }
      if (event === 'command_result') return;
      if (event === 'result') {
        const raw = agyRecord(frame.result) ?? {};
        const cmd = agyRecord(raw.command);
        const cmdName = cmd ? str(cmd.name) : undefined;
        const cmdData = cmd ? agyRecord(cmd.data) : undefined;
        resultFrame = {
          ...(str(raw.conversation_id) ? { conversationId: str(raw.conversation_id) } : {}),
          status: str(raw.status) ?? 'ERROR',
          response: str(raw.response) ?? '',
          ...(str(raw.error) ? { error: str(raw.error) } : {}),
          ...(num(raw.duration_seconds) !== undefined ? { durationSeconds: num(raw.duration_seconds) } : {}),
          ...(cmdName ? {
            command: { name: cmdName, ...(cmdData ? { data: cmdData } : {}) },
          } : {}),
        };
        return;
      }
      log.warn('engine.antigravity', 'unknown headless event', { event: event ?? '(missing)' });
    },
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => reader.push(chunk));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > 60) stderrTail.shift();
      // agy 未登录时会先打印这两行、**同时拉起系统浏览器**打开 Google OAuth，
      // 然后死等 60s 授权。后台额度探测必须立刻收手：否则 /usage 每轮都要
      // 等满超时，界面轮询还会把「弹一次登录页」变成周期性骚扰
      // （2026-11-12 实测：登录态失效时 agy -p /usage 会 xdg-open 授权 URL）。
      if (!authRequired && AUTH_REQUIRED_OUTPUT_RE.test(line)) {
        authRequired = true;
        log.warn('engine.antigravity', 'headless aborted: CLI requires sign-in (skip 60s browser wait)', { pid: child.pid });
        killEngineTree(child, { group: process.platform !== 'win32' });
      }
    }
  });
  child.on('error', (error) => {
    if (childPid) unregisterDarwinManagedChild(childPid);
    if (settled) return;
    settled = true;
    rejectResult(new Error(`Antigravity headless spawn failed: ${error.message}`));
  });
  child.on('exit', () => {
    if (childPid) unregisterDarwinManagedChild(childPid);
  });
  child.on('close', (code) => {
    if (childPid) unregisterDarwinManagedChild(childPid);
    if (settled) return;
    settled = true;
    if (resultFrame) {
      resolveResult(resultFrame);
      return;
    }
    if (authRequired) {
      // 结构化错误交给 parseAntigravityUsage 分类成 auth-required。
      resolveResult({ status: 'ERROR', response: '', error: 'authentication required' });
      return;
    }
    rejectResult(new Error(`Antigravity headless exited without result (code=${String(code)}): ${stderrTail.slice(-8).join('\n')}`));
  });

  return {
    pid: child.pid,
    result,
    async cancel() {
      killEngineTree(child, { group: process.platform !== 'win32' });
      await awaitEngineTreeExit(child);
    },
  };
}

/**
 * 查询 Antigravity 账户额度；若已知 CLI 版本 >= 1.5.22 则走专用只读子命令 `agy usage`，
 * 否则兼容旧版 `agy -p /usage`。
 */
export function runAntigravityUsageProbe(
  options: Omit<AntigravityHeadlessOptions, 'prompt' | 'subcommand' | 'printTimeout'>,
): AntigravityHeadlessController {
  const version = cachedAntigravityVersion(options.cliPath);
  const useUsageSubcommand = Boolean(version && antigravityVersionAtLeast(version, '1.5.22'));
  return runAntigravityHeadless({
    ...options,
    prompt: '/usage',
    printTimeout: '15s',
    ...(useUsageSubcommand ? { subcommand: 'usage' as const } : {}),
  });
}
