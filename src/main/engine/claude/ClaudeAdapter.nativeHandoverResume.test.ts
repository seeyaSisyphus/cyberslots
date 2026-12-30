import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => testState.dir } }));

import type { AppSettings, EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import {
  MemoryChildProcess,
  createFakeClaudeSession,
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
  type FakeClaudeSession,
  type Json,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { encodeClaudeTranscript, writeClaudeTranscript, claudeProjectSlug } from '../codec/claudeCodec';
import { mcpInjectedToolHint } from '../mcpToolHints';
import { mergeSystemPrompt } from '../systemPromptSeed';
import type { SessionManager } from '../SessionManager';
import { classifyTurnError } from '../turnRetry';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { resolveClaudeCliWithOptions } from './resolveClaude';

const dirs: string[] = [];
const managers: SessionManager[] = [];
const adapters: ClaudeAdapter[] = [];
const fakeSessions: FakeClaudeSession[] = [];
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousPath = process.env.PATH;
const previousPathKey = process.env.Path;

beforeEach(() => {
  // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），适配器侧会实解析，
  // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-claude-native-handover-')));
  dirs.push(dir);
  testState.dir = dir;
  mkdirSync(join(dir, 'logs'), { recursive: true });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const session of fakeSessions.splice(0)) await session.dispose();
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  for (const manager of managers.splice(0)) await manager.disposeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  if (previousPathKey === undefined) delete process.env.Path;
  else process.env.Path = previousPathKey;
});

function tempDir(): string {
  return testState.dir;
}

function handoverMessages(): UnifiedMessage[] {
  return [
    { kind: 'user', id: 'u1', turnId: 1, text: '交接暗号是「紫色扳手-731」，请记住。', createdAt: 1 },
    { kind: 'text', id: 'a1', turnId: 1, text: '已记住：紫色扳手-731。', streaming: false, createdAt: 2 },
    { kind: 'user', id: 'u2', turnId: 2, text: '第二段历史：构建命令是 npm run build。', createdAt: 3 },
    { kind: 'text', id: 'a2', turnId: 2, text: '收到，后续会使用 npm run build。', streaming: false, createdAt: 4 },
  ];
}

function initFrame(sessionId: string): Json {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: testState.dir,
    model: 'claude-sonnet-4-5',
    tools: [],
    capabilities: [],
    slash_commands: [],
    skills: [],
  };
}

function resultFrame(sessionId: string): Json {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    duration_ms: 1,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${description}`);
}

interface ManagedClaudeHarness {
  sm: SessionManager;
  meta: SessionMeta;
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  adapterEvents: EngineEvent[];
  processes: MemoryChildProcess[];
  spawnCalls: Array<{ command: string; args: string[]; shell: boolean }>;
}

function createManagedClaude(
  overrides: Partial<ClaudeAdapterOptions> = {},
  settingsPatch?: Partial<AppSettings>,
): ManagedClaudeHarness {
  const { sm } = createTestSessionManager(testState.dir, settingsPatch);
  managers.push(sm);
  const meta = makeTestSessionMeta('native-handover', 'claude', {
    cwd: testState.dir,
    chatMode: 'chat',
    modelId: 'sonnet',
    engineSessionId: 'expected-resume-id',
    contextWindow: 1_000_000,
    chained: true,
  });
  const seam = sessionManagerSeam(sm);
  seam.sessions.set(meta.id, createTestLiveSession(meta));
  for (const message of handoverMessages()) seam.messageStore.append(meta.id, message);
  const events: EngineEvent[] = [];
  const adapterEvents: EngineEvent[] = [];
  sm.subscribe(meta.id, (event) => events.push(event));
  const processes: MemoryChildProcess[] = [];
  const spawnCalls: Array<{ command: string; args: string[]; shell: boolean }> = [];
  const adapter = new ClaudeAdapter(
    {
      cwd: testState.dir,
      cliEntry: 'fake-claude',
      resumeSessionId: 'expected-resume-id',
      quietResumeFallback: false,
      turnTimeoutMin: 0,
      ...overrides,
      createProcess: (opts) => {
        spawnCalls.push({ command: opts.command, args: opts.args, shell: opts.shell });
        const proc = new MemoryChildProcess(opts.command, opts.args);
        processes.push(proc);
        proc.stdin.on('data', (chunk: string) => {
          for (const line of chunk.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const message = JSON.parse(line) as Json;
            if (message.type === 'control_request' && typeof message.request_id === 'string') {
              proc.pushStdoutJson({
                type: 'control_response',
                response: { subtype: 'success', request_id: message.request_id, response: {} },
              });
            }
          }
        });
        return proc;
      },
    },
    (event) => {
      adapterEvents.push(event);
      seam.adapterEventSink(meta.id, 0)(event);
    },
  );
  adapters.push(adapter);
  seam.sessions.get(meta.id)!.adapter = adapter;
  return { sm, meta, adapter, events, adapterEvents, processes, spawnCalls };
}

function textOfUserRequest(request: Json): string {
  const message = request.message;
  if (!message || typeof message !== 'object' || !('content' in message)) return '';
  const content = message.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) => {
      if (!block || typeof block !== 'object' || !('text' in block)) return '';
      return typeof block.text === 'string' ? block.text : '';
    })
    .join('\n');
}

describe('原生交接：PATH 直启与真实 argv/transcript', () => {
  it('多段 systemPrompt 与 resume 完整到达真实子进程，init 保持 synthId 且首轮读到合成历史', async () => {
    const root = tempDir();
    const home = join(root, 'home');
    const cwd = join(root, 'work dir');
    const bin = join(root, 'bin');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(bin, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const synthId = '8b4d52f0-6a3e-4f1c-a252-native01'.replace('native01', '111111');
    const encoded = encodeClaudeTranscript(handoverMessages(), {
      sessionId: synthId,
      cwd,
      model: 'sonnet',
      version: '2.1.999',
      now: 100,
    });
    const projectRoot = join(home, '.claude', 'projects', claudeProjectSlug(cwd));
    const transcript = writeClaudeTranscript(projectRoot, synthId, encoded.jsonl);
    expect(encoded.stats.turns).toBe(2);

    const isWin = process.platform === 'win32';
    const report = join(root, 'child-report.json');
    const fakeScriptBody = `const { readFileSync, writeFileSync } = require('node:fs');
const reportPath = ${JSON.stringify(report)};
const transcriptPath = ${JSON.stringify(transcript)};
let buffered = '';
let answered = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  const lines = buffered.split(/\\r?\\n/);
  buffered = lines.pop() || '';
  for (const line of lines) {
    if (!line) continue;
    const frame = JSON.parse(line);
    if (frame.type === 'control_request') {
      process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } }) + '\\n');
      continue;
    }
    if (frame.type !== 'user' || answered) continue;
    answered = true;
    const resumeIndex = process.argv.indexOf('--resume');
    const promptIndex = process.argv.indexOf('--append-system-prompt');
    const resumeId = resumeIndex >= 0 ? process.argv[resumeIndex + 1] : '';
    writeFileSync(reportPath, JSON.stringify({
      argv: process.argv.slice(2),
      systemPrompt: promptIndex >= 0 ? process.argv[promptIndex + 1] : '',
      resumeId,
      transcript: readFileSync(transcriptPath, 'utf8'),
      firstUser: frame,
    }));
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: resumeId, cwd: process.cwd(), model: 'claude-sonnet-4-5', tools: [], capabilities: [], slash_commands: [], skills: [] }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: resumeId, duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
  }
});
`;
    const posixExecutable = join(bin, 'ccode');
    const winScript = join(bin, 'node_modules', 'fake-claude', 'ccode.cjs');
    const winShim = join(bin, 'ccode.cmd');
    if (isWin) {
      mkdirSync(dirname(winScript), { recursive: true });
      writeFileSync(winScript, fakeScriptBody);
      writeFileSync(winShim, '@echo off\r\n"%~dp0\\node_modules\\fake-claude\\ccode.cjs" %*\r\n');
    } else {
      writeFileSync(posixExecutable, `#!/usr/bin/env node\n${fakeScriptBody}`);
      chmodSync(posixExecutable, 0o755);
    }
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
    process.env.Path = process.env.PATH;
    const systemPrompt = mergeSystemPrompt('用户自定义系统提示', mcpInjectedToolHint({ browser: true, computer: true, agents: true }))!;
    expect(systemPrompt).toContain('\n\n');
    const pathSpec = resolveClaudeCliWithOptions(
      ['--append-system-prompt', systemPrompt, '--resume', synthId],
      'ccode',
      {
        env: { PATH: bin, ...(isWin ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}) },
        platform: process.platform,
      },
    );
    expect(pathSpec.shell).toBe(false);
    if (isWin) {
      expect(pathSpec.command).toBe(process.execPath);
      expect(pathSpec.args[0]).toBe(winScript);
    } else {
      expect(pathSpec.command).toBe(posixExecutable);
    }

    const events: EngineEvent[] = [];
    const engineInitIds: string[] = [];
    let engineStdoutBuffer = '';
    const spawnCalls: Array<{ command: string; args: string[]; shell: boolean }> = [];
    const adapter = new ClaudeAdapter(
      {
        cwd,
        cliEntry: 'ccode',
        resumeSessionId: synthId,
        quietResumeFallback: false,
        systemPrompt,
        extraDirs: [join(root, 'extra root')],
        turnTimeoutMin: 0,
        createProcess: (opts) => {
          spawnCalls.push({ command: opts.command, args: opts.args, shell: opts.shell });
          const child = spawn(opts.command, opts.args, {
            cwd: opts.cwd,
            env: opts.env,
            shell: opts.shell,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          }) as ChildProcessWithoutNullStreams;
          child.stdout.on('data', (chunk: Buffer | string) => {
            engineStdoutBuffer += String(chunk);
            const lines = engineStdoutBuffer.split(/\r?\n/);
            engineStdoutBuffer = lines.pop() ?? '';
            for (const line of lines) {
              if (!line) continue;
              const frame = JSON.parse(line) as { type?: string; subtype?: string; session_id?: unknown };
              if (frame.type === 'system' && frame.subtype === 'init' && typeof frame.session_id === 'string') {
                engineInitIds.push(frame.session_id);
              }
            }
          });
          return child;
        },
      },
      (event) => events.push(event),
    );
    adapters.push(adapter);
    await adapter.start();
    await adapter.prompt('请复述交接暗号和构建命令');
    await waitFor(() => readFileSyncSafe(report) !== undefined, 'real child report');

    const childReport = JSON.parse(readFileSync(report, 'utf8')) as {
      argv: string[];
      systemPrompt: string;
      resumeId: string;
      transcript: string;
      firstUser: Json;
    };
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.shell).toBe(false);
    expect(spawnCalls[0]!.command).toBe(isWin ? process.execPath : posixExecutable);
    if (isWin) expect(spawnCalls[0]!.args[0]).toBe(winScript);
    expect(childReport.resumeId).toBe(synthId);
    expect(childReport.systemPrompt).toBe(systemPrompt);
    expect(childReport.argv).toContain('--add-dir');
    expect(childReport.argv).toContain(join(root, 'extra root'));
    expect(childReport.transcript).toContain('紫色扳手-731');
    expect(childReport.transcript).toContain('npm run build');
    expect(textOfUserRequest(childReport.firstUser)).toContain('请复述交接暗号和构建命令');
    expect(engineInitIds[0]).toBe(synthId);
    expect(events.some((event) => event.type === 'session.meta' && event.patch.engineSessionId !== undefined && event.patch.engineSessionId !== synthId)).toBe(false);
    expect(events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(false);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.some((event) => event.type === 'turn.ended' && event.stopReason === 'end_turn')).toBe(true);
  });
});

function readFileSyncSafe(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

describe('resume session_id 错配兜底', () => {
  it('prompt 首帧错配：杀旧进程、补种完整历史、显式不可重试错误，下次新 session 携带种子', async () => {
    const h = createManagedClaude();
    const firstTurn = h.sm.prompt(h.meta.id, '原生交接后的首个问题');
    await waitFor(() => h.processes.length === 1 && h.processes[0]!.stdinJson<Json>().some((request) => request.type === 'user'), 'first prompt');
    const stale = h.processes[0]!;
    stale.pushStdoutJson(initFrame('engine-created-empty-id'));
    await firstTurn;
    await waitFor(() => Boolean(h.meta.contextSeed), 'history seed after mismatch');

    expect(stale.killed).toBe(true);
    expect(h.meta.engineSessionId).toBeTruthy();
    expect(h.meta.engineSessionId).not.toBe('expected-resume-id');
    expect(h.meta.engineSessionId).not.toBe('engine-created-empty-id');
    expect(h.meta.contextSeed).toContain('紫色扳手-731');
    expect(h.meta.contextSeed).toContain('第二段历史：构建命令是 npm run build');
    expect(h.meta.contextSeed).toContain('已记住：紫色扳手-731');
    const mismatchMeta = h.adapterEvents.find(
      (event): event is Extract<EngineEvent, { type: 'session.meta' }> =>
        event.type === 'session.meta' && event.patch.resumeDowngraded === true,
    );
    expect(mismatchMeta?.patch.engineSessionId).toBe(h.meta.engineSessionId);
    expect(h.events.some((event) => event.type === 'session.meta' && event.patch.engineSessionId === h.meta.engineSessionId)).toBe(true);
    const error = h.events.find((event): event is Extract<EngineEvent, { type: 'error' }> => event.type === 'error');
    expect(error?.code).toBe('resume-session-mismatch');
    expect(error?.transient).toBe(false);
    expect(classifyTurnError('engine', error?.message ?? '', { code: error?.code, transient: error?.transient }).retryable).toBe(false);
    expect(h.events.some((event) => event.type === 'turn.ended' && event.stopReason === 'error')).toBe(true);
    expect(h.meta.status).toBe('idle');

    const nextSessionId = h.meta.engineSessionId!;
    const nextTurn = h.sm.prompt(h.meta.id, '错配后的再次发送');
    await waitFor(() => h.processes.length === 2, 'clean respawn');
    const clean = h.processes[1]!;
    expect(h.spawnCalls[1]!.args).toContain('--session-id');
    expect(h.spawnCalls[1]!.args).toContain(nextSessionId);
    expect(h.spawnCalls[1]!.args).not.toContain('--resume');
    const nextUser = clean.stdinJson<Json>().find((request) => request.type === 'user');
    expect(textOfUserRequest(nextUser ?? {})).toContain('紫色扳手-731');
    expect(textOfUserRequest(nextUser ?? {})).toContain('第二段历史：构建命令是 npm run build');
    expect(textOfUserRequest(nextUser ?? {})).toContain('错配后的再次发送');
    clean.pushStdoutJson(initFrame(nextSessionId));
    clean.pushStdoutJson(resultFrame(nextSessionId));
    await nextTurn;
    expect(h.events.filter((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toHaveLength(1);
  });

  it('/effort 预同步首帧错配：用户正文绝不写入错配 stdin，同样降级并终止旧进程', async () => {
    const session = createFakeClaudeSession({
      resumeSessionId: 'expected-resume-id',
      quietResumeFallback: false,
      effort: 'low',
    });
    fakeSessions.push(session);
    await session.start();
    const turn = session.adapter.prompt('绝不能发往空会话', undefined, 'high');
    await waitFor(() => session.process()?.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('/effort high')) ?? false, 'effort pre-sync');
    const stale = session.process()!;
    stale.pushStdoutJson(initFrame('engine-created-empty-id'));
    await turn;

    expect(stale.killed).toBe(true);
    expect(stale.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('绝不能发往空会话'))).toBe(false);
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(true);
    expect(session.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch' && event.transient === false)).toBe(true);
  });

  it('P1-1: /effort 预同步错配经 SessionManager 走完完整错误回合、保留种子、不自动重试且下次发送成功', async () => {
    const h = createManagedClaude(
      { effort: 'low' },
      { errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 } },
    );
    const firstTurn = h.sm.prompt(h.meta.id, '绝不能写进错配 stdin', undefined, 'xhigh');
    await waitFor(
      () =>
        h.processes.length === 1 &&
        h.processes[0]!.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('/effort xhigh')),
      '/effort xhigh pre-sync',
    );
    const stale = h.processes[0]!;
    stale.pushStdoutJson(initFrame('engine-created-empty-id'));
    await firstTurn;
    await waitFor(() => Boolean(h.meta.contextSeed), 'context seed preserved after effort mismatch');
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    expect(stale.killed).toBe(true);
    expect(stale.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('绝不能写进错配 stdin'))).toBe(false);
    expect(stale.stdinJson<Json>().some((request) => request.type === 'control_request' && (request.request as Json | undefined)?.subtype === 'interrupt')).toBe(false);
    expect(h.meta.status).toBe('idle');
    expect(h.meta.contextSeed).toContain('紫色扳手-731');
    expect(h.events.some((event) => event.type === 'turn.retry.scheduled')).toBe(false);
    expect(h.processes).toHaveLength(1);

    const startedIdx = h.adapterEvents.findIndex((event) => event.type === 'turn.started');
    const started = h.adapterEvents[startedIdx] as Extract<EngineEvent, { type: 'turn.started' }> | undefined;
    const errIdx = h.adapterEvents.findIndex((event) => event.type === 'error' && event.code === 'resume-session-mismatch');
    const errEvent = h.adapterEvents[errIdx] as Extract<EngineEvent, { type: 'error' }> | undefined;
    const endedIdx = h.adapterEvents.findIndex((event) => event.type === 'turn.ended' && event.stopReason === 'error');
    const ended = h.adapterEvents[endedIdx] as Extract<EngineEvent, { type: 'turn.ended' }> | undefined;
    expect(startedIdx).toBeGreaterThanOrEqual(0);
    expect(errIdx).toBeGreaterThan(startedIdx);
    expect(endedIdx).toBeGreaterThan(errIdx);
    expect(errEvent?.turnId).toBe(started?.turnId);
    expect(ended?.turnId).toBe(started?.turnId);

    const nextSessionId = h.meta.engineSessionId!;
    const nextTurn = h.sm.prompt(h.meta.id, 'effort 错配后的恢复提问', undefined, 'xhigh');
    await waitFor(() => h.processes.length === 2, 'clean respawn after effort mismatch');
    const clean = h.processes[1]!;
    expect(h.spawnCalls[1]!.args).toContain('--session-id');
    expect(h.spawnCalls[1]!.args).toContain(nextSessionId);
    expect(h.spawnCalls[1]!.args).not.toContain('--resume');
    let cleanAckedEffort = false;
    await waitFor(() => {
      if (!cleanAckedEffort && clean.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('/effort xhigh'))) {
        cleanAckedEffort = true;
        clean.pushStdoutJson(initFrame(nextSessionId));
        clean.pushStdoutJson(resultFrame(nextSessionId));
      }
      return clean.stdinJson<Json>().some((request) => request.type === 'user' && textOfUserRequest(request).includes('effort 错配后的恢复提问'));
    }, 'clean prompt with history seed');
    const userPrompt = clean.stdinJson<Json>().find((request) => request.type === 'user' && textOfUserRequest(request).includes('effort 错配后的恢复提问'));
    expect(textOfUserRequest(userPrompt ?? {})).toContain('紫色扳手-731');
    if (!cleanAckedEffort) clean.pushStdoutJson(initFrame(nextSessionId));
    clean.pushStdoutJson({ type: 'assistant', session_id: nextSessionId, message: { content: [{ type: 'text', text: 'RECOVERY_OK' }] } });
    clean.pushStdoutJson(resultFrame(nextSessionId));
    await nextTurn;
    expect(h.meta.status).toBe('idle');
    expect(h.events.some((event) => event.type === 'turn.ended' && event.stopReason === 'end_turn')).toBe(true);
  });

  it('P1-1: restartForPendingAgents 置 starting 后若 /effort 错配，仍回落到 idle', async () => {
    const h = createManagedClaude({ effort: 'low' });
    await h.adapter.start();
    await waitFor(() => h.processes.length === 1, 'initial spawn');
    h.processes[0]!.pushStdoutJson(initFrame('expected-resume-id'));
    await waitFor(() => h.meta.engineSessionId === 'expected-resume-id', 'connected initial child');

    h.adapter.setSubagentModels([
      { slug: 'explorer', description: 'Explore', prompt: 'Inspect', tools: ['Read'], model: 'opus' },
    ]);
    const mismatchTurn = h.sm.prompt(h.meta.id, '重启后的错配请求', undefined, 'xhigh');
    await waitFor(
      () =>
        h.processes.length === 2 &&
        h.processes[1]!.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('/effort xhigh')),
      'restarted child effort sync',
    );
    h.processes[1]!.pushStdoutJson(initFrame('wrong-after-agent-restart'));
    await mismatchTurn;

    expect(h.processes[1]!.killed).toBe(true);
    expect(h.meta.status).toBe('idle');
    expect(h.events.some((event) => event.type === 'turn.ended' && event.stopReason === 'error')).toBe(true);
    expect(h.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toBe(true);
  });

  it('P1-1: applyEffort / setGoal / sendInternalCommand 提前完成后立即清理 8s 定时器（不泄漏 staleInternalResults）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const session = createFakeClaudeSession({
        resumeSessionId: 'expected-id',
        quietResumeFallback: false,
        effort: 'low',
      });
      fakeSessions.push(session);
      await session.start();
      await session.push(initFrame('expected-id'));
      // `vi.getTimerCount()` 是**全进程**的假定时器计数：init 帧会顺带排上两枚与本用例无关的
      // 进程级单例去抖（compatAudit 推送节流 1.5s、claudeModelWindows 落盘去抖 0.5s）。单跑
      // 本用例时它们必然在场，串跑时又取决于前序用例是否已预热单例——Windows coverage lane
      // 因此读到 2（单跑可复现 3）而不是 1。先把这两枚去抖排空，计数才只反映本用例关心的
      // 8s 内部命令定时器（多一个都说明有重复副作用，少一个说明提前泄漏）。
      await vi.advanceTimersByTimeAsync(2_000);
      expect(vi.getTimerCount()).toBe(0);

      const flushToRequest = async (substr: string): Promise<void> => {
        for (let i = 0; i < 100; i += 1) {
          if (session.requests().some((request) => textOfUserRequest(request).includes(substr))) {
            await new Promise<void>((r) => setImmediate(r));
            return;
          }
          await new Promise<void>((r) => setImmediate(r));
        }
        throw new Error(`request not sent: ${substr}`);
      };

      // 与用例无关的进程级单例去抖（compatAudit 1.5s / claudeModelWindows 0.5s）随时可能在场，
      // 使 getTimerCount() 的绝对值在 CI 上不可判定。它们都 ≤1.5s，推进 1.6s 即可排空；
      // 8s 的内部命令定时器仍在，故「完成态计数归零」的泄漏判据不受影响。
      const flushShortDebounces = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(1_600);
      };

      const g1 = session.adapter.setGoal!('第一目标');
      await flushToRequest('/goal 第一目标');
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
      await session.push({
        type: 'active_goal',
        session_id: 'expected-id',
        value: { condition: '第一目标', iterations: 0 },
      });
      await session.push(resultFrame('expected-id'));
      await g1;
      await flushShortDebounces();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(3_000);

      const g2 = session.adapter.setGoal!('第二目标');
      await flushToRequest('/goal clear');
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
      await session.push(resultFrame('expected-id'));
      await flushToRequest('/goal 第二目标');
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(6_000);
      await session.push({
        type: 'active_goal',
        session_id: 'expected-id',
        value: { condition: '第二目标', iterations: 0 },
      });
      await session.push(resultFrame('expected-id'));
      await g2;
      await flushShortDebounces();
      expect(vi.getTimerCount()).toBe(0);

      const p1 = session.adapter.prompt('首轮文本', undefined, 'high');
      await flushToRequest('/effort high');
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
      await session.push(resultFrame('expected-id'));
      await flushToRequest('首轮文本');
      await flushShortDebounces();
      expect(vi.getTimerCount()).toBe(0);
      await session.push(resultFrame('expected-id'));
      await p1;
      await flushShortDebounces();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(9_000);
      expect(session.events.some((event) => event.type === 'system.notice' && event.text.includes('/goal'))).toBe(false);

      const p2 = session.adapter.prompt('定时器之后的正文');
      await flushToRequest('定时器之后的正文');
      await session.push({
        type: 'stream_event',
        session_id: 'expected-id',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'NO_STALE_LEAK' } },
      });
      await session.push(resultFrame('expected-id'));
      await p2;
      expect(
        session.events.some((event) => event.type === 'text.delta' && event.text === 'NO_STALE_LEAK'),
      ).toBe(true);
      expect(session.events.filter((event) => event.type === 'turn.ended' && event.stopReason === 'end_turn')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1-2: 错配不向旧进程写 interrupt，旧进程迟到 result/stderr/残片被忽略且不污染新进程 stdoutReader', async () => {
    const h = createManagedClaude();
    const firstTurn = h.sm.prompt(h.meta.id, '首轮问题');
    await waitFor(
      () => h.processes.length === 1 && h.processes[0]!.stdinJson<Json>().some((request) => request.type === 'user'),
      'first prompt sent',
    );
    const stale = h.processes[0]!;
    stale.pushStdoutJson(initFrame('stale-empty-id'));
    await firstTurn;

    expect(stale.stdinJson<Json>().some((request) => request.type === 'control_request' && (request.request as Json | undefined)?.subtype === 'interrupt')).toBe(false);

    stale.stdout.push('{"unclosed_fragment": ');
    stale.stdout.push('\n');
    stale.pushStdoutJson({
      ...resultFrame('stale-empty-id'),
      usage: { input_tokens: 9_999, output_tokens: 8_888 },
    });
    stale.pushStderr('No conversation found\n');
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(h.events.filter((event) => event.type === 'turn.ended')).toHaveLength(1);
    expect(h.events.some((event) => event.type === 'usage.update')).toBe(false);
    expect(h.adapter.takeBackgroundUsage()).toBeUndefined();

    const nextId = h.meta.engineSessionId!;
    const secondTurn = h.sm.prompt(h.meta.id, '新进程应干净解析');
    await waitFor(() => h.processes.length === 2, 'clean child spawned');
    const clean = h.processes[1]!;
    clean.pushStdoutJson(initFrame(nextId));
    clean.pushStdoutJson({
      type: 'stream_event',
      session_id: nextId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'CLEAN_STREAM' } },
    });
    clean.pushStdoutJson(resultFrame(nextId));
    await secondTurn;
    expect(h.events.some((event) => event.type === 'text.delta' && event.text === 'CLEAN_STREAM')).toBe(true);
    expect(h.events.some((event) => event.type === 'turn.ended' && event.stopReason === 'end_turn')).toBe(true);
  });

  it('P2-1: setGoal 错配立即回滚 un-acked goal 且不误报 CLI 版本，非 init 帧错配也集中拦截', async () => {
    const goalSession = createFakeClaudeSession({ resumeSessionId: 'expected-id', quietResumeFallback: false });
    fakeSessions.push(goalSession);
    await goalSession.start();
    const goalPromise = goalSession.adapter.setGoal!('目标不应停留 active');
    await waitFor(
      () => goalSession.process()?.stdinJson<Json>().some((request) => textOfUserRequest(request).includes('/goal 目标不应停留 active')) ?? false,
      '/goal written to stdin',
    );
    await goalSession.push(initFrame('wrong-goal-session-id'));
    await goalPromise;

    const goalUpdates = goalSession.events.filter(
      (event): event is Extract<EngineEvent, { type: 'goal.update' }> => event.type === 'goal.update',
    );
    expect(goalUpdates.at(-1)?.goal).toBeNull();
    expect(goalSession.events.some((event) => event.type === 'system.notice' && event.text.includes('/goal'))).toBe(false);
    expect(goalSession.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toBe(true);
    expect(goalSession.process()?.killed).toBe(true);

    const activeGoalMismatch = createFakeClaudeSession({ resumeSessionId: 'expected-id', quietResumeFallback: false });
    fakeSessions.push(activeGoalMismatch);
    await activeGoalMismatch.start();
    await activeGoalMismatch.push({
      type: 'active_goal',
      session_id: 'wrong-active-goal-id',
      value: { condition: '篡改目标', iterations: 1 },
    });
    expect(activeGoalMismatch.events.some((event) => event.type === 'goal.update' && event.goal?.objective === '篡改目标')).toBe(false);
    expect(activeGoalMismatch.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toBe(true);
    expect(activeGoalMismatch.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(true);

    const cmdLifecycleMismatch = createFakeClaudeSession({ resumeSessionId: 'expected-id', quietResumeFallback: false });
    fakeSessions.push(cmdLifecycleMismatch);
    await cmdLifecycleMismatch.start();
    await cmdLifecycleMismatch.push({
      type: 'command_lifecycle',
      session_id: 'wrong-cmd-id',
      command_uuid: 'cmd-1',
      state: 'started',
    });
    expect(cmdLifecycleMismatch.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toBe(true);
    expect(cmdLifecycleMismatch.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(true);
  });

  it('P2-2: quietResumeFallback 仅首次连接生效，后续重启再错配必须报错降级', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'initial-id', quietResumeFallback: true });
    fakeSessions.push(session);
    const firstTurn = session.adapter.prompt('首轮建立连接');
    await waitFor(
      () => Boolean(session.process()?.stdinJson<Json>().some((request) => request.type === 'user')),
      'first prompt on quiet fallback',
    );
    await session.push(initFrame('adopted-first-id'));
    await session.push(resultFrame('adopted-first-id'));
    await firstTurn;
    expect(session.events.some((event) => event.type === 'error')).toBe(false);

    const proc0 = session.process()!;
    proc0.emitExit(1);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    const secondTurn = session.adapter.prompt('后续重启遭遇错配');
    await waitFor(
      () =>
        session.spawnCalls.length === 2 &&
        session.process() !== proc0 &&
        Boolean(session.process()?.stdinJson<Json>().some((request) => request.type === 'user')),
      'respawned process 1',
    );
    await session.push(initFrame('second-wrong-id'));
    await secondTurn;

    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(true);
    expect(session.events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch' && event.transient === false)).toBe(true);
  });

  it('P2-3: send() 内同步触发错配时 prompt() 立即收尾不挂起', async () => {
    const events: EngineEvent[] = [];
    const processes: MemoryChildProcess[] = [];
    const adapter = new ClaudeAdapter(
      {
        cwd: testState.dir,
        cliEntry: 'fake-claude',
        resumeSessionId: 'expected-id',
        quietResumeFallback: false,
        turnTimeoutMin: 0,
        createProcess: (opts) => {
          const proc = new MemoryChildProcess(opts.command, opts.args);
          processes.push(proc);
          proc.stdin.on('data', (chunk: string) => {
            for (const line of chunk.split(/\r?\n/)) {
              if (!line.trim()) continue;
              const req = JSON.parse(line) as Json;
              if (req.type === 'control_request' && typeof req.request_id === 'string') {
                proc.pushStdoutJson({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: req.request_id, response: {} },
                });
              } else if (req.type === 'user') {
                proc.pushStdoutJson(initFrame('sync-wrong-id'));
              }
            }
          });
          return proc;
        },
      },
      (event) => events.push(event),
    );
    adapters.push(adapter);

    await Promise.race([
      adapter.prompt('同步错配消息'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('prompt hung on synchronous mismatch')), 1_000)),
    ]);

    expect(processes[0]!.killed).toBe(true);
    expect(events.some((event) => event.type === 'turn.started')).toBe(true);
    expect(events.some((event) => event.type === 'error' && event.code === 'resume-session-mismatch')).toBe(true);
    expect(events.some((event) => event.type === 'turn.ended' && event.stopReason === 'error')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'session.status', status: 'idle' });
  });
});

describe('resume 身份校验负例：不得误判', () => {
  async function expectNoDowngrade(session: FakeClaudeSession, frame: Json): Promise<void> {
    fakeSessions.push(session);
    await session.start();
    await session.push(frame);
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(false);
    expect(session.events.some((event) => event.type === 'error')).toBe(false);
    expect(session.process()?.killed).toBe(false);
  }

  it('正常匹配 init.session_id', async () => {
    await expectNoDowngrade(
      createFakeClaudeSession({ resumeSessionId: 'expected-id', quietResumeFallback: false }),
      initFrame('expected-id'),
    );
  });

  it('quietResumeFallback 空会话错配静默采纳', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'stale-id', quietResumeFallback: true });
    await expectNoDowngrade(session, initFrame('engine-new-id'));
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.engineSessionId === 'engine-new-id')).toBe(true);
  });

  it('--fork-session 子 ID 正常接管', async () => {
    const session = createFakeClaudeSession({ forkFromSessionId: 'parent-id', quietResumeFallback: false });
    await expectNoDowngrade(session, initFrame('child-id'));
    expect(session.spawnCalls[0]!.args).toEqual(expect.arrayContaining(['--resume', 'parent-id', '--fork-session']));
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.engineSessionId === 'child-id')).toBe(true);
  });

  it('全新会话采纳引擎 ID', async () => {
    await expectNoDowngrade(createFakeClaudeSession({ quietResumeFallback: false }), initFrame('fresh-engine-id'));
  });

  it('conversation_reset 后收到新 ID', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'old-id', quietResumeFallback: false });
    fakeSessions.push(session);
    await session.start();
    await session.push({ type: 'conversation_reset', new_conversation_id: 'conversation-not-session-id', trigger: 'clear' });
    await session.push(initFrame('new-id-after-reset'));
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.resumeDowngraded === true)).toBe(false);
    expect(session.events.some((event) => event.type === 'error')).toBe(false);
    expect(session.events.some((event) => event.type === 'session.meta' && event.patch.engineSessionId === 'new-id-after-reset')).toBe(true);
  });
});
