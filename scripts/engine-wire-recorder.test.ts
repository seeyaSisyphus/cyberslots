/**
 * engine-wire-recorder 的分支回归（只本地、合成帧；不启动任何真实 CLI/模型）。
 *
 * 覆盖：默认保护脱敏（未知字符串占位、交互/编辑/目标反例、URL/query/hash、data URI、
 * base64url）、HTTP/WS/RPC 三路 tap、OMP pending drain、隔离计划、原子写与任何已有
 * 产物覆盖保护、最小通道校验、CLI 参数、以及 `--selftest` 本身全绿。
 */
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.dir,
    getVersion: () => '0',
    isPackaged: false,
  },
}));

import { KapServerHost } from '../src/main/engine/kimi/KapServerHost';
import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from '../src/main/engine/plugins';
import type { EngineId } from '@shared/types';
import {
  BACKGROUND_SCENARIO_LIFECYCLES,
  ENGINE_DEFAULTS as RECORDER_ENGINE_DEFAULTS,
  backgroundScenarioLifecycle,
} from './engine-recorders/constants.mjs';
import {
  EngineWireRecorderError,
  RecorderErrorCode,
  SCENARIO_DEFINITIONS,
  WireRecorder,
  assertOutputWritable,
  assertRequiredChannels,
  assertScenarioOutcome,
  bindScenarioAnswerer,
  createIsolationPlan,
  createRecordingOmpTransport,
  createScenarioObserver,
  defaultScenarioPrompt,
  engineDefaults,
  installFetchTap,
  installWsTap,
  isSensitiveKey,
  parseArgs,
  retryBackoffMs,
  runScenario,
  runSelftest,
  runWithRetry,
  sanitizeBody,
  sanitizeForWire,
  writeRecording,
} from './engine-wire-recorder.mjs';

const tempDirs: string[] = [];

function tempDir(prefix = 'wire-recorder-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function completeOmpRecorder(): WireRecorder {
  const recorder = new WireRecorder();
  recorder.record('rpc', 'out', { type: 'prompt', id: 'p1', prompt: 'SECRET' });
  recorder.record('rpc', 'in', { type: 'response', command: 'prompt', success: true });
  return recorder;
}

describe('默认保护脱敏', () => {
  it('未知字符串默认占位；敏感键/正文/命令/交互/编辑/base64/URL/home 不落盘且结构保留', () => {
    const image = 'data:image/png;charset=utf-8;base64,' + 'A'.repeat(120);
    const base64url = `${'A'.repeat(16)}-_${'B'.repeat(16)}`;
    const sanitized = sanitizeForWire(
      {
        headers: {
          Authorization: 'Bearer SECRET_AUTH',
          Cookie: 'sid=SECRET_COOKIE',
          'Set-Cookie': 'sid=SECRET_SET',
          'Content-Type': 'application/json; charset=utf-8',
        },
        token: 'SECRET_TOKEN',
        api_key: 'SECRET_API_KEY',
        accessKeyId: 'SECRET_ACCESS_KEY_ID',
        signature: 'SECRET_SIGNATURE',
        credential: 'SECRET_CREDENTIAL',
        key: 'SECRET_KEY',
        password: 'SECRET_PASS',
        secret: 'SECRET_SECRET',
        totalTokens: 42,
        prompt: 'SECRET prompt',
        command: 'SECRET command',
        content: [
          { type: 'text', text: 'SECRET output' },
          { type: 'toolCall', id: 'call_1', toolName: 'write' },
        ],
        interaction: {
          question: 'SECRET question',
          label: 'SECRET label',
          note: 'SECRET note',
          custom: { kind: 'custom', answer: 'SECRET answer' },
        },
        edit: { before: 'SECRET before', after: 'SECRET after', path: join(homedir(), 'edit.txt') },
        goal: { status: 'active', objective: 'SECRET objective' },
        partialArgs: '{"command":"SECRET partial"}',
        intent: 'SECRET intent',
        unknownField: 'SECRET unknown field',
        image,
        dataUriText: 'data:text/plain,hello',
        base64url,
        path: join(homedir(), 'private', 'file.txt'),
        url: 'https://user:SECRET_USERINFO@host.test/a/path?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH',
        baseUrl: 'https://host.test/b?x=SECRET_BASE#SECRET_BASE_HASH',
      },
      { pathTokens: [{ token: '<home>', path: homedir() }] },
    );
    const text = JSON.stringify(sanitized);
    for (const secret of [
      'SECRET_AUTH',
      'SECRET_COOKIE',
      'SECRET_SET',
      'SECRET_TOKEN',
      'SECRET_API_KEY',
      'SECRET_ACCESS_KEY_ID',
      'SECRET_SIGNATURE',
      'SECRET_CREDENTIAL',
      'SECRET_KEY',
      'SECRET_PASS',
      'SECRET_SECRET',
      'SECRET prompt',
      'SECRET command',
      'SECRET output',
      'SECRET question',
      'SECRET label',
      'SECRET note',
      'SECRET answer',
      'SECRET before',
      'SECRET after',
      'SECRET objective',
      'SECRET partial',
      'SECRET intent',
      'SECRET unknown field',
      'SECRET_USERINFO',
      'SECRET_QUERY',
      'SECRET_Q',
      'SECRET_HASH',
      'SECRET_BASE',
      'SECRET_BASE_HASH',
      homedir(),
      image,
      base64url,
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(sanitized.totalTokens).toBe(42);
    expect(sanitized.content[0].type).toBe('text');
    expect(sanitized.content[1]).toMatchObject({ type: 'toolCall', id: 'call_1', toolName: 'write' });
    expect(sanitizeForWire({ id: '123e4567-e89b-12d3-a456-426614174000' })).toEqual({
      id: '123e4567-e89b-12d3-a456-426614174000',
    });
    expect(sanitized.interaction.custom.kind).toBe('custom');
    expect(sanitized.goal.status).toBe('active');
    expect(sanitized.headers['Content-Type']).toBe('application/json; charset=utf-8');
    expect(sanitized.headers.Authorization).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.token).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.key).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.accessKeyId).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.signature).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.credential).toMatch(/^<redacted:string:length=\d+>$/);
    expect(sanitized.prompt).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.command).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.interaction.question).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.interaction.label).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.interaction.note).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.interaction.custom.answer).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.edit.before).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.edit.after).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.partialArgs).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.intent).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.unknownField).toMatch(/^<text:length=\d+>$/);
    expect(sanitized.image).toMatch(/^<base64:length=\d+>$/);
    expect(sanitized.dataUriText).toMatch(/^<data-uri:length=\d+>$/);
    expect(sanitized.base64url).toMatch(/^<base64:length=\d+>$/);
    expect(sanitized.path).toBe(join('<home>', 'private', 'file.txt'));
    expect(
      sanitizeForWire(
        { somePath: join(homedir(), 'x.txt') },
        { pathTokens: [{ token: '<home>', path: homedir() }] },
      ),
    ).toEqual({ somePath: join('<home>', 'x.txt') });
    expect(sanitized.url).toContain('host.test/a/path');
    expect(sanitized.url).toContain('token=');
    expect(sanitized.url).toContain('#<redacted:string:length=');
    expect(sanitized.baseUrl).toContain('x=');
  });

  it('协议关联 ID 与订阅回执保持可配对，不被 base64/默认占位误伤', () => {
    const acceptedId = 'session_9be778af-c59b-4958-9acf-4f41529c754f';
    const sanitized = sanitizeForWire({
      prompt_id: 'msg_engine_123',
      user_message_id: 'msg_user_123',
      stepId: 't0.1',
      frameId: 't0.1.f1',
      agent_id: 'main',
      interaction_id: 'int-1',
      accepted: [acceptedId],
    });

    expect(sanitized).toMatchObject({
      prompt_id: 'msg_engine_123',
      user_message_id: 'msg_user_123',
      stepId: 't0.1',
      frameId: 't0.1.f1',
      agent_id: 'main',
      interaction_id: 'int-1',
      accepted: [acceptedId],
    });
  });

  it('敏感键判定覆盖 key/accessKeyId/signature/credential，不误伤 usage token 计数', () => {
    for (const key of [
      'Authorization',
      'cookie',
      'set-cookie',
      'api_key',
      'key',
      'accessKeyId',
      'signature',
      'credential',
      'password',
      'clientSecret',
      'access_token',
      'privateKey',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ['totalTokens', 'inputTokens', 'tokenCount', 'Content-Type', 'model']) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it('sanitizeBody 支持 JSON / NDJSON / base64 / 纯文本', () => {
    expect(sanitizeBody(JSON.stringify({ prompt: 'SECRET', keep: 1 }))).toEqual({
      prompt: expect.stringMatching(/^<text:length=\d+>$/),
      keep: 1,
    });
    const ndjson = sanitizeBody('{"text":"SECRET"}\n{"ok":1}');
    expect(Array.isArray(ndjson)).toBe(true);
    expect(JSON.stringify(ndjson)).not.toContain('SECRET');
    expect(sanitizeBody('A'.repeat(120))).toBe('<base64:length=120>');
    expect(sanitizeForWire({ blob: 'aGVsbG8gd29ybGQ=' })).toEqual({ blob: '<base64:length=16>' });
    expect(sanitizeForWire({ blob: 'abcdefghijklmnop' })).toEqual({ blob: '<text:length=16>' });
    expect(sanitizeBody('plain SECRET text')).toMatch(/^<text:length=\d+>$/);
    expect(sanitizeBody(JSON.stringify('SECRET json string'))).toMatch(/^<text:length=\d+>$/);
    expect(sanitizeBody(JSON.stringify(['SECRET one', 'SECRET two']))).toEqual([
      expect.stringMatching(/^<text:length=\d+>$/),
      expect.stringMatching(/^<text:length=\d+>$/),
    ]);
  });
});

describe('传输 tap', () => {
  it('HTTP：记录入/出站，clone 不消耗原响应，query/hash/header/body 脱敏', async () => {
    const recorder = new WireRecorder();
    const fakeFetch = async () =>
      new Response(JSON.stringify({ text: 'SECRET response', keep: 2 }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=SECRET_COOKIE' },
      });
    const restore = installFetchTap(recorder, fakeFetch);
    try {
      const response = await globalThis.fetch(
        'http://127.0.0.1:9/api?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer SECRET_HEADER' },
          body: JSON.stringify({ prompt: 'SECRET prompt', keep: 7 }),
        },
      );
      expect(await response.text()).toContain('SECRET response');
    } finally {
      restore();
    }
    await recorder.drain();
    const text = JSON.stringify(recorder.lines);
    expect(text).not.toContain('SECRET');
    expect(recorder.lines).toHaveLength(2);
    expect(recorder.lines[0]).toMatchObject({ channel: 'http', direction: 'out' });
    expect(recorder.lines[1]).toMatchObject({ channel: 'http', direction: 'in' });
    expect(JSON.stringify(recorder.lines[0].payload.url)).toContain('q=');
    expect(JSON.stringify(recorder.lines[0].payload.url)).toContain('<redacted:string:length=');
    expect(recorder.lines[0].payload.body.keep).toBe(7);
    expect(recorder.lines[1].payload.body.keep).toBe(2);
  });

  it('WS：记录入/出站，正文占位', () => {
    class FakeWs extends EventEmitter {
      send(_data?: unknown): void {
        // no-op
      }
    }
    const recorder = new WireRecorder();
    const restore = installWsTap(FakeWs, recorder);
    try {
      const ws = new FakeWs();
      ws.send(JSON.stringify({ type: 'prompt', text: 'SECRET out' }));
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'delta', text: 'SECRET in' })), false);
    } finally {
      restore();
    }
    expect(recorder.lines).toHaveLength(2);
    expect(recorder.lines[0]).toMatchObject({ channel: 'ws', direction: 'out' });
    expect(recorder.lines[1]).toMatchObject({ channel: 'ws', direction: 'in' });
    expect(JSON.stringify(recorder.lines)).not.toContain('SECRET');
  });

  it('OMP：request/send/onFrame 三向记录且 onFrame 继续透传', async () => {
    class FakeTransport {
      readonly opts: { onFrame: (frame: unknown) => void };
      readonly sent: unknown[] = [];
      constructor(opts: { onFrame: (frame: unknown) => void }) {
        this.opts = opts;
      }
      async request(command: unknown): Promise<unknown> {
        this.send(command);
        return { success: true };
      }
      send(frame: unknown): void {
        this.sent.push(frame);
      }
    }
    const recorder = new WireRecorder();
    const inbound: unknown[] = [];
    const transport = createRecordingOmpTransport(
      FakeTransport,
      { onFrame: (frame: unknown) => inbound.push(frame), onExit: () => undefined },
      recorder,
    );
    await transport.request({ type: 'prompt', prompt: 'SECRET out' });
    transport.send({ type: 'response', token: 'SECRET token' });
    transport.opts.onFrame({ type: 'message_end', message: { text: 'SECRET in' } });
    expect(inbound).toHaveLength(1);
    expect(recorder.lines).toHaveLength(4);
    expect(recorder.lines.filter((line) => line.direction === 'out')).toHaveLength(2);
    expect(recorder.lines.filter((line) => line.direction === 'in')).toHaveLength(2);
    expect(JSON.stringify(recorder.lines)).not.toContain('SECRET');
  });

  it('OMP pending response 纳入 drain', async () => {
    class SlowTransport {
      readonly opts: { onFrame: (frame: unknown) => void };
      private resolveResponse!: (frame: unknown) => void;
      readonly promise: Promise<unknown>;
      constructor(opts: { onFrame: (frame: unknown) => void }) {
        this.opts = opts;
        this.promise = new Promise((done) => {
          this.resolveResponse = done;
        });
      }
      async request(command: unknown): Promise<unknown> {
        this.send(command);
        return this.promise;
      }
      send(_frame?: unknown): void {
        // outbound recorded by wrapper
      }
      finish(frame: unknown): void {
        this.resolveResponse(frame);
      }
    }
    const recorder = new WireRecorder();
    const transport = createRecordingOmpTransport(
      SlowTransport,
      { onFrame: () => undefined, onExit: () => undefined },
      recorder,
    );
    const pending = transport.request({ type: 'get_state' });
    let drained = false;
    const drain = recorder.drain().then(() => {
      drained = true;
    });
    await new Promise((done) => setTimeout(done, 0));
    expect(drained).toBe(false);
    transport.finish({ id: 'p1', type: 'response', success: true });
    await pending;
    await drain;
    expect(drained).toBe(true);
    expect(recorder.lines.some((line) => line.channel === 'rpc' && line.direction === 'in')).toBe(true);
  });
});

describe('落盘、覆盖保护与最小通道', () => {
  it('原子写 wire/snapshot，不写 expected；任一已有产物拒绝覆盖；force 清陈旧 expected', () => {
    const output = join(tempDir(), 'snap');
    const recorder = completeOmpRecorder();
    const meta = {
      engine: 'omp',
      scenario: 'basic-turn',
      description: 'test',
      engineVersion: '0.0.0-test',
      protocolGen: 'omp.rpc.v2',
      normalizer: 'omp.rpc.frame',
      configProfile: 'probe-default',
      assembly: 'public-adapter-direct',
      serverPolicy: 'own-process',
      isolation: { home: 'temp', cwd: 'temp' },
    };
    writeRecording(output, recorder, meta);
    expect(existsSync(join(output, 'wire.jsonl'))).toBe(true);
    expect(existsSync(join(output, 'snapshot.json'))).toBe(true);
    expect(existsSync(join(output, 'expected.json'))).toBe(false);
    expect(readdirSync(output).some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(JSON.parse(readFileSync(join(output, 'snapshot.json'), 'utf8'))).toMatchObject({
      source: 'recorded',
      protocolGen: 'omp.rpc.v2',
      configProfile: 'probe-default',
      assembly: 'public-adapter-direct',
      serverPolicy: 'own-process',
      isolation: { home: 'temp', cwd: 'temp' },
    });
    expect(() => assertOutputWritable(output, false)).toThrow(EngineWireRecorderError);
    try {
      assertOutputWritable(output, false);
    } catch (err) {
      expect(err).toMatchObject({ code: RecorderErrorCode.OVERWRITE_RECORDED });
    }
    writeFileSync(join(output, 'expected.json'), '{}\n');
    writeRecording(output, recorder, meta, { force: true });
    expect(existsSync(join(output, 'expected.json'))).toBe(false);
  });

  it('只有 expected.json 也拒绝覆盖；force 才允许', () => {
    const output = join(tempDir(), 'snap');
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'expected.json'), '{}\n');
    expect(() => assertOutputWritable(output, false)).toThrow(/expected\.json/);
    expect(() => assertOutputWritable(output, true)).not.toThrow();
    const wireOnly = join(tempDir(), 'wire-only');
    mkdirSync(wireOnly, { recursive: true });
    writeFileSync(join(wireOnly, 'wire.jsonl'), '\n');
    expect(() => assertOutputWritable(wireOnly, false)).toThrow(/wire\.jsonl/);
  });

  it('空/缺通道拒绝写 recorded', () => {
    const output = join(tempDir(), 'snap');
    const meta = {
      engine: 'omp',
      scenario: 'basic-turn',
      description: 'x',
      normalizer: 'omp.rpc.frame',
    };
    expect(() => writeRecording(output, new WireRecorder(), meta)).toThrow(EngineWireRecorderError);
    expect(existsSync(join(output, 'wire.jsonl'))).toBe(false);
    const oneWay = new WireRecorder();
    oneWay.record('rpc', 'out', { type: 'prompt' });
    expect(() => writeRecording(output, oneWay, meta)).toThrow(/rpc:in/);
    expect(existsSync(join(output, 'wire.jsonl'))).toBe(false);
    const complete = completeOmpRecorder();
    expect(() => assertRequiredChannels(complete.lines, 'omp')).not.toThrow();
    expect(() => assertRequiredChannels(complete.lines, 'dsh')).toThrow(/http:out/);
  });
});

describe('默认 real-home 与隔离', () => {
  it('默认 real-home（读真实凭据）+ cwd temp；--isolated-home / --cwd 才切换', () => {
    const root = join(tempDir(), 'iso');
    const real = createIsolationPlan({ tempRoot: root });
    expect(real.homeMode).toBe('real');
    expect(real.env.DSH_HOME).toBeUndefined();
    expect(real.env.KIMI_CODE_HOME).toBeUndefined();
    expect(real.cwdMode).toBe('temp');
    expect(real.workspace.startsWith(root)).toBe(true);
    expect(real.sessionDir.startsWith(root)).toBe(true);
    expect(real.pathTokens.map((entry: { token: string }) => entry.token)).toEqual(
      expect.arrayContaining(['<home>', '<cwd>', '<tempRoot>', '<sessionDir>']),
    );
    const isolated = createIsolationPlan({ tempRoot: root, isolatedHome: true });
    expect(isolated.homeMode).toBe('temp');
    expect(isolated.env.DSH_HOME?.startsWith(root)).toBe(true);
    expect(isolated.env.KIMI_CODE_HOME?.startsWith(root)).toBe(true);
    expect(isolated.env.PI_CODING_AGENT_DIR?.startsWith(root)).toBe(true);
    expect(isolated.env.OMP_HOME?.startsWith(root)).toBe(true);
    expect(isolated.env.HOME).toBe(isolated.tempHome);
    expect(isolated.env.OMP_PROFILE).toBe('');
    const realCwd = tempDir();
    const explicit = createIsolationPlan({ tempRoot: root, isolatedHome: true, cwd: realCwd });
    expect(explicit.cwdMode).toBe('explicit');
    expect(explicit.workspace).toBe(resolve(realCwd));
  });

  it('KapServerHost：生产默认允许 adopt，录制器可显式关闭（行为不变的默认锚点）', () => {
    expect(new KapServerHost().allowsExternalAdoption).toBe(true);
    expect(new KapServerHost({ adoptExternal: true }).allowsExternalAdoption).toBe(true);
    expect(new KapServerHost({ adoptExternal: false }).allowsExternalAdoption).toBe(false);
  });

  it('KapServerHost：adoptExternal=false 跳过在跑实例；true 仍采纳（定向行为）', async () => {
    const home = tempDir();
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'test-token\n');
    const server = createServer((req, res) => {
      if (req.url === '/api/v1/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        return;
      }
      if (req.url === '/api/v1/config') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":{}}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address !== 'object') throw new Error('fake KAP server has no port');
    writeFileSync(
      join(home, 'server', 'instances', 'inst.json'),
      JSON.stringify({ server_id: 'inst', pid: process.pid, host: '127.0.0.1', port: address.port }),
    );
    const previousHome = process.env.KIMI_CODE_HOME;
    electronState.dir = tempDir();
    process.env.KIMI_CODE_HOME = home;
    try {
      const adopting = new KapServerHost();
      const adopted = await adopting.detectAtStartup();
      expect(adopted.running).toBe(true);
      expect(adopting.adoptedExternal).toBe(true);
      adopting.stop();

      const isolated = new KapServerHost({ adoptExternal: false });
      const skipped = await isolated.detectAtStartup();
      expect(skipped.running).toBe(false);
      expect(isolated.adoptedExternal).toBe(false);
      isolated.stop();
    } finally {
      if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = previousHome;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

describe('场景机与自动作答', () => {
  it('permission.request 异步自动选第一项；多选传数组；question 计数', async () => {
    const observer = createScenarioObserver('question');
    const calls: Array<{ id: string; option: unknown }> = [];
    bindScenarioAnswerer(observer, {
      answerPermission: (id: string, option: unknown) => calls.push({ id, option }),
    });
    observer.emit({
      type: 'permission.request',
      turnId: 1,
      requestId: 'q1',
      isQuestion: true,
      title: 'q',
      options: [
        { optionId: 'A', name: 'A', kind: 'option' },
        { optionId: 'B', name: 'B', kind: 'option' },
      ],
    });
    observer.emit({
      type: 'permission.request',
      turnId: 1,
      requestId: 'a1',
      isQuestion: false,
      title: 'a',
      multiSelect: true,
      options: [{ optionId: 'once', name: 'once', kind: 'allow_once' }],
    });
    await new Promise((done) => setTimeout(done, 0));
    expect(calls).toEqual([
      { id: 'q1', option: 'A' },
      { id: 'a1', option: ['once'] },
    ]);
    expect(observer.report.questions).toBe(1);
    expect(observer.report.permissions).toBe(2);
  });

  it('cancel：等真实活动帧后公开 cancel；活动帧前结束必须拒绝', async () => {
    const observer = createScenarioObserver('cancel');
    let cancelled = false;
    const adapter = {
      async prompt(): Promise<void> {
        observer.emit({ type: 'text.delta', turnId: 1, text: 'activity' });
        await new Promise((done) => setTimeout(done, 0));
        observer.emit({ type: 'turn.ended', turnId: 1, stopReason: cancelled ? 'cancelled' : 'end_turn' });
      },
      async cancel(): Promise<void> {
        cancelled = true;
      },
      answerPermission(): void {
        // no-op
      },
    };
    bindScenarioAnswerer(observer, adapter);
    await runScenario(
      adapter,
      { scenario: 'cancel', prompt: 'x' },
      observer,
      { settleMs: 0, activityTimeoutMs: 500 },
    );
    expect(cancelled).toBe(true);
    expect(observer.report.cancelled).toBe(1);
    expect(() => assertScenarioOutcome('cancel', observer.report, tempDir())).not.toThrow();

    const fastObserver = createScenarioObserver('cancel');
    const fastAdapter = {
      async prompt(): Promise<void> {
        fastObserver.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
      async cancel(): Promise<void> {
        throw new Error('should not cancel');
      },
      answerPermission(): void {
        // no-op
      },
    };
    bindScenarioAnswerer(fastObserver, fastAdapter);
    await expect(
      runScenario(fastAdapter, { scenario: 'cancel', prompt: 'x' }, fastObserver, {
        settleMs: 0,
        activityTimeoutMs: 100,
      }),
    ).rejects.toThrow(/真实活动帧前/);
  });

  it('edit/question/basic 断言：文件+原生工具卡、真实提问、成功终态', () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK\n');
    const base = {
      errors: 0,
      answerErrors: [],
      endTurn: 1,
      lastStop: 'end_turn',
      cancelled: 0,
      questions: 0,
      activity: true,
      toolCards: [],
    };
    expect(() =>
      assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'write' }] }, dir),
    ).not.toThrow();
    expect(() =>
      assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'bash' }] }, dir),
    ).toThrow(/原生 edit\/write/);
    expect(() => assertScenarioOutcome('question', { ...base, questions: 1 }, dir)).not.toThrow();
    expect(() => assertScenarioOutcome('question', { ...base, questions: 0 }, dir)).toThrow(
      /isQuestion/,
    );
    expect(() => assertScenarioOutcome('basic-turn', { ...base, usageUpdates: 1 }, dir)).not.toThrow();
    expect(() =>
      assertScenarioOutcome('basic-turn', { ...base, usageUpdates: 1, lastStop: 'error', endTurn: 0 }, dir),
    ).toThrow(/未成功收尾/);
  });
});

describe('CLI 参数与 selftest', () => {
  it('四场景默认 prompt / 覆盖 / 非法引擎与场景 / home 开关互斥', () => {
    expect(engineDefaults('dsh').normalizer).toBe('dsh.normalizeFollowItem');
    expect(engineDefaults('omp').protocolGen).toBe('omp.rpc.v2');
    for (const scenario of Object.keys(SCENARIO_DEFINITIONS) as Array<keyof typeof SCENARIO_DEFINITIONS>) {
      const parsed = parseArgs(['--engine', 'omp', '--scenario', scenario]);
      expect(parsed.prompt).toBe(defaultScenarioPrompt(scenario, 'omp'));
    }
    expect(parseArgs(['--engine', 'kimi', '--scenario', 'basic-turn']).output).toContain(
      join('test', 'snapshots', 'kimi', 'basic-turn'),
    );
    expect(parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt', 'CUSTOM']).prompt).toBe(
      'CUSTOM',
    );
    expect(parseArgs(['--engine', 'omp', '--force']).force).toBe(true);
    expect(parseArgs(['--engine', 'omp', '--use-real-home']).useRealHome).toBe(true);
    expect(parseArgs(['--engine', 'omp', '--isolated-home']).isolatedHome).toBe(true);
    expect(() =>
      parseArgs(['--engine', 'omp', '--isolated-home', '--use-real-home']),
    ).toThrow(/互斥/);
    const explicit = parseArgs(['--engine', 'omp', '--cwd', tempDir()]);
    expect(explicit.cwdExplicit).toBe(true);
    expect(parseArgs(['--engine', 'omp']).cwdExplicit).toBe(false);
    expect(() => parseArgs(['--engine', 'nope'])).toThrow(EngineWireRecorderError);
    expect(() => parseArgs(['--engine', 'omp', '--scenario', '../escape'])).toThrow(/scenario/);
    for (const dot of ['.', '..']) {
      expect(() => parseArgs(['--engine', 'omp', '--scenario', dot])).toThrow(/不能是/);
    }
    expect(() => parseArgs(['--unknown'])).toThrow(/未知参数/);
  });

  it('--selftest 全绿（合成帧，不触发真实 CLI）', async () => {
    const result = await runSelftest({ silent: true });
    expect(result.failed).toBe(0);
    expect(result.passed).toBeGreaterThanOrEqual(14);
    expect(result.results.every((entry: { ok: boolean }) => entry.ok)).toBe(true);
  });
});

describe('runWithRetry 退避（上游 429/503 是窗口级故障，零延迟重试只会再撞同一窗口）', () => {
  it('退避阶梯 5s→10s→20s 且上限 60s', () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(retryBackoffMs)).toEqual([
      5000, 10000, 20000, 40000, 60000, 60000, 60000,
    ]);
  });

  it('失败后按阶梯等待再重试，成功后不再等待', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const result = await runWithRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error('upstream 429'), { retryable: true });
        return 'ok';
      },
      { retry: 2, sleep: async (ms: number) => { sleeps.push(ms); } },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([5000, 10000]);
  });

  it('对不可重试错误立即快 fail（不等待、不重试）', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    await expect(
      runWithRetry(
        async () => {
          attempts += 1;
          throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, 'bad args');
        },
        { retry: 3, sleep: async (ms: number) => { sleeps.push(ms); } },
      ),
    ).rejects.toThrow(/bad args/);
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('重试用尽后抛最后一次错误（不在成功路径上多等）', async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    await expect(
      runWithRetry(
        async () => {
          attempts += 1;
          throw Object.assign(new Error('upstream 503'), { retryable: true });
        },
        { retry: 1, sleep: async (ms: number) => { sleeps.push(ms); } },
      ),
    ).rejects.toThrow(/503/);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([5000]);
  });
});

describe('ProtocolProfile background.scenarioLifecycle 与录制器注册表一致性', () => {
  it('8 引擎 background.scenarioLifecycle 与 ENGINE_DEFAULTS / backgroundScenarioLifecycle 一一对应', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    const valid = new Set<string>(BACKGROUND_SCENARIO_LIFECYCLES);
    expect(ids).toHaveLength(8);
    for (const id of ids) {
      const fromPlugin = resolvePluginProtocolProfile(id)?.background.scenarioLifecycle;
      expect(fromPlugin, `${id} 缺少 background.scenarioLifecycle`).toBeTruthy();
      expect(valid.has(fromPlugin!)).toBe(true);
      expect(fromPlugin).toBe(RECORDER_ENGINE_DEFAULTS[id].backgroundScenarioLifecycle);
      expect(fromPlugin).toBe(backgroundScenarioLifecycle(id));
    }
    expect(() => backgroundScenarioLifecycle('unknown-engine')).toThrow();
  });
});
