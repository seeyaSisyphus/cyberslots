import { spawn } from 'node:child_process';

import type { UsageInfo } from '@shared/types';

import { log } from '../../log/logger';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';
import { createStdioLineReader } from '../stdioLines';
import { bucketsToBreakdown, usageFromBreakdown } from '../turnUsage';
import { isRecord, num, str } from './antigravityProtocol';
import { resolveAntigravityCli } from './resolveAntigravity';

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

function stepUsage(raw: unknown): UsageInfo | undefined {
  if (!isRecord(raw)) return undefined;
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

export function runAntigravityHeadless(options: AntigravityHeadlessOptions): AntigravityHeadlessController {
  const args = ['-p', options.prompt, '--output-format', 'stream-json', '--print-timeout', options.printTimeout ?? '30m', ...(options.extraArgs ?? [])];
  if (options.conversationId) args.push('--conversation', options.conversationId);
  if (options.modelId) args.push('--model', options.modelId);
  if (options.effort && /^claude/i.test(options.modelId ?? '') && !/thinking/i.test(options.modelId ?? '')) {
    args.push('--effort', options.effort);
  }
  if (options.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
  const spec = resolveAntigravityCli(args, options.cliPath);
  const child = spawn(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    shell: spec.shell === true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stderrTail: string[] = [];
  let resultFrame: AntigravityHeadlessResult | undefined;
  let settled = false;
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
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(text) as Record<string, unknown>;
      } catch {
        log.warn('engine.antigravity', 'malformed headless JSON line dropped', { chars: text.length });
        return;
      }
      const event = str(frame.event);
      if (event === 'init') {
        const init = isRecord(frame.init) ? frame.init : {};
        options.onInit?.(str(init.conversation_id) ?? str(frame.conversation_id), frame);
        return;
      }
      if (event === 'step_update') {
        const step = isRecord(frame.step_update) ? frame.step_update : {};
        options.onStep?.({
          conversationId: str(step.conversation_id),
          index: num(step.step_index) ?? -1,
          state: str(step.state) ?? '',
          type: str(step.step_type) ?? '',
          ...(str(step.text_delta) ? { textDelta: str(step.text_delta) } : {}),
          ...(str(step.tool_name) ? { toolName: str(step.tool_name) } : {}),
          ...(isRecord(step.tool_info) ? { toolInfo: step.tool_info } : {}),
          ...(isRecord(step.subagent_info) ? { subagentInfo: step.subagent_info } : {}),
          ...(stepUsage(step.usage) ? { usage: stepUsage(step.usage) } : {}),
          raw: step,
        });
        return;
      }
      if (event === 'command_result') return;
      if (event === 'result') {
        const raw = isRecord(frame.result) ? frame.result : {};
        resultFrame = {
          ...(str(raw.conversation_id) ? { conversationId: str(raw.conversation_id) } : {}),
          status: str(raw.status) ?? 'ERROR',
          response: str(raw.response) ?? '',
          ...(str(raw.error) ? { error: str(raw.error) } : {}),
          ...(num(raw.duration_seconds) !== undefined ? { durationSeconds: num(raw.duration_seconds) } : {}),
          ...(isRecord(raw.command) && str(raw.command.name) ? {
            command: { name: str(raw.command.name)!, ...(isRecord(raw.command.data) ? { data: raw.command.data } : {}) },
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
    }
  });
  child.on('error', (error) => {
    if (settled) return;
    settled = true;
    rejectResult(new Error(`Antigravity headless spawn failed: ${error.message}`));
  });
  child.on('close', (code) => {
    if (settled) return;
    settled = true;
    if (resultFrame) {
      resolveResult(resultFrame);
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
