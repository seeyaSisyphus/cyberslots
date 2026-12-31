import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CustomAcpProfileStore, type SafeStoragePort } from '../../config/customAcpProfileStore';
import { log } from '../../log/logger';
import { ACP_CUSTOM_WIRE_DECODER } from './acpWireDecoder';
import { CustomAcpAdapter } from './CustomAcpAdapter';
import { probeCustomAcpProfile } from './probeCustomAcp';

function createMockSafeStorage(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('bad ciphertext');
      return s.slice(4);
    },
  };
}

/**
 * 写入一个真实可执行的 Node mock ACP v1 CLI 脚本：
 * 通过环境变量 `MOCK_ACP_MODE` 控制各类协议行为（正常流式 / 权限审批 / 取消 / 恢复失败 / 鉴权报错 / 版本不匹配 / 噪声明文）。
 */
function writeMockAcpCli(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-cli.mjs');
  const script = `
import readline from 'node:readline';

const mode = process.env.MOCK_ACP_MODE || 'standard';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSess = 1;
let turnCounter = 0;
let pendingPrompt = null;
let permSeq = 1;
const permResolvers = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

if (mode === 'banner-noise') {
  process.stdout.write('MockCLI v0.1 warming up... (non-JSON stdout banner)\\n');
}

if (mode === 'auth-error') {
  process.stderr.write('Auth failed for token=' + (process.env.MOCK_SECRET_TOKEN || 'none') + '\\n');
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  // 响应客户端回传的 permission 结果
  if (msg.id !== undefined && !msg.method && permResolvers.has(String(msg.id))) {
    const resolve = permResolvers.get(String(msg.id));
    permResolvers.delete(String(msg.id));
    resolve(msg.result);
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    if (mode === 'bad-version') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: 99, agentInfo: { name: 'FutureCLI', version: '9.0' } } });
      return;
    }
    const loadSession = mode === 'load-ok' || mode === 'load-partial-fail';
    const imageCap = mode === 'image-cap';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'MockAcpCLI', version: '1.2.3' },
        agentCapabilities: {
          loadSession,
          promptCapabilities: { image: imageCap },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    if (mode === 'auth-error') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'Authentication required (secret=' + (process.env.MOCK_SECRET_TOKEN || '') + ')' },
      });
      return;
    }
    const sid = 'mock-sess-' + (nextSess++);
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }

  if (method === 'session/load') {
    const sid = params?.sessionId || 'loaded-sess';
    if (mode === 'load-partial-fail') {
      // 模拟降级前吐出部分回放内容再报错（验证 P1-4 竞态定时器清理）
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAY_NOISE' } },
        },
      });
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: 'Session not found' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_HISTORY' } },
      },
    });
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }

  if (method === 'session/cancel') {
    if (pendingPrompt) {
      const p = pendingPrompt;
      pendingPrompt = null;
      // 模拟取消后的尾帧（应被 post-cancel 抑制）
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE_AFTER_CANCEL' } },
        },
      });
      send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    turnCounter += 1;
    const sid = params?.sessionId || 'mock-sess-1';
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const textJoined = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
    const hasImageBlock = blocks.some((b) => b.type === 'image');

    if (mode === 'cancel-turn' && turnCounter === 1) {
      pendingPrompt = { id, sessionId: sid };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STARTED_TURN_1' } },
        },
      });
      return;
    }

    if (mode === 'perm-allow-once' || mode === 'perm-allow-always' || mode === 'perm-readonly') {
      const reqId = 'perm-req-' + (permSeq++);
      const options =
        mode === 'perm-allow-once'
          ? [
              { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
            ]
          : [
              { optionId: 'opt-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
            ];
      const outcomePromise = new Promise((resolve) => {
        permResolvers.set(reqId, resolve);
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-perm-1', title: 'Run shell command', kind: 'execute' },
          options,
        },
      });
      const res = await outcomePromise;
      const summary = JSON.stringify(res?.outcome ?? {});
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM_RESULT:' + summary } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    // 标准流式：thinking + tool_call(new file diff & rawOutput) + agent_message_chunk
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-step-' + turnCounter } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-' + turnCounter,
          title: 'Write hello.txt',
          kind: 'edit',
          status: 'in_progress',
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-' + turnCounter,
          status: 'completed',
          content: [{ type: 'diff', path: 'hello.txt', oldText: '', newText: 'hello world' }],
          rawOutput: { output: 'wrote 11 bytes' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'ECHO[' + turnCounter + '|img=' + hasImageBlock + ']:' + textJoined,
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('Custom ACP v1 适配栈（纯解码器 + 探针 + 真实子进程 E2E）', () => {
  let rootDir: string;
  let mockScript: string;
  let store: CustomAcpProfileStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cyberslots-acp-e2e-'));
    mockScript = writeMockAcpCli(rootDir);
    store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(),
    });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  async function registerProfile(
    label: string,
    mode: string,
    extra?: { envPatch?: Record<string, string>; systemPrompt?: string },
  ): Promise<string> {
    const snap = await store.upsert({
      label,
      command: process.execPath,
      args: [mockScript],
      envPatch: { set: { MOCK_ACP_MODE: mode, ...(extra?.envPatch ?? {}) } },
      systemPrompt: extra?.systemPrompt,
      enabled: true,
    });
    return snap.profiles[snap.profiles.length - 1]!.id;
  }

  it('纯解码器 ACP_CUSTOM_WIRE_DECODER：解码文本/思考/diff（含新建与删除）/rawOutput 并显式上报未知帧', () => {
    const res1 = ACP_CUSTOM_WIRE_DECODER(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-del',
            status: 'completed',
            content: [{ type: 'diff', path: 'old.ts', oldText: 'bye', newText: '' }],
            rawOutput: 'deleted ok',
          },
        },
      },
      {},
    );
    expect(res1.issues).toEqual([]);
    expect(res1.intents).toHaveLength(1);
    const frame = res1.intents[0]!;
    expect(frame.kind).toBe('tool.upsert');

    const resUnknown = ACP_CUSTOM_WIRE_DECODER(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'vendor_custom_event', foo: 1 } },
      },
      {},
    );
    expect(resUnknown.issues.length).toBeGreaterThan(0);
    expect(resUnknown.issues[0]?.kind).toBe('unknown');
  });

  it('双模式探针：handshake / session / -32000 鉴权脱敏 / 协议版本不兼容', async () => {
    const okId = await registerProfile('ProbeOk', 'standard');
    const hs = await probeCustomAcpProfile(okId, 'handshake', { store, cwd: rootDir });
    expect(hs.status).toBe('initialized');
    expect(hs.protocolVersion).toBe(1);
    expect(hs.agentName).toBe('MockAcpCLI');

    const sess = await probeCustomAcpProfile(okId, 'session', { store, cwd: rootDir });
    expect(sess.status).toBe('session-ready');

    const authId = await registerProfile('ProbeAuth', 'auth-error', {
      envPatch: { MOCK_SECRET_TOKEN: 'SECRET-TOKEN-XYZZY-99' },
    });
    const authRes = await probeCustomAcpProfile(authId, 'session', { store, cwd: rootDir });
    expect(authRes.status).toBe('auth-required');
    expect(authRes.error ?? '').not.toContain('SECRET-TOKEN-XYZZY-99');
    expect(authRes.stderrSummary ?? '').not.toContain('SECRET-TOKEN-XYZZY-99');

    const badVerId = await registerProfile('ProbeBadVer', 'bad-version');
    const badVer = await probeCustomAcpProfile(badVerId, 'handshake', { store, cwd: rootDir });
    expect(badVer.status).toBe('unsupported');
  }, 60_000);

  it('真实子进程 E2E：忽略非 JSON stdout 噪声明文、多轮流式、工具卡 diff/rawOutput 与首轮 systemPrompt', async () => {
    const profileId = await registerProfile('BannerStream', 'banner-noise', {
      systemPrompt: '[SYS_RULES]',
    });
    const events: EngineEvent[] = [];
    const adapter = new CustomAcpAdapter(
      {
        profileId,
        cwd: rootDir,
        store,
        permissionMode: 'default',
        replayQuietMs: { initialQuietMs: 20, activeQuietMs: 40, maxSettleMs: 80 },
      },
      (ev) => events.push(ev),
    );
    try {
      const { engineSessionId } = await adapter.start();
      expect(engineSessionId).toBe('mock-sess-1');

      await adapter.prompt('hello turn 1');
      const turn1Text = events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn1Text).toContain('[SYS_RULES]');
      expect(turn1Text).toContain('hello turn 1');
      expect(events.some((e) => e.type === 'thinking.delta' && e.text.includes('thinking-step-1'))).toBe(true);
      expect(events.some((e) => e.type === 'tool.upsert' && e.status === 'completed')).toBe(true);
      expect(events.some((e) => e.type === 'turn.ended')).toBe(true);

      // 第 2 轮复用活进程且不再重复注入 systemPrompt
      const beforeTurn2 = events.length;
      await adapter.prompt('hello turn 2');
      const turn2Text = events
        .slice(beforeTurn2)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn2Text).toContain('ECHO[2|img=false]:hello turn 2');
      expect(turn2Text).not.toContain('[SYS_RULES]');
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it('诚实权限两档：yolo 仅对 rawKind===allow_once 自动放行，allow_always 交用户确认；readOnly 强制否决', async () => {
    // 1) yolo + allow_once -> 自动放行，不弹 permission.request
    const onceId = await registerProfile('PermOnce', 'perm-allow-once');
    const onceEvents: EngineEvent[] = [];
    const onceAdapter = new CustomAcpAdapter(
      { profileId: onceId, cwd: rootDir, store, permissionMode: 'yolo' },
      (ev) => onceEvents.push(ev),
    );
    try {
      await onceAdapter.start();
      await onceAdapter.prompt('run tool');
      expect(onceEvents.some((e) => e.type === 'permission.request')).toBe(false);
      const txt = onceEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"optionId":"opt-once"');
    } finally {
      await onceAdapter.dispose();
    }

    // 2) yolo + 仅 allow_always -> 不得自动放行，必须弹 permission.request 由用户确认
    const alwaysId = await registerProfile('PermAlways', 'perm-allow-always');
    const alwaysEvents: EngineEvent[] = [];
    let resolvedManual = false;
    const alwaysAdapter = new CustomAcpAdapter(
      { profileId: alwaysId, cwd: rootDir, store, permissionMode: 'yolo' },
      (ev) => {
        alwaysEvents.push(ev);
        if (ev.type === 'permission.request' && !resolvedManual) {
          resolvedManual = true;
          queueMicrotask(() => alwaysAdapter.answerPermission(ev.requestId, 'opt-always'));
        }
      },
    );
    try {
      await alwaysAdapter.start();
      await alwaysAdapter.prompt('run persistent tool');
      expect(resolvedManual).toBe(true);
      const txt = alwaysEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"optionId":"opt-always"');
    } finally {
      await alwaysAdapter.dispose();
    }

    // 3) readOnly: true -> approval-veto 自动取消，且 assertReadOnlyEnforced 证明有效
    const roId = await registerProfile('PermReadOnly', 'perm-readonly');
    const roEvents: EngineEvent[] = [];
    const roAdapter = new CustomAcpAdapter(
      { profileId: roId, cwd: rootDir, store, permissionMode: 'yolo', readOnly: true },
      (ev) => roEvents.push(ev),
    );
    try {
      const att = await roAdapter.assertReadOnlyEnforced();
      expect(att.enforcement).toBe('approval-veto');
      await roAdapter.start();
      await roAdapter.prompt('attempt write');
      expect(roEvents.some((e) => e.type === 'permission.request')).toBe(false);
      const txt = roEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"outcome":"cancelled"');
    } finally {
      await roAdapter.dispose();
    }
  }, 60_000);

  it('统一取消状态机：cancel() 抑制尾帧并正常收尾，下一轮恢复正常', async () => {
    const profileId = await registerProfile('CancelTest', 'cancel-turn');
    const events: EngineEvent[] = [];
    const adapter = new CustomAcpAdapter(
      { profileId, cwd: rootDir, store, permissionMode: 'default', cancelGraceMs: 1_500 },
      (ev) => events.push(ev),
    );
    try {
      await adapter.start();
      const turn1 = adapter.prompt('long running');
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (events.some((e) => e.type === 'text.delta' && e.text.includes('STARTED_TURN_1'))) {
            clearInterval(check);
            resolve();
          }
        }, 15);
      });
      await adapter.cancel();
      await turn1;

      const allAfterCancel = events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(allAfterCancel).not.toContain('LATE_AFTER_CANCEL');

      const beforeTurn2 = events.length;
      await adapter.prompt('after cancel');
      const turn2Text = events
        .slice(beforeTurn2)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn2Text).toContain('after cancel');
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it('恢复契约 653/587 与 P1-4 降级定时器清理 + 附件退化 465', async () => {
    // 1) loadSession 失败且带部分回放：必须清定时器 + 降级 session/new + 发出 session.contextLost + 后续轮正常输出
    const failLoadId = await registerProfile('LoadFail', 'load-partial-fail');
    const failEvents: EngineEvent[] = [];
    const failAdapter = new CustomAcpAdapter(
      {
        profileId: failLoadId,
        cwd: rootDir,
        store,
        resumeSessionId: 'stale-session-id',
        replayQuietMs: { initialQuietMs: 25, activeQuietMs: 50, maxSettleMs: 100 },
      },
      (ev) => failEvents.push(ev),
    );
    try {
      const { engineSessionId } = await failAdapter.start();
      expect(engineSessionId).toBe('mock-sess-1');
      expect(failEvents.some((e) => e.type === 'session.contextLost')).toBe(true);
      const replayed = failEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(replayed).not.toContain('REPLAY_NOISE');

      // 超过 replay quiet 窗口后发消息：绝不能被滞后定时器重新置回 idleSuppressed
      await new Promise((r) => setTimeout(r, 140));
      const before = failEvents.length;
      const dummyImg = join(rootDir, 'sample.png');
      writeFileSync(dummyImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await failAdapter.prompt('check attachment fallback', [dummyImg]);
      const liveTxt = failEvents
        .slice(before)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      // 附件退化（465）：agent 未声明 image 能力 → img=false + [Attached file: ...]
      expect(liveTxt).toContain('img=false');
      expect(liveTxt).toContain('[Attached file:');
    } finally {
      await failAdapter.dispose();
    }

    // 2) configFingerprint 不一致：强制跳过 resume，新开会话并发出 custom-acp-config-changed
    const okLoadId = await registerProfile('LoadFpMismatch', 'load-ok');
    const fpEvents: EngineEvent[] = [];
    const fpAdapter = new CustomAcpAdapter(
      {
        profileId: okLoadId,
        cwd: rootDir,
        store,
        resumeSessionId: 'prev-sess-99',
        expectedConfigFingerprint: { version: 1, mode: 'keyed', hash: 'deadbeef-mismatch' },
        replayQuietMs: { initialQuietMs: 20, activeQuietMs: 40, maxSettleMs: 80 },
      },
      (ev) => fpEvents.push(ev),
    );
    try {
      const { engineSessionId } = await fpAdapter.start();
      expect(engineSessionId).toBe('mock-sess-1');
      expect(
        fpEvents.some(
          (e) => e.type === 'session.contextLost' && e.reason === 'custom-acp-config-changed',
        ),
      ).toBe(true);
    } finally {
      await fpAdapter.dispose();
    }
  }, 60_000);

  it('模型/思考深度/权限控制面：configOptions 分组解析、setModel/setEffort 热切与联动、-32601 降级、-32602 抛错、精确 mode 同步', async () => {
    const { PassThrough } = await import('node:stream');
    const id = await registerProfile('ControlsTest', 'standard');
    const events: EngineEvent[] = [];
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    let currentModel = 'alpha';
    let currentEffort = 'medium';
    let rejectInvalidModel = false;
    let modelMethodNotFound = false;

    const makeOptions = (model: string, effort: string) => [
      {
        id: 'model',
        category: 'model',
        currentValue: model,
        options: [
          { group: 'Flagship', options: [{ value: 'alpha', name: 'Alpha' }, { value: 'beta', name: 'Beta' }] },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        currentValue: effort,
        options: model === 'beta'
          ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
          : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
      },
    ];

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        sentRequests.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'ctrl-sess-1',
              configOptions: makeOptions(currentModel, currentEffort),
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'bypassPermissions', name: 'Bypass' },
                ],
              },
            },
          })}\n`);
        } else if (msg.method === 'session/set_config_option') {
          const configId = msg.params?.configId;
          const value = String(msg.params?.value ?? '');
          if (configId === 'model') {
            if (modelMethodNotFound) {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })}\n`);
              continue;
            }
            if (rejectInvalidModel && value === 'bad-model') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown model' } })}\n`);
              continue;
            }
            currentModel = value;
            currentEffort = value === 'beta' ? 'high' : currentEffort;
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOptions(currentModel, currentEffort) } })}\n`);
          } else if (configId === 'thought_level') {
            currentEffort = value;
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOptions(currentModel, currentEffort) } })}\n`);
          }
        } else if (msg.method === 'session/set_mode') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/prompt') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });

    const adapter = new CustomAcpAdapter(
      {
        profileId: id,
        cwd: rootDir,
        store,
        initialModel: 'beta',
        initialEffort: 'low',
        createTransport: () => ({
          stdin,
          stdout,
          dispose: async () => {
            stdin.end();
            stdout.end();
          },
        }),
      },
      (ev) => events.push(ev),
    );

    try {
      await adapter.start();

      // 冷启自动应用 initialModel='beta' 与 initialEffort='low'
      const lastModelEv = [...events].reverse().find((e) => e.type === 'models.update') as Extract<EngineEvent, { type: 'models.update' }>;
      const lastThinkEv = [...events].reverse().find((e) => e.type === 'thinking.update') as Extract<EngineEvent, { type: 'thinking.update' }>;
      expect(lastModelEv.current).toBe('beta');
      expect(lastModelEv.available).toEqual(['alpha', 'beta']);
      expect(lastThinkEv.current).toBe('low');
      expect(lastThinkEv.available).toEqual(['low', 'high']);
      expect(lastThinkEv.model).toBe('beta');

      // setModel 切回 alpha：ACP v1 不保证在途回合热切，保守回执 next-turn（会话级已持久化），且思考深度扩展到三档
      expect(await adapter.setModel('alpha')).toBe('next-turn');
      const afterAlpha = [...events].reverse().find((e) => e.type === 'thinking.update') as Extract<EngineEvent, { type: 'thinking.update' }>;
      expect(afterAlpha.available).toEqual(['low', 'medium', 'high']);
      expect(afterAlpha.model).toBe('alpha');

      // setEffort 切换保守回执 next-turn 并透出回读生效档
      expect(await adapter.setEffort('medium')).toEqual({ effect: 'next-turn', effective: 'medium' });

      // 清空 effort 真实下发空值复位，成功后回传 Agent 的默认档（回执同样保守为 next-turn）
      expect(await adapter.setEffort(undefined)).toEqual({ effect: 'next-turn', effective: 'low' });
      const configCallsAfterClear = sentRequests.filter((r) => r.method === 'session/set_config_option').length;
      expect(sentRequests.filter((r) => r.method === 'session/set_config_option').at(-1)?.params).toMatchObject({
        configId: 'thought_level',
        value: '',
      });
      // 已确认会话级更新后，下一回合 prompt 不应重复补发 session/set_config_option
      await adapter.prompt('after confirmed switch');
      expect(sentRequests.filter((r) => r.method === 'session/set_config_option').length).toBe(configCallsAfterClear);

      // -32602 显式拒绝必须抛错供 SessionManager 回滚
      rejectInvalidModel = true;
      await expect(adapter.setModel('bad-model')).rejects.toThrow('Unknown model');

      // 异名 bypassPermissions 绝不盲发 session/set_mode；精确同名 default 会同步
      const modeCallsBefore = sentRequests.filter((r) => r.method === 'session/set_mode').length;
      await adapter.setMode('yolo');
      expect(sentRequests.filter((r) => r.method === 'session/set_mode').length).toBe(modeCallsBefore);
      await adapter.setMode('default');
      expect(sentRequests.filter((r) => r.method === 'session/set_mode').length).toBe(modeCallsBefore + 1);
      expect(sentRequests.filter((r) => r.method === 'session/set_mode').at(-1)?.params).toEqual({
        sessionId: 'ctrl-sess-1',
        modeId: 'default',
      });

      // config_option_update 动态推送刷新模型与思考深度
      stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'ctrl-sess-1',
          update: { sessionUpdate: 'config_option_update', configOptions: makeOptions('beta', 'high') },
        },
      })}\n`);
      await new Promise((r) => setTimeout(r, 30));
      const pushedModel = [...events].reverse().find((e) => e.type === 'models.update') as Extract<EngineEvent, { type: 'models.update' }>;
      expect(pushedModel.current).toBe('beta');

      // -32601 Method not found 优雅降级 next-turn
      modelMethodNotFound = true;
      expect(await adapter.setModel('alpha')).toBe('next-turn');
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it('models.availableModels 兜底路径：session/set_model 返回 hot，-32601 降级 next-turn，probe 返回摘要', async () => {
    const { PassThrough } = await import('node:stream');
    const id = await registerProfile('ModelsFallback', 'standard');
    const events: EngineEvent[] = [];
    const seenMethods: string[] = [];

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        seenMethods.push(msg.method);
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'mf-sess-1',
              models: {
                currentModelId: 'gem-1',
                availableModels: [
                  { modelId: 'gem-1', name: 'Gemini 1' },
                  { modelId: 'gem-2', name: 'Gemini 2' },
                ],
              },
            },
          })}\n`);
        } else if (msg.method === 'session/set_model') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      }
    });

    const adapter = new CustomAcpAdapter(
      {
        profileId: id,
        cwd: rootDir,
        store,
        createTransport: () => ({
          stdin,
          stdout,
          dispose: async () => {
            stdin.end();
            stdout.end();
          },
        }),
      },
      (ev) => events.push(ev),
    );
    try {
      await adapter.start();
      expect(await adapter.setModel('gem-2')).toBe('next-turn');
      expect(seenMethods).toContain('session/set_model');
      const last = [...events].reverse().find((e) => e.type === 'models.update') as Extract<EngineEvent, { type: 'models.update' }>;
      expect(last.current).toBe('gem-2');
      expect(last.available).toEqual(['gem-1', 'gem-2']);
    } finally {
      await adapter.dispose();
    }

    // probe session 模式验证返回 modelCount / effortOptions
    const probeScript = join(rootDir, 'mock-probe-models.mjs');
    writeFileSync(probeScript, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'ModelCLI' } } }) + '\\n');
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'p1',
              configOptions: [
                { id: 'model', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }, { value: 'm2' }] },
                { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
              ],
            },
          }) + '\\n');
        }
      });
    `, 'utf8');
    const probeStore = new CustomAcpProfileStore({
      dataDir: () => join(rootDir, 'probe-data'),
      safeStorage: createMockSafeStorage(),
    });
    probeStore.load();
    await probeStore.upsert({
      id: 'probe-models',
      label: 'Probe Models',
      enabled: true,
      command: process.execPath,
      args: [probeScript],
    });
    const probeRes = await probeCustomAcpProfile('probe-models', 'session', { store: probeStore, cwd: rootDir });
    expect(probeRes.status).toBe('session-ready');
    expect(probeRes.modelCount).toBe(2);
    expect(probeRes.currentModel).toBe('m1');
    expect(probeRes.availableModels).toEqual([{ id: 'm1' }, { id: 'm2' }]);
    expect(probeRes.effortOptions).toEqual(['low', 'high']);
    expect(probeRes.currentEffort).toBe('high');
  }, 60_000);

  it('Tier 1+2：labels、回退轻提示、usage_update、plan、commands、elicitation、fork+close、附件、动态 planSupported', async () => {
    const { PassThrough } = await import('node:stream');
    const id = await registerProfile('Tier12Full', 'standard');
    const audioPath = join(rootDir, 'clip.wav');
    const notePath = join(rootDir, 'notes.md');
    writeFileSync(audioPath, Buffer.from('RIFFfakewave'));
    writeFileSync(notePath, '# Hello ACP\n', 'utf8');

    const events: EngineEvent[] = [];
    const seenMethods: string[] = [];
    let lastPromptBlocks: Array<Record<string, unknown>> = [];
    let elicitResult: unknown;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
        if (!msg.method) {
          if (msg.id === 901) elicitResult = msg.result;
          continue;
        }
        seenMethods.push(msg.method);
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: { fork: {}, close: {} },
                promptCapabilities: { audio: true, embeddedContext: true },
              },
            },
          })}\n`);
        } else if (msg.method === 'session/new') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 't12-sess-1',
              models: {
                currentModelId: 'm-default',
                availableModels: [
                  { modelId: 'm-default', name: 'Model Default' },
                  { modelId: 'm-pro', name: 'Model Pro' },
                ],
              },
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'plan', name: 'Plan' },
                ],
              },
            },
          })}\n`);
        } else if (msg.method === 'session/set_mode') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/fork') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 't12-fork-2' } })}\n`);
        } else if (msg.method === 'session/close') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/prompt') {
          lastPromptBlocks = (msg.params?.prompt as Array<Record<string, unknown>>) ?? [];
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 't12-sess-1',
              update: { sessionUpdate: 'usage_update', used: 500, size: 4000, cost: { amount: 0.05, currency: 'USD' } },
            },
          })}\n`);
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 't12-sess-1',
              update: { sessionUpdate: 'plan', entries: [{ content: 'Check logs', status: 'pending' }] },
            },
          })}\n`);
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 901,
            method: 'elicitation/create',
            params: {
              sessionId: 't12-sess-1',
              mode: 'form',
              message: 'Select options',
              requestedSchema: {
                type: 'object',
                properties: {
                  confirm: { type: 'boolean', title: 'Proceed?' },
                  tags: { type: 'array', title: 'Tags', items: { enum: ['a', 'b'] } },
                },
              },
            },
          })}\n`);
          setTimeout(() => {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
            })}\n`);
          }, 40);
        }
      }
    });

    const adapter = new CustomAcpAdapter(
      {
        profileId: id,
        cwd: rootDir,
        store,
        initialModel: 'missing-model',
        createTransport: () => ({
          stdin,
          stdout,
          dispose: async () => {
            stdin.end();
            stdout.end();
          },
        }),
      },
      (ev) => events.push(ev),
    );

    try {
      await adapter.start();

      // 1) 回退轻提示 + 模型友好显示名 + 动态 planSupported=true
      const modelEv = events.find((e) => e.type === 'models.update') as Extract<EngineEvent, { type: 'models.update' }>;
      expect(modelEv.current).toBe('m-default');
      expect(modelEv.labels).toEqual({ 'm-default': 'Model Default', 'm-pro': 'Model Pro' });
      expect(events.some((e) => e.type === 'system.notice' && e.text.includes('missing-model'))).toBe(true);
      const modeEv = events.find((e) => e.type === 'modes.update') as Extract<EngineEvent, { type: 'modes.update' }>;
      expect(modeEv.planSupported).toBe(true);

      // 2) 原生 plan 模式开/关
      await adapter.setPlanMode(true);
      expect((events.filter((e) => e.type === 'modes.update').at(-1) as Extract<EngineEvent, { type: 'modes.update' }>).planMode).toBe(true);
      await adapter.setPlanMode(false);
      expect((events.filter((e) => e.type === 'modes.update').at(-1) as Extract<EngineEvent, { type: 'modes.update' }>).planMode).toBe(false);

      // 3) 附件（audio + embeddedContext）+ usage_update + plan + elicitation
      const turn = adapter.prompt('review', [audioPath, notePath]);
      for (let i = 0; i < 40; i++) {
        if (events.some((e) => e.type === 'permission.request' && e.isQuestion)) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const q0 = events.find((e) => e.type === 'permission.request' && e.isQuestion) as Extract<EngineEvent, { type: 'permission.request' }>;
      adapter.answerPermission(q0.requestId, 'true');
      for (let i = 0; i < 40; i++) {
        if (events.filter((e) => e.type === 'permission.request' && e.isQuestion).length >= 2) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const q1 = events.filter((e) => e.type === 'permission.request' && e.isQuestion)[1] as Extract<EngineEvent, { type: 'permission.request' }>;
      adapter.answerPermission(q1.requestId, ['a', 'b']);
      await turn;

      expect(lastPromptBlocks.some((b) => b.type === 'audio' && b.mimeType === 'audio/wav')).toBe(true);
      expect(lastPromptBlocks.some((b) => b.type === 'resource')).toBe(true);
      expect(events.some((e) => e.type === 'usage.update' && e.used === 500 && e.size === 4000 && e.costUsd === 0.05)).toBe(true);
      expect(events.some((e) => e.type === 'plan.update' && e.entries[0]?.content === 'Check logs')).toBe(true);
      expect(elicitResult).toEqual({ action: 'accept', content: { confirm: true, tags: ['a', 'b'] } });

      // 4) session/fork + 立刻 session/close 分支句柄
      const forked = await adapter.fork();
      expect(forked).toEqual({ engineSessionId: 't12-fork-2' });
      expect(seenMethods).toContain('session/fork');
      expect(seenMethods).toContain('session/close');
    } finally {
      await adapter.dispose();
    }
    // dispose 也应尽力发 session/close
    expect(seenMethods.filter((m) => m === 'session/close').length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('探针早退时等待 stderr drain、捕获非 JSON stdout、持久化 exitCode/stderrSummary 并记录带 profileId 的 spawn/exit 日志', async () => {
    const stderrCrashScript = join(rootDir, 'crash-stderr.mjs');
    writeFileSync(
      stderrCrashScript,
      `
process.stdout.end();
setTimeout(() => {
  process.stderr.write('current_local_runtime_v2_migration_failed: NODE_MODULE_VERSION 127 requires NODE_MODULE_VERSION 149 token=' + (process.env.SECRET_KEY || '') + '\\n', () => {
    process.exit(1);
  });
}, 20);
`,
      'utf8',
    );
    const stdoutUsageScript = join(rootDir, 'crash-stdout.mjs');
    writeFileSync(
      stdoutUsageScript,
      `
process.stdout.write("error: unknown command 'agent'\\nUsage: grok [options] [command]\\n", () => {
  process.exit(2);
});
`,
      'utf8',
    );

    const infoSpy = vi.spyOn(log, 'info');
    const warnSpy = vi.spyOn(log, 'warn');
    try {
      const store = new CustomAcpProfileStore({
        dataDir: () => rootDir,
        safeStorage: createMockSafeStorage(),
        nodeRuntime: process.execPath,
      });
      await store.upsert({
        id: 'minimax-crash',
        label: 'MiniMax Crash',
        command: stderrCrashScript,
        args: ['acp'],
        envPatch: { set: { SECRET_KEY: 'top-secret-value-998877' } },
        enabled: true,
      });
      await store.upsert({
        id: 'grok-usage',
        label: 'Grok Usage',
        command: stdoutUsageScript,
        args: ['agent', 'stdio'],
        enabled: true,
      });

      const r1 = await probeCustomAcpProfile('minimax-crash', 'handshake', { store, cwd: rootDir });
      expect(r1.status).toBe('spawn-failed');
      expect(r1.exitCode).toBe(1);
      expect(r1.error).toContain('exit code 1');
      expect(r1.stderrSummary).toContain('NODE_MODULE_VERSION 127');
      expect(r1.stderrSummary).not.toContain('top-secret-value-998877');

      const r2 = await probeCustomAcpProfile('grok-usage', 'handshake', { store, cwd: rootDir });
      expect(r2.status).toBe('spawn-failed');
      expect(r2.exitCode).toBe(2);
      expect(r2.error).toContain('exit code 2');
      expect(r2.stderrSummary).toContain("[stdout] error: unknown command 'agent'");

      // 重载后仍保留持久化 exitCode 与脱敏 stderrSummary
      const reloaded = new CustomAcpProfileStore({
        dataDir: () => rootDir,
        safeStorage: createMockSafeStorage(),
        nodeRuntime: process.execPath,
      });
      reloaded.load();
      const p1 = reloaded.getProfile('minimax-crash')!;
      expect(p1.lastExitCode).toBe(1);
      expect(p1.lastStderrSummary).toContain('NODE_MODULE_VERSION 127');
      expect(p1.lastStderrSummary).not.toContain('top-secret-value-998877');
      const p2 = reloaded.getProfile('grok-usage')!;
      expect(p2.lastExitCode).toBe(2);
      expect(p2.lastStderrSummary).toContain("unknown command 'agent'");

      // spawn 与 exit 日志均带 profileId
      expect(
        infoSpy.mock.calls.some(
          ([scope, msg, data]) =>
            scope === 'engine.acp-custom' &&
            msg === 'custom ACP probe spawn' &&
            (data as { profileId?: string })?.profileId === 'minimax-crash',
        ),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some(
          ([scope, msg, data]) =>
            scope === 'engine.acp-custom' &&
            msg === 'custom ACP probe process exited unexpectedly' &&
            (data as { profileId?: string; code?: number | null })?.profileId === 'minimax-crash' &&
            (data as { code?: number | null })?.code === 1,
        ),
      ).toBe(true);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  }, 60_000);

  it('H10 探针默认注入 NO_BROWSER、支持晚到 config_option_update、支持 session/close 且缺 sessionId 禁报 session-ready', async () => {
    const lateProbeScript = join(rootDir, 'late-probe.mjs');
    writeFileSync(
      lateProbeScript,
      `
let carry = '';
let closedSessionId = '';
process.stdin.on('data', (chunk) => {
  carry += chunk.toString('utf8');
  const lines = carry.split('\\n');
  carry = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'LateAgent', version: process.env.NO_BROWSER || 'unset' },
          agentCapabilities: { sessionCapabilities: { close: {} } },
        },
      }) + '\\n');
    } else if (msg.method === 'session/new') {
      if (process.argv.includes('--no-session-id')) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '   ' } }) + '\\n');
      } else {
        // 模拟 session/new 先返回空 options 的 model 占位项，随后先推非模型 mode，再推完整模型列表
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'probe-s-1',
            configOptions: [{ id: 'model', category: 'model', currentValue: 'auto', options: [] }],
          },
        }) + '\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'probe-s-1',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [{ id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }] }],
              },
            },
          }) + '\\n');
        }, 15);
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'probe-s-1',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [
                  { id: 'model', category: 'model', currentValue: 'late-m1', options: [{ value: 'late-m1' }, { value: 'late-m2' }] },
                ],
              },
            },
          }) + '\\n');
        }, 40);
      }
    } else if (msg.method === 'session/close') {
      closedSessionId = msg.params?.sessionId || '';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    }
  }
});
`,
      'utf8',
    );

    const store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(),
      nodeRuntime: process.execPath,
    });
    await store.upsert({
      id: 'qoder-cli',
      label: 'Qoder Late',
      command: lateProbeScript,
      args: ['--acp'],
      enabled: true,
    });
    await store.upsert({
      id: 'missing-sid',
      label: 'Missing Sid',
      command: lateProbeScript,
      args: ['--no-session-id'],
      enabled: true,
    });

    const okRes = await probeCustomAcpProfile('qoder-cli', 'session', { store, cwd: rootDir, lateCatalogWaitMs: 500 });
    expect(okRes.status).toBe('session-ready');
    expect(okRes.agentVersion).toBe('true');
    expect(okRes.currentModel).toBe('late-m1');
    expect(okRes.availableModels?.map((m) => m.id)).toEqual(['late-m1', 'late-m2']);

    const badRes = await probeCustomAcpProfile('missing-sid', 'session', { store, cwd: rootDir });
    expect(badRes.status).toBe('spawn-failed');
    expect(badRes.error).toContain('sessionId');
  }, 60_000);

  it('探针早退 127 且 stdout 无帧时：优先透出 stderr 首行摘要，命中 Copilot CLI 缺失给出安装指引', async () => {
    const missingCopilot = join(rootDir, 'missing-copilot.mjs');
    writeFileSync(
      missingCopilot,
      `process.stderr.write('GitHub Copilot CLI was not found. Run copilot in a terminal to install it.\\n');\nprocess.exit(127);\n`,
      'utf8',
    );
    const genericExit = join(rootDir, 'generic-127.mjs');
    writeFileSync(
      genericExit,
      `process.stderr.write('custom-cli: missing dependency libfoo\\nsecond line\\n');\nprocess.exit(127);\n`,
      'utf8',
    );
    const store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(),
      nodeRuntime: process.execPath,
    });
    await store.upsert({ id: 'copilot-shim', label: 'Copilot Shim', command: missingCopilot, args: ['--acp'], enabled: true });
    await store.upsert({ id: 'generic-cli', label: 'Generic CLI', command: genericExit, args: ['--acp'], enabled: true });

    const copilotRes = await probeCustomAcpProfile('copilot-shim', 'handshake', { store, cwd: rootDir });
    expect(copilotRes.status).toBe('spawn-failed');
    expect(copilotRes.exitCode).toBe(127);
    expect(copilotRes.error).toContain('GitHub Copilot CLI is not installed (exit code 127)');
    expect(copilotRes.error).toContain('npm i -g @github/copilot');
    expect(copilotRes.error).toContain('https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli');
    expect(copilotRes.error).not.toMatch(/run `?copilot`? in/i);

    const genericRes = await probeCustomAcpProfile('generic-cli', 'handshake', { store, cwd: rootDir });
    expect(genericRes.status).toBe('spawn-failed');
    expect(genericRes.exitCode).toBe(127);
    expect(genericRes.error).toBe('ACP stdout stream ended (exit code 127): custom-cli: missing dependency libfoo');
  }, 60_000);
});
