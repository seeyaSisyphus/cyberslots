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
  symlinkSync,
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
  findAntigravityChildTranscriptFile,
  readAntigravitySideChannelSchema,
  runEngine,
} from './engine-recorders/engines.mjs';
import {
  EngineWireRecorderError,
  RecorderErrorCode,
  SCENARIO_DEFINITIONS,
  WireRecorder,
  analyzeModelHotSwitchWire,
  assertOutputWritable,
  assertRequiredChannels,
  assertScenarioOutcome,
  bindScenarioAnswerer,
  createIsolationPlan,
  createRecordingOmpTransport,
  createScenarioObserver,
  defaultScenarioPrompt,
  engineDefaults,
  extractSanitizedSideChannelSchema,
  installFetchTap,
  installWsTap,
  isSensitiveKey,
  parseArgs,
  recordScenario,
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

  it('steer 收尾状态不取正常 dispose，但仍保留异常退出', () => {
    const observer = createScenarioObserver('steer', 'pi');
    observer.emit({ type: 'session.status', status: 'idle' });
    observer.emit({ type: 'session.status', status: 'closed', detail: 'disposed' });
    expect(observer.report.lastStatus).toBe('idle');
    observer.emit({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    expect(observer.report.lastStatus).toBe('closed');
  });
});

describe('CLI 参数与 selftest', () => {
  it('四场景默认 prompt / 覆盖 / 非法引擎与场景 / home 开关互斥', () => {
    expect(engineDefaults('dsh').normalizer).toBe('dsh.normalizeFollowItem');
    expect(engineDefaults('omp').protocolGen).toBe('omp.rpc.v2');
    for (const scenario of Object.keys(SCENARIO_DEFINITIONS) as Array<keyof typeof SCENARIO_DEFINITIONS>) {
      const parsed = parseArgs([
        '--engine',
        'omp',
        '--scenario',
        scenario,
        ...(scenario === 'model-hot-switch' ? ['--switch-model-id', 'alt/model'] : []),
      ]);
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

describe('subagent-stats 探针与脱敏 sideChannelSchema', () => {
  it('SCENARIO_DEFINITIONS 注册 subagent-stats (coverage:extra) 且含 WIRE_SUBAGENT_PROBE.txt 指令', () => {
    const def = SCENARIO_DEFINITIONS['subagent-stats'] as { coverage?: string; prompt: string } | undefined;
    expect(def).toBeTruthy();
    expect(def?.coverage).toBe('extra');
    expect(def?.prompt).toContain('WIRE_SUBAGENT_PROBE.txt');
    expect(SCENARIO_DEFINITIONS.subagent.prompt).not.toContain('WIRE_SUBAGENT_PROBE.txt');
  });

  it('createScenarioObserver 归并 subagentCards 并保留 statsKeys（含 0 值）而不留正文', () => {
    const obs = createScenarioObserver('subagent-stats', {});
    obs.emit({
      type: 'tool.upsert',
      toolCallId: 'tc-1',
      toolName: 'subagent',
      toolKind: 'task',
      status: 'in_progress',
      content: { taskPrompt: 'SECRET PROMPT TEXT', text: 'raw output' },
    });
    obs.emit({
      type: 'tool.upsert',
      toolCallId: 'tc-1',
      status: 'completed',
      content: {
        text: 'SECRET FINAL RESULT',
        subagent: {
          model: 'deepseek/deepseek-flash',
          stats: { totalTokens: 1200, totalToolUseCount: 0, totalDurationMs: undefined },
        },
        progress: { transcript: [{ seq: 1, kind: 'text', text: 'SECRET TRANSCRIPT', ts: 1 }] },
      },
    });
    expect(obs.report.subagentCards).toEqual([
      {
        toolCallId: 'tc-1',
        toolName: 'subagent',
        toolKind: 'task',
        status: 'completed',
        hasTaskPrompt: true,
        hasTranscript: true,
        hasModel: true,
        statsKeys: ['totalTokens', 'totalToolUseCount'],
      },
    ]);
    expect(JSON.stringify(obs.report.subagentCards)).not.toContain('SECRET');
  });

  it('assertScenarioOutcome(subagent-stats)：正例通过，缺 statsKeys / 超时 / 非终态必红', () => {
    const goodReport = {
      scenario: 'subagent-stats',
      ended: 1,
      endTurn: 1,
      errors: 0,
      answerErrors: [],
      backgroundDrainTimedOut: false,
      subagentCards: [
        { toolCallId: 'tc-1', status: 'completed', statsKeys: ['totalTokens'] },
      ],
    };
    expect(() => assertScenarioOutcome('subagent-stats', goodReport, tempDir(), 'kimi')).not.toThrow();
    expect(() =>
      assertScenarioOutcome('subagent-stats', { ...goodReport, backgroundDrainTimedOut: true }, tempDir(), 'kimi'),
    ).toThrow(/backgroundDrainTimedOut/);
    expect(() =>
      assertScenarioOutcome(
        'subagent-stats',
        { ...goodReport, subagentCards: [{ toolCallId: 'tc-1', status: 'in_progress', statsKeys: ['totalTokens'] }] },
        tempDir(),
        'kimi',
      ),
    ).toThrow(/completed/);
    expect(() =>
      assertScenarioOutcome(
        'subagent-stats',
        { ...goodReport, subagentCards: [{ toolCallId: 'tc-1', status: 'completed', statsKeys: [] }] },
        tempDir(),
        'claude',
      ),
    ).toThrow(/stats/);
  });

  it('writeRecording 将脱敏 sideChannelSchema 写入 snapshot.json，绝不泄露隐私', () => {
    const schema = extractSanitizedSideChannelSchema('antigravity.subagent.brain', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T00:00:00.000Z',
        input_tokens: 100,
        output_tokens: 20,
        tool_calls: [{ name: 'read_file', args: { Path: '/home/secret/user/project/file.ts' } }],
        content: 'SECRET USER BODY CONTENT user@example.com',
      },
    ]);
    expect(schema.binding).toBe('antigravity.subagent.brain');
    expect(schema.metrics).toEqual({ stepMetricCount: 1, timestampCount: 1, toolCallCount: 1 });
    expect(schema.keyPaths).toContain('tool_calls[].name');
    expect(JSON.stringify(schema)).not.toContain('/home/secret');
    expect(JSON.stringify(schema)).not.toContain('SECRET');

    const out = join(tempDir(), 'snap');
    const recorder = new WireRecorder();
    recorder.record('proc', 'out', { jsonrpc: '2.0', id: '1', method: 'session/prompt' });
    recorder.record('proc', 'in', { type: 'ready' });
    writeRecording(out, recorder, {
      engine: 'antigravity',
      scenario: 'subagent-stats',
      description: 'test',
      sideChannelSchema: schema,
      sideChannelError: { binding: 'antigravity.subagent.brain', code: 'SIDE_CHANNEL_PARTIAL_CORRUPT', malformedLines: 1, parsedRecords: 1 },
    });
    const snap = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8'));
    expect(snap.sideChannelSchema).toEqual(schema);
    expect(snap.sideChannelError).toEqual({
      binding: 'antigravity.subagent.brain',
      code: 'SIDE_CHANNEL_PARTIAL_CORRUPT',
      malformedLines: 1,
      parsedRecords: 1,
    });
  });

  it('P0-3 subagent-stats 探针创建时序：默认隔离目录成功创建，--cwd 已有文件拒绝覆盖，新建后 finally 清理', async () => {
    class StubWs extends EventEmitter {
      send() {}
    }
    const stubDeps = (onRun: (cwd: string) => void) => ({
      buildBundleFn: async () => join(tempDir(), 'stub.mjs'),
      importBundleFn: async () => ({ WebSocket: StubWs }),
      preflightFn: async () => {},
      probeVersionFn: async () => '1.0.0',
      runEngineFn: async (_mod: unknown, _eng: string, _args: unknown, rec: WireRecorder, plan: { workspace: string }) => {
        onRun(plan.workspace);
        rec.record('proc', 'out', { method: 'session/prompt' });
        rec.record('proc', 'in', { type: 'ready' });
        return {
          scenario: 'subagent-stats',
          ended: 1,
          endTurn: 1,
          errors: 0,
          answerErrors: [],
          backgroundDrainTimedOut: false,
          lastStop: 'end_turn',
          subagentCards: [{ toolCallId: 'tc-1', status: 'completed', statsKeys: ['totalTokens'] }],
        };
      },
    });

    // 1. 默认隔离工作区（未传 cwd）：applyIsolationPlan 后成功创建探针文件，不再 ENOENT
    const out1 = join(tempDir(), 'out-default');
    let seenProbeInIsolated = false;
    await recordScenario(
      { engine: 'claude', scenario: 'subagent-stats', output: out1, configProfile: 'probe-default', force: false },
      stubDeps((ws) => {
        const p = join(ws, 'WIRE_SUBAGENT_PROBE.txt');
        seenProbeInIsolated = existsSync(p) && readFileSync(p, 'utf8') === 'SUBAGENT_TOOL_PROBE_OK\n';
      }),
    );
    expect(seenProbeInIsolated).toBe(true);
    expect(existsSync(join(out1, 'wire.jsonl'))).toBe(true);

    // 2. 显式 --cwd 且已有 WIRE_SUBAGENT_PROBE.txt：必须拒绝覆盖并保留原内容
    const explicitExistCwd = tempDir('explicit-existing-');
    const existingProbe = join(explicitExistCwd, 'WIRE_SUBAGENT_PROBE.txt');
    writeFileSync(existingProbe, 'USER_ORIGINAL_DO_NOT_OVERWRITE\n', 'utf8');
    await expect(
      recordScenario(
        { engine: 'claude', scenario: 'subagent-stats', cwd: explicitExistCwd, output: join(tempDir(), 'out-2'), configProfile: 'probe-default' },
        stubDeps(() => {}),
      ),
    ).rejects.toThrow(/拒绝覆盖/);
    expect(readFileSync(existingProbe, 'utf8')).toBe('USER_ORIGINAL_DO_NOT_OVERWRITE\n');

    // 3. 显式 --cwd 无原有文件：运行期创建供探针读，finally 自动删除
    const explicitCleanCwd = tempDir('explicit-clean-');
    const cleanProbe = join(explicitCleanCwd, 'WIRE_SUBAGENT_PROBE.txt');
    let seenInCleanCwd = false;
    await recordScenario(
      { engine: 'claude', scenario: 'subagent-stats', cwd: explicitCleanCwd, output: join(tempDir(), 'out-3'), configProfile: 'probe-default' },
      stubDeps(() => {
        seenInCleanCwd = existsSync(cleanProbe);
      }),
    );
    expect(seenInCleanCwd).toBe(true);
    expect(existsSync(cleanProbe)).toBe(false);
  });

  it('P1-5 旁路损坏行与 plan.tempHome 路径可正确识别并输出结构化 sideChannelError', () => {
    const fakeHome = tempDir('agy-plan-home-');
    const childId = '12345678-1234-1234-1234-1234567890ab';
    const logsDir = join(fakeHome, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, input_tokens: 10, created_at: '2026-11-28T00:00:00Z' })}\n{broken json line\n`,
    );
    const obs = createScenarioObserver('subagent-stats', 'antigravity');
    obs.emit({
      type: 'tool.upsert',
      toolCallId: 'sub-1',
      toolKind: 'task',
      status: 'completed',
      content: { subagent: { transcriptIds: [childId] } },
    });
    const res = readAntigravitySideChannelSchema(obs, 1, { tempHome: fakeHome, electronHome: fakeHome });
    expect(res?.sideChannelSchema?.metrics.stepMetricCount).toBe(1);
    expect(res?.sideChannelError).toEqual({
      binding: 'antigravity.subagent.brain',
      code: 'SIDE_CHANNEL_PARTIAL_CORRUPT',
      malformedLines: 1,
      readErrors: 0,
      parsedRecords: 1,
    });
  });

  it('ENGINE_RUNNERS.antigravity 接收 plan 并在 slot-2 下提取 sideChannelSchema', async () => {
    const tempRoot = tempDir('agy-run-engine-');
    const fallbackHome = tempDir('agy-fallback-');
    const childId = 'dddddddd-1111-2222-3333-444444444444';
    const slotLogs = join(
      tempRoot,
      'electron-user-data',
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
      'brain',
      childId,
      '.system_generated',
      'logs',
    );
    mkdirSync(slotLogs, { recursive: true });
    writeFileSync(
      join(slotLogs, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, input_tokens: 120, output_tokens: 30, tool_calls: [{ name: 'read_file', parameters: { SecretArg: 'x' } }] })}\n`,
    );
    const plan = {
      tempRoot,
      tempHome: fallbackHome,
      electronHome: join(tempRoot, 'electron-user-data'),
      workspace: tempDir('agy-ws-'),
    };
    const fakeMod = {
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER: {},
      createAntigravityAcpProcess: (opts: { tap?: { onWrite?: (chunk: string) => void } }) => {
        opts.tap?.onWrite?.(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialize' })}\n`);
        return {};
      },
      AntigravityAdapter: class {
        private emit: (e: unknown) => void;
        private createProcess: (o: unknown) => unknown;
        constructor(opts: { createProcess: (o: unknown) => unknown }, emit: (e: unknown) => void) {
          this.createProcess = opts.createProcess;
          this.emit = emit;
        }
        async start() {
          this.createProcess({});
          return { engineSessionId: 'agy-sess-1' };
        }
        async prompt() {
          this.emit({ type: 'session.started', sessionId: 's', engineSessionId: 'agy-sess-1' });
          this.emit({ type: 'turn.started', sessionId: 's', turnId: 't1' });
          this.emit({
            type: 'tool.upsert',
            sessionId: 's',
            toolCallId: 'tc-agy-1',
            toolKind: 'task',
            status: 'completed',
            content: { subagent: { conversationId: childId, transcriptIds: [childId] } },
          });
          this.emit({ type: 'text.delta', sessionId: 's', text: 'ok' });
          this.emit({ type: 'turn.ended', sessionId: 's', turnId: 't1', endTurn: true });
          this.emit({ type: 'session.status', sessionId: 's', status: 'idle' });
        }
        async dispose() {}
      },
    };
    const recorded: unknown[] = [];
    const fakeRecorder = { record: (channel: string, direction: string, payload: unknown) => recorded.push({ channel, direction, payload }) };
    const report = await runEngine(
      fakeMod,
      'antigravity',
      {
        scenario: 'subagent-stats',
        antigravitySlot: 2,
        prompt: 'test',
        settleAfterTurnSec: 0,
      },
      fakeRecorder,
      plan,
    );
    expect(report.sideChannelSchema).toBeDefined();
    expect(report.sideChannelSchema?.recordCount).toBe(1);
    expect(report.sideChannelSchema?.keyPaths).toContain('tool_calls[].name');
    expect(report.sideChannelSchema?.keyPaths).not.toContain('tool_calls[].parameters');
    expect(recorded.length).toBeGreaterThan(0);
  });

  it('Antigravity 旁路安全：软链逃逸拦截、slot-2 优先、sessionFiles+childIds 去重及协议容器白名单', () => {
    const root = tempDir('agy-p1-2-');
    const defaultHome = join(root, 'default-home');
    const outside = join(root, 'outside');
    const escapedChild = 'eeeeeeee-1111-2222-3333-444444444444';
    mkdirSync(join(defaultHome, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
    mkdirSync(join(outside, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(outside, '.system_generated', 'logs', 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 5 })}\n`);
    const linkedBrain = join(defaultHome, '.gemini', 'antigravity-cli', 'brain', escapedChild);
    symlinkSync(outside, linkedBrain);

    // 1. 软链父目录逃逸被拒（childIds 与单数 sessionFile 分别拦截）
    expect(findAntigravityChildTranscriptFile(escapedChild, 1, { tempHome: defaultHome, electronHome: defaultHome })).toBeUndefined();
    const obsEscape = createScenarioObserver('subagent-stats', 'antigravity');
    obsEscape.emit({
      type: 'tool.upsert',
      toolCallId: 'sub-esc',
      toolKind: 'task',
      status: 'completed',
      content: { subagent: { sessionFile: join(linkedBrain, '.system_generated', 'logs', 'transcript.jsonl') } },
    });
    expect(obsEscape.getSubagentSessionFiles().length).toBe(1);
    expect(readAntigravitySideChannelSchema(obsEscape, 1, { tempHome: defaultHome, electronHome: defaultHome })).toBeUndefined();

    // 2. accountSlot=2 优先于 ~/.gemini/antigravity-cli
    const slotTemp = join(root, 'slot-temp');
    const slotChild = 'ffffffff-1111-2222-3333-444444444444';
    const fallbackLog = join(defaultHome, '.gemini', 'antigravity-cli', 'brain', slotChild, '.system_generated', 'logs');
    const slot2Log = join(slotTemp, 'electron-user-data', 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'brain', slotChild, '.system_generated', 'logs');
    mkdirSync(fallbackLog, { recursive: true });
    mkdirSync(slot2Log, { recursive: true });
    writeFileSync(join(fallbackLog, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 1 })}\n`);
    writeFileSync(
      join(slot2Log, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, token_usage: { input_tokens: 77 } })}\n`,
    );
    writeFileSync(
      join(slot2Log, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, token_usage: { input_tokens: 77 } })}\n${JSON.stringify({ step_index: 2, output_tokens: 33 })}\n`,
    );

    // 3. 单数 sessionFile 双别名（transcript.jsonl + transcript_full.jsonl）与 childIds 同 child 不重复读（且 slot-2 优先命中 2 条）
    const obsSlotDedup = createScenarioObserver('subagent-stats', 'antigravity');
    obsSlotDedup.emit({
      type: 'tool.upsert',
      toolCallId: 'sub-slot-dedup-1',
      toolKind: 'task',
      status: 'completed',
      content: { subagent: { sessionFile: join(slot2Log, 'transcript.jsonl') } },
    });
    obsSlotDedup.emit({
      type: 'tool.upsert',
      toolCallId: 'sub-slot-dedup-2',
      toolKind: 'task',
      status: 'completed',
      content: {
        subagent: {
          transcriptIds: [slotChild.toUpperCase()],
          sessionFile: join(slot2Log, 'transcript_full.jsonl'),
        },
      },
    });
    expect(obsSlotDedup.getSubagentSessionFiles().length).toBe(2);
    expect(obsSlotDedup.getSubagentChildIds().length).toBe(1);
    const slotDedupRes = readAntigravitySideChannelSchema(obsSlotDedup, 2, { tempRoot: slotTemp, tempHome: defaultHome, electronHome: defaultHome });
    expect(slotDedupRes?.sideChannelSchema?.recordCount).toBe(2);
    expect(slotDedupRes?.sideChannelSchema?.keyPaths).toContain('token_usage.input_tokens');

    // 3b. coveredChildIds 拦二次补读：sessionFile 仅给 transcript.jsonl（1 条），同目录另有 transcript_full.jsonl（2 条）时 childIds 不回退补读
    const coveredChild = 'ABCDEF11-2222-3333-4444-555555555555';
    const coveredLogs = join(slotTemp, 'electron-user-data', 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'brain', coveredChild, '.system_generated', 'logs');
    mkdirSync(coveredLogs, { recursive: true });
    writeFileSync(join(coveredLogs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n`);
    writeFileSync(
      join(coveredLogs, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n${JSON.stringify({ step_index: 2, output_tokens: 20 })}\n`,
    );
    const obsCovered = createScenarioObserver('subagent-stats', 'antigravity');
    obsCovered.emit({
      type: 'tool.upsert',
      toolCallId: 'sub-covered',
      toolKind: 'task',
      status: 'completed',
      content: {
        subagent: {
          transcriptIds: [coveredChild],
          sessionFile: join(coveredLogs, 'transcript.jsonl'),
        },
      },
    });
    expect(obsCovered.getSubagentSessionFiles().length).toBe(1);
    expect(obsCovered.getSubagentChildIds().length).toBe(1);
    const coveredRes = readAntigravitySideChannelSchema(obsCovered, 2, { tempRoot: slotTemp, tempHome: defaultHome, electronHome: defaultHome });
    expect(coveredRes?.sideChannelSchema?.recordCount).toBe(1);

    // 4. tool_calls[].parameters 与 files 动态键绝不进入 keyPaths
    const schema = extractSanitizedSideChannelSchema('antigravity.subagent.brain', [
      {
        step_index: 1,
        tool_calls: [{ name: 'bash', parameters: { SecretCmd: 'ls' }, type: 'function' }],
        files: { '/Users/alice/private.txt': { modified: true } },
        params: { DynamicKey: 123 },
      },
    ]);
    expect(schema.keyPaths).toContain('tool_calls[].name');
    expect(schema.keyPaths).toContain('tool_calls[].type');
    expect(schema.keyPaths.some((p: string) => p.includes('SecretCmd') || p.includes('private.txt') || p.includes('DynamicKey') || p.includes('tool_calls[].parameters'))).toBe(false);
  });
});

describe('model-hot-switch 回合内切模探针与 wire 分析', () => {
  it('CLI 接受 --switch-model-id 并拒绝与 --model-id 同值', () => {
    const ok = parseArgs([
      '--engine',
      'opencode',
      '--scenario',
      'model-hot-switch',
      '--model-id',
      'p/model-a',
      '--switch-model-id',
      'p/model-b',
    ]);
    expect(ok.switchModelId).toBe('p/model-b');
    expect(() =>
      parseArgs([
        '--engine',
        'opencode',
        '--scenario',
        'model-hot-switch',
        '--model-id',
        'p/model-a',
        '--switch-model-id',
        'p/model-a',
      ]),
    ).toThrow(/不能与 --model-id 相同/);
  });

  it('runScenario 在前台工具执行窗口内调用 adapter.setModel；无工具窗或缺 --switch-model-id 均 fail-closed', async () => {
    const switched: string[] = [];
    const obs = createScenarioObserver('model-hot-switch', 'dsh');
    const adapter = {
      async prompt(): Promise<void> {
        obs.emit({ type: 'models.update', current: 'p/model-a', available: [] });
        obs.emit({ type: 'turn.started', turnId: 1 });
        obs.emit({ type: 'tool.upsert', toolCallId: 'c1', toolName: 'bash', status: 'in_progress' });
        await new Promise((done) => setTimeout(done, 10));
        obs.emit({ type: 'tool.upsert', toolCallId: 'c1', toolName: 'bash', status: 'completed' });
        obs.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
      async setModel(m: string): Promise<void> {
        switched.push(m);
      },
      answerPermission(): void {},
    };
    bindScenarioAnswerer(obs, adapter);
    await runScenario(
      adapter,
      { scenario: 'model-hot-switch', prompt: 'x', switchModelId: 'p/model-b' },
      obs,
      { settleMs: 0, activityTimeoutMs: 500, getFrameCount: () => 1 },
    );
    expect(switched).toEqual(['p/model-b']);
    expect(obs.report.modelSwitchProbe).toMatchObject({
      initialModelId: 'p/model-a',
      targetModelId: 'p/model-b',
      invokedDuringTool: true,
      setModelSettled: true,
      switchAtFrame: 1,
    });
    expect(() => assertScenarioOutcome('model-hot-switch', obs.report, tempDir(), 'dsh')).not.toThrow();

    // 缺少 --switch-model-id 时在调 adapter.prompt() 前即 fail-closed（零 token 浪费）
    const obsMissing = createScenarioObserver('model-hot-switch', 'dsh');
    let promptCalled = false;
    const adapterMissing = {
      async prompt(): Promise<void> {
        promptCalled = true;
      },
      async setModel(): Promise<void> {},
      answerPermission(): void {},
    };
    await expect(
      runScenario(adapterMissing, { scenario: 'model-hot-switch', prompt: 'x' }, obsMissing, {
        settleMs: 0,
        activityTimeoutMs: 500,
      }),
    ).rejects.toThrow(/--switch-model-id/);
    expect(promptCalled).toBe(false);

    // parseArgs 阶段即拒绝 model-hot-switch 缺失 --switch-model-id
    expect(() => parseArgs(['--engine', 'opencode', '--scenario', 'model-hot-switch'])).toThrow(/--switch-model-id/);

    // 实测初始模型与目标模型相同（如引擎忽略 --model-id）→ 拒绝假绿
    const obsSameActual = createScenarioObserver('model-hot-switch', 'dsh');
    const adapterSameActual = {
      async prompt(): Promise<void> {
        obsSameActual.emit({ type: 'models.update', current: 'deepseek-official/wb/g:deepseek-flash' });
        obsSameActual.emit({ type: 'tool.upsert', toolCallId: 'c1', toolName: 'bash', status: 'in_progress' });
        await new Promise((done) => setTimeout(done, 10));
        obsSameActual.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
      async setModel(): Promise<void> {},
      answerPermission(): void {},
    };
    await expect(
      runScenario(
        adapterSameActual,
        {
          scenario: 'model-hot-switch',
          prompt: 'x',
          modelId: 'deepseek-official/wb/g:deepseek-pro',
          switchModelId: 'deepseek-official/wb/g:deepseek-flash',
        },
        obsSameActual,
        { settleMs: 0, activityTimeoutMs: 500 },
      ),
    ).rejects.toThrow(/实测初始模型/);

    // writeRecording 必须持久化 meta.modelSwitchProbe 至 snapshot.json
    const persistDir = join(tempDir(), 'hot-switch-snap');
    const rec = new WireRecorder();
    rec.record('proc', 'out', { id: 1, method: 'turn/settings/update', params: { model: 'gpt-5-mini' } });
    rec.record('proc', 'in', { id: 1, result: { status: 'targetUnavailable' } });
    writeRecording(persistDir, rec, {
      engine: 'codex',
      scenario: 'model-hot-switch',
      description: 'hot switch persist',
      normalizer: 'codex.wire',
      modelSwitchProbe: {
        initialModelId: 'gpt-5',
        targetModelId: 'gpt-5-mini',
        invokedDuringTool: true,
        setModelSettled: true,
        setModelReturnedEffect: 'next-turn',
        wireAnalysis: { verdict: 'next-turn-only', outboundSwitchCount: 1 },
      },
    });
    const writtenSnap = JSON.parse(readFileSync(join(persistDir, 'snapshot.json'), 'utf8'));
    expect(writtenSnap.modelSwitchProbe).toMatchObject({
      initialModelId: 'gpt-5',
      targetModelId: 'gpt-5-mini',
      setModelReturnedEffect: 'next-turn',
      wireAnalysis: { verdict: 'next-turn-only', outboundSwitchCount: 1 },
    });

    // 回合未触发前台工具就结束 → fail-closed
    const obsNoTool = createScenarioObserver('model-hot-switch', 'dsh');
    const adapterNoTool = {
      async prompt(): Promise<void> {
        obsNoTool.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      },
      async setModel(): Promise<void> {},
      answerPermission(): void {},
    };
    await expect(
      runScenario(
        adapterNoTool,
        { scenario: 'model-hot-switch', prompt: 'x', switchModelId: 'p/model-b' },
        obsNoTool,
        { settleMs: 0, activityTimeoutMs: 500 },
      ),
    ).rejects.toThrow(/前台工具开卡前/);
  });

  it('analyzeModelHotSwitchWire 四态精准分流（含首启帧隔离、DSH/Claude 真实形状、跨 provider 同裸名防误判）', () => {
    // 1. DSH 真实帧形态：assistant/message(source) 与 request/header(config)
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { url: 'http://127.0.0.1/api/session/selectModel', body: {} } },
          {
            channel: 'ws',
            direction: 'in',
            payload: {
              value: {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  data: { step: 2, message: { source: { provider: 'deepseek-official', model: 'wb/g:deepseek-pro' } } },
                },
              },
            },
          },
        ],
        {
          initialModelId: 'deepseek-official/wb/g:deepseek-flash',
          targetModelId: 'deepseek-official/wb/g:deepseek-pro',
          switchAtFrame: 0,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'hot-observed',
      outboundSwitchLabels: ['http:session/selectModel'],
      targetObservedInStep: true,
    });

    // 2. 启动期切模帧（i < switchAtFrame）绝不得冒充回合内热切 RPC
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: {} } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'model-a' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'model-a' } } } },
        ],
        {
          initialModelId: 'p/model-a',
          targetModelId: 'p/model-b',
          switchAtFrame: 2,
          switchDoneAtFrame: 2,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'next-turn-only',
      outboundSwitchCount: 0,
      targetObservedInStep: false,
    });

    // 3. Claude stream_event(message_start) 与 result.modelUsage 带 [1M] 上下文后缀
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { type: 'control_request', request: { subtype: 'set_model', model: 'k3.1-pro' } } },
          { channel: 'proc', direction: 'in', payload: { type: 'result', modelUsage: { 'k3.1-pro[1M]': { inputTokens: 100 } } } },
        ],
        { initialModelId: 'sonnet', targetModelId: 'k3.1-pro', switchAtFrame: 0, setModelSettled: true },
      ).verdict,
    ).toBe('hot-observed');

    // 4. 跨 provider 同裸名不得误判 hot-observed；OpenCode 脱敏缺 provider 下支持多段斜杠且防跨 provider 假绿
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'rpc', direction: 'out', payload: { type: 'set_model' } },
          { channel: 'rpc', direction: 'in', payload: { type: 'message_start', message: { role: 'assistant', provider: 'openai', model: 'same-leaf' } } },
        ],
        { initialModelId: 'openai/same-leaf', targetModelId: 'anthropic/same-leaf', switchAtFrame: 0, setModelSettled: true },
      ).verdict,
    ).toBe('next-turn-only');

    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: {} } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=10>', id: 'anthropic/claude-opus-4' } } } },
        ],
        {
          initialModelId: 'openrouter/anthropic/claude-sonnet-4',
          targetModelId: 'openrouter/anthropic/claude-opus-4',
          switchAtFrame: 0,
          setModelSettled: true,
        },
      ).verdict,
    ).toBe('hot-observed');

    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: {} } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'deepseek-v3' } } } },
        ],
        {
          initialModelId: 'providerA/deepseek-v3',
          targetModelId: 'providerB/deepseek-v3',
          switchAtFrame: 0,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'rpc-sent-unconfirmed',
      ambiguousProviderSwitch: true,
      targetObservedInStep: false,
    });

    // 5. Kimi 真实 set.debug（provider="openai" 为 SDK 协议族，且跳过 finish_reason="tool_use" 的 Step 1 滞后帧）
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'PATCH', url: 'http://127.0.0.1/api/v1/sessions/s1/profile', body: { agent_config: { model: 'deepseek/deepseek-pro' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'item.updated', set: { debug: { provider: 'openai', model: 'deepseek-flash', finish_reason: 'tool_use' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'item.updated', set: { debug: { provider: 'openai', model: 'deepseek-pro', finish_reason: 'end_turn' } } } },
        ],
        {
          initialModelId: 'deepseek/deepseek-flash',
          targetModelId: 'deepseek/deepseek-pro',
          switchAtFrame: 0,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'hot-observed',
      targetObservedInStep: true,
      initialObservedAfterSwitch: false,
    });

    // 6. OMP/Pi 真实滞后 turn_end(stopReason="toolUse") 不污染切后判定
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'rpc', direction: 'out', payload: { type: 'set_model' } },
          { channel: 'rpc', direction: 'in', payload: { type: 'turn_end', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'toolUse' } } },
          { channel: 'rpc', direction: 'in', payload: { type: 'message_start', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-pro', stopReason: 'stop' } } },
        ],
        {
          initialModelId: 'deepseek/deepseek-flash',
          targetModelId: 'deepseek/deepseek-pro',
          switchAtFrame: 0,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'hot-observed',
      initialObservedAfterSwitch: false,
    });

    // 7. Codex 真实协议：thread/settings/update 仅服务下回合，turn/settings/update 返 error / targetUnavailable 判 next-turn-only
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { id: 1, method: 'thread/settings/update', params: { threadId: 't1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'in', payload: { id: 1, result: {} } },
          { channel: 'proc', direction: 'out', payload: { id: 2, method: 'turn/settings/update', params: { threadId: 't1', turnId: 'u1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'in', payload: { id: 2, error: { code: -32600, message: 'feature disabled' } } },
        ],
        {
          initialModelId: 'gpt-5',
          targetModelId: 'gpt-5-mini',
          switchAtFrame: 0,
          setModelSettled: true,
          setModelReturnedEffect: 'next-turn',
        },
      ),
    ).toMatchObject({
      verdict: 'next-turn-only',
      nextTurnOutboundLabels: ['proc:thread/settings/update'],
      rejectedMidTurnRpcs: [{ label: 'proc:turn/settings/update', reason: 'rpc-error' }],
    });

    // Codex 若 turn/settings/update 返回 applied 但入站不带模型字段 → rpc-sent-unconfirmed
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { id: 1, method: 'thread/settings/update', params: { threadId: 't1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'out', payload: { id: 2, method: 'turn/settings/update', params: { threadId: 't1', turnId: 'u1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'in', payload: { id: 2, result: { status: 'applied' } } },
        ],
        {
          initialModelId: 'gpt-5',
          targetModelId: 'gpt-5-mini',
          switchAtFrame: 0,
          setModelSettled: true,
          setModelReturnedEffect: 'hot',
        },
      ),
    ).toMatchObject({
      verdict: 'rpc-sent-unconfirmed',
      outboundSwitchLabels: ['proc:turn/settings/update'],
    });

    // 8. 切前 Step 1 本就跑在目标模型上（initialAlreadyTarget）→ 拒绝假绿 hot-observed
    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'ws', direction: 'in', payload: { value: { type: 'event', event: { type: 'assistant/message', data: { step: 1, message: { source: { provider: 'deepseek-official', model: 'wb/g:deepseek-flash' } } } } } } },
          { channel: 'http', direction: 'out', payload: { url: 'http://127.0.0.1/api/session/selectModel', body: {} } },
          { channel: 'ws', direction: 'in', payload: { value: { type: 'event', event: { type: 'assistant/message', data: { step: 2, message: { source: { provider: 'deepseek-official', model: 'wb/g:deepseek-flash' } } } } } } },
        ],
        {
          initialModelId: 'deepseek-official/wb/g:deepseek-pro',
          targetModelId: 'deepseek-official/wb/g:deepseek-flash',
          switchAtFrame: 1,
          setModelSettled: true,
        },
      ),
    ).toMatchObject({
      verdict: 'rpc-sent-unconfirmed',
      initialAlreadyTarget: true,
    });

    expect(
      analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { method: 'session/set_model', params: { modelId: 'gemini-pro' } } },
          { channel: 'proc', direction: 'in', payload: { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } } },
        ],
        { initialModelId: 'gemini-flash', targetModelId: 'gemini-pro', switchAtFrame: 0, setModelSettled: true },
      ),
    ).toMatchObject({
      verdict: 'rpc-sent-unconfirmed',
      outboundSwitchCount: 1,
    });

    expect(
      analyzeModelHotSwitchWire([], {
        initialModelId: 'a',
        targetModelId: 'b',
        setModelSettled: false,
      }).verdict,
    ).toBe('switch-failed');
  });
});
