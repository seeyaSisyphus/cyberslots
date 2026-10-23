/**
 * DshAdapter · 存量砖化日志自愈回归。
 *
 * 钉住 `sessionExists` 的恢复顺序：`session/projections` 返回
 * `gateway/internal: Session projection read failed` 时，先尝试一次「补受保护
 * system 头」的日志修复，再重试探针；修复成功才继续恢复，修复失败/不适用时
 * 保持原有的「拒绝误建新会话」语义。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { dshSessionDir } from '../codec/dshCodec';
import { zstdCompressFrame } from '../codec/zstdFrames';
import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';

type JsonObject = Record<string, unknown>;

const CWD = '/tmp/dsh-adapter-repair-work';
const ENGINE_ID = '22222222-2222-4222-8222-222222222222';
const temps: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-adapter-repair-'));
  temps.push(home);
  return home;
}

function ev(seq: number, type: string, data: unknown, extra: JsonObject = {}): JsonObject {
  return { type, seq, time: 1_000 + seq, data, ...extra };
}

function corruptEvents(): JsonObject[] {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
    ev(3, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

function writeLog(home: string, events: JsonObject[]): string {
  const dir = dshSessionDir(home, CWD, ENGINE_ID);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: ENGINE_ID,
    createdAt: 1,
    cwd: CWD,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  };
  const packed = Buffer.concat([header, ...events].map((row) => zstdCompressFrame(Buffer.from(`${JSON.stringify(row)}\n`, 'utf8'))));
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, packed);
  return file;
}

interface WireRequest {
  rpcId: string;
  method: string;
  payload: { args: Record<string, unknown> };
}

function response(req: WireRequest, result: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result }), { status: 200 });
}

function ok(req: WireRequest, value: unknown): Response {
  return response(req, { ok: true, value });
}

function failure(req: WireRequest, code: string, message: string): Response {
  return response(req, { ok: false, error: { code, message } });
}

function stubFetch(projections: (call: number, req: WireRequest) => Response): { calls: () => number } {
  let projectionCalls = 0;
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String((init as { body: string }).body)) as WireRequest;
    if (req.method === 'session/projections') {
      projectionCalls += 1;
      return projections(projectionCalls, req);
    }
    switch (req.method) {
      case 'session/modelCatalog':
        return ok(req, { groups: [] });
      case 'agentPresets/list':
        return ok(req, { presets: [{ id: 'standard' }] });
      case 'commands/list':
        return ok(req, []);
      case 'pluginManager/listBundles':
        return ok(req, []);
      case 'commands/execute':
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      default:
        return ok(req, {});
    }
  });
  return { calls: () => projectionCalls };
}

function makeAdapter(home: string): { adapter: DshAdapter; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const host = {
    ensure: async () => undefined,
    get gen() {
      return 1;
    },
    stop: () => undefined,
    conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
    onExit: () => () => undefined,
    onCatalogSignal: () => () => undefined,
    onCommandsChanged: () => () => undefined,
    onPluginsChanged: () => () => undefined,
    subscribeSession: () => () => undefined,
    subscribeSubagent: () => () => undefined,
  } as unknown as DshServerHost;
  const adapter = new DshAdapter(
    {
      sessionId: 'app-ses1',
      resumeSessionId: ENGINE_ID,
      cwd: CWD,
      permissionMode: 'default',
      dshHome: home,
    },
    host,
    (event) => events.push(event),
  );
  return { adapter, events };
}

function hasRepairBackup(home: string): boolean {
  const dir = dshSessionDir(home, CWD, ENGINE_ID);
  return readdirSync(dir).some((name) => name.includes('.pre-head-repair-'));
}

describe('DshAdapter · dsh 会话日志缺少受保护 system 头', () => {
  it('★ 探针报 Session projection read failed → 修复日志后重试成功，不新建会话', async () => {
    const home = makeHome();
    const file = writeLog(home, corruptEvents());
    const before = readFileSync(file);
    const stub = stubFetch((call, req) => call === 1
      ? failure(req, 'gateway/internal', 'Session projection read failed')
      : ok(req, { kind: 'sequenced', asOfSeq: 5, values: {} }));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).resolves.toEqual({ engineSessionId: ENGINE_ID });
    expect(stub.calls()).toBe(2);
    expect(hasRepairBackup(home)).toBe(true);
    expect(readFileSync(file)).not.toEqual(before);

    const dir = dshSessionDir(home, CWD, ENGINE_ID);
    const backup = readdirSync(dir).find((name) => name.includes('.pre-head-repair-'))!;
    expect(readFileSync(join(dir, backup))).toEqual(before);
  });

  it('★ 非损坏类探针失败 → 不做日志手术，保持原有拒绝语义', async () => {
    const home = makeHome();
    const file = writeLog(home, corruptEvents());
    const before = readFileSync(file);
    const stub = stubFetch((_call, req) => failure(req, 'gateway/internal', 'some other internal failure'));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).rejects.toThrow(/会话状态探测失败|session lookup failed/);
    expect(stub.calls()).toBe(1);
    expect(readFileSync(file)).toEqual(before);
    expect(hasRepairBackup(home)).toBe(false);
  });

  it('★ 日志已有受保护头（修复不适用）→ 仍拒绝，文件不动', async () => {
    const home = makeHome();
    const withHead = [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'head', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
      ev(3, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(4, 'step/end', { turn: 1, step: 1 }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const file = writeLog(home, withHead);
    const before = readFileSync(file);
    const stub = stubFetch((_call, req) => failure(req, 'gateway/internal', 'Session projection read failed'));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).rejects.toThrow(/会话状态探测失败|session lookup failed/);
    expect(stub.calls()).toBe(1);
    expect(readFileSync(file)).toEqual(before);
    expect(hasRepairBackup(home)).toBe(false);
  });

  it('★ 修复后重试仍报同一损坏 → 恢复修复前字节并拒绝', async () => {
    const home = makeHome();
    const file = writeLog(home, corruptEvents());
    const before = readFileSync(file);
    const stub = stubFetch((_call, req) => failure(req, 'gateway/internal', 'Session projection read failed'));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).rejects.toThrow(/会话状态探测失败|session lookup failed/);
    expect(stub.calls()).toBe(2);
    expect(readFileSync(file)).toEqual(before);
  });

  it('★ 修复后探针返回 null（引擎仍看不到）→ 恢复备份并拒绝，绝不按“不存在”建新会话', async () => {
    const home = makeHome();
    const file = writeLog(home, corruptEvents());
    const before = readFileSync(file);
    const stub = stubFetch((call, req) => call === 1
      ? failure(req, 'gateway/internal', 'Session projection read failed')
      : ok(req, null));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).rejects.toThrow(/修复后仍返回不存在|still reports missing/);
    expect(stub.calls()).toBe(2);
    expect(readFileSync(file)).toEqual(before);
  });

  it('★ 畸形 projections 载荷 → 保持原「无法识别的载荷」拒绝语义，不做日志手术', async () => {
    const home = makeHome();
    const file = writeLog(home, corruptEvents());
    const before = readFileSync(file);
    const stub = stubFetch((_call, req) => ok(req, { kind: 'unexpected' }));
    const { adapter } = makeAdapter(home);

    await expect(adapter.start()).rejects.toThrow(/无法识别的载荷|unrecognized payload/);
    expect(stub.calls()).toBe(1);
    expect(readFileSync(file)).toEqual(before);
    expect(hasRepairBackup(home)).toBe(false);
  });
});
