/**
 * dshRepair 回归锚点 —— 存量 dsh 会话日志缺少受保护 system 头时的一次性自愈。
 *
 * 这些用例钉住契约 461 的边界补齐：修复必须**只**命中「surface 非空 + 无头 +
 * 已出现 system/message」这一种确定损坏；插入恰好一条空头、后续 seq 与所有已知
 * seq 引用整体 +1；其它损坏形态原样不动；写前备份、失败可恢复。
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { decodeDshFrame, dshProjectKey, dshSessionDir, scanDshFrames } from '../codec/dshCodec';
import { zstdCompressFrame } from '../codec/zstdFrames';
import { repairDshSessionHead, restoreDshSessionHeadRepair } from './dshRepair';

type JsonObject = Record<string, unknown>;

const CWD = '/tmp/dsh-repair-work';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-repair-'));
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
    ev(3, 'assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
        id: 'a1',
      },
    }, { surfaceOp: 'append' }),
    ev(4, 'tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'read', arguments: '{}' }),
    ev(5, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_1' },
        toolCallId: 'call_1',
        content: [{ type: 'text', text: 'r' }],
        id: 't1',
      },
    }, { surfaceOp: 'append' }),
    ev(6, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(7, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'call_1' },
        toolCallId: 'call_1',
        content: [{ type: 'text', text: 'replaced' }],
        id: 't1',
      },
    }, { surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5] }),
    ev(8, 'session/title', { title: 't', messageSeqs: [2], source: { kind: 'fallback' } }),
    ev(9, 'session-log-deepseek/delivery-accepted', { sessionId: SESSION_ID, sessionFormatVersion: 4, throughSeq: 8 }),
    ev(10, 'step/end', { turn: 1, step: 1 }),
    ev(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
}

function writeLog(home: string, version: 3 | 4, events: JsonObject[], headerExtra: JsonObject = {}, cwd = CWD): string {
  const dir = dshSessionDir(home, cwd, SESSION_ID);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: 'session',
    version,
    id: SESSION_ID,
    createdAt: 1,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
    ...headerExtra,
  };
  const packed = Buffer.concat([header, ...events].map((row) => zstdCompressFrame(Buffer.from(`${JSON.stringify(row)}\n`, 'utf8'))));
  const file = join(dir, `session.v${version}.jsonl.zstd`);
  writeFileSync(file, packed);
  return file;
}

function readLog(file: string): { header: JsonObject; events: JsonObject[] } {
  const scan = scanDshFrames(readFileSync(file));
  expect(scan.tornStart).toBeUndefined();
  const lines = scan.frames.flatMap((frame) => decodeDshFrame(frame).split('\n')).filter((line) => line.length > 0);
  return { header: JSON.parse(lines[0]!) as JsonObject, events: lines.slice(1).map((line) => JSON.parse(line) as JsonObject) };
}

function data(event: JsonObject): JsonObject {
  return event['data'] as JsonObject;
}

describe('repairDshSessionHead', () => {
  it('★ v4：在首个 surface 节点前插入空 system 头，后续 seq 与引用整体 +1', () => {
    const home = makeHome();
    const file = writeLog(home, 4, corruptEvents());
    const before = readFileSync(file);

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(result.file).toBe(file);
    expect(result.headSeq).toBe(2);
    expect(result.shifted).toBe(10);
    expect(result.backup).toBeTruthy();
    expect(existsSync(result.backup!)).toBe(true);
    expect(readFileSync(result.backup!)).toEqual(before);

    const { header, events } = readLog(file);
    expect(header['version']).toBe(4);
    expect(events.map((event) => event['seq'])).toEqual(events.map((_, index) => index));

    const head = events[2]!;
    expect(head['type']).toBe('system/message');
    expect(head['surfaceOp']).toBe('append');
    expect(data(head)['turn']).toBe(1);
    expect(data(head)['step']).toBe(1);
    expect((data(head)['message'] as JsonObject)['content']).toEqual([]);
    expect((data(head)['message'] as JsonObject)['source']).toEqual({ kind: 'system-prompt' });

    // 原首个 surface 事件（user/message）被顺延到 seq 3。
    expect(events[3]!['type']).toBe('user/message');
    expect(events[3]!['seq']).toBe(3);

    const title = events.find((event) => event['type'] === 'session/title')!;
    expect(data(title)['messageSeqs']).toEqual([3]);
    const replacement = events.find((event) => event['type'] === 'tool/result'
      && typeof event['surfaceOp'] === 'object' && event['surfaceOp'] !== null)!;
    expect(replacement['sourceEventSeqs']).toEqual([6]);
    expect(replacement['surfaceOp']).toEqual({ op: 'replace', startSeq: 6, endSeq: 6 });
    const delivery = events.find((event) => event['type'] === 'session-log-deepseek/delivery-accepted')!;
    expect(data(delivery)['throughSeq']).toBe(9);
    expect(delivery['seq']).toBe(10);

    // 幂等：第二次不再插头。
    const repairedBytes = readFileSync(file);
    const second = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(second.status).toBe('not-applicable');
    expect(readFileSync(file)).toEqual(repairedBytes);
  });

  it('v3：头使用 plugin source，且只插入一条（最小 v3 合法形态）', () => {
    const home = makeHome();
    writeLog(home, 3, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(4, 'step/end', { turn: 1, step: 1 }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const { events } = readLog(result.file!);
    const head = events[2]!;
    expect((data(head)['message'] as JsonObject)['source']).toEqual({
      kind: 'plugin',
      plugin: '@deepseek-ai/dsh-system-prompt',
    });
    expect(events.filter((event) => event['type'] === 'system/message')).toHaveLength(2);
  });

  it('已有受保护头 → not-applicable，文件字节不变', () => {
    const home = makeHome();
    const file = writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'head', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
      ev(3, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(4, 'step/end', { turn: 1, step: 1 }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const before = readFileSync(file);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('not-applicable');
    expect(readFileSync(file)).toEqual(before);
  });

  it('没有任何 system/message（当前仍合法）→ 不主动改', () => {
    const home = makeHome();
    const file = writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'step/end', { turn: 1, step: 1 }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const before = readFileSync(file);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('not-applicable');
    expect(readFileSync(file)).toEqual(before);
  });

  it('其它损坏形态（surface 范围不在面上）→ unsupported，文件字节不变', () => {
    const home = makeHome();
    const events = corruptEvents();
    const at = events.findIndex((event) => event['type'] === 'tool/result'
      && typeof event['surfaceOp'] === 'object' && event['surfaceOp'] !== null);
    events[at] = { ...events[at]!, surfaceOp: { op: 'replace', startSeq: 99, endSeq: 100 } };
    const file = writeLog(home, 4, events);
    const before = readFileSync(file);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('unsupported');
    expect(readFileSync(file)).toEqual(before);
  });

  it('非 zstd / 非法 JSON → unsupported，文件字节不变', () => {
    const home = makeHome();
    const dir = dshSessionDir(home, CWD, SESSION_ID);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'session.v4.jsonl.zstd');
    writeFileSync(file, 'not a zstd frame');
    const before = readFileSync(file);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('unsupported');
    expect(readFileSync(file)).toEqual(before);
  });

  it('developer/message.headerSeq 平移（带 tool-addition 的合法形态）', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'request/header', {
        reason: 'change',
        header: {
          config: { provider: 'mock', model: 'mock' },
          tools: [{ name: 'search', description: 'd', parameters: { type: 'object' } }],
        },
      }),
      ev(4, 'developer/message', {
        turn: 1,
        step: 1,
        headerSeq: 3,
        message: {
          id: 'd1',
          role: 'developer',
          source: { kind: 'tool-registry' },
          content: [{ type: 'tool-addition', toolName: 'search' }],
        },
      }, { surfaceOp: 'append' }),
      ev(5, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(6, 'step/end', { turn: 1, step: 1 }),
      ev(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const repaired = readLog(result.file!).events;
    const developer = repaired.find((event) => event['type'] === 'developer/message')!;
    expect(data(developer)['headerSeq']).toBe(4);
    expect(developer['seq']).toBe(5);
  });

  it('system/message 以 replacement 形态落在无头非空 surface → 同样识别并修', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2] }),
      ev(4, 'step/end', { turn: 1, step: 1 }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const repaired = readLog(result.file!).events;
    expect(repaired[2]!['type']).toBe('system/message');
    const replacement = repaired.find((event) => typeof event['surfaceOp'] === 'object' && event['surfaceOp'] !== null)!;
    expect(replacement['surfaceOp']).toEqual({ op: 'replace', startSeq: 3, endSeq: 3 });
    expect(replacement['sourceEventSeqs']).toEqual([3]);
  });

  it('compaction 的 shadowedRange/shadowedSeqs 与 image/offload targets 一起平移', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(4, 'compaction/start', { compactionId: 'c1', sourceCommandId: 'cmd', turn: 1 }),
      ev(5, 'compaction/summary', {
        compactionId: 'c1',
        sourceCommandId: 'cmd',
        summary: [{ type: 'text', text: 'summary' }],
        shadowedRange: { start: 2, end: 2 },
        shadowedSeqs: [2],
        shadowedTokenCount: 1,
        provider: 'mock',
        model: 'mock',
      }),
      ev(6, 'compaction/end', { compactionId: 'c1', sourceCommandId: 'cmd', turn: 1 }),
      ev(7, 'image/offload', { targets: [{ seq: 2, imageIndexes: [0] }] }),
      ev(8, 'step/end', { turn: 1, step: 1 }),
      ev(9, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const repaired = readLog(result.file!).events;
    const summary = repaired.find((event) => event['type'] === 'compaction/summary')!;
    expect(data(summary)['shadowedRange']).toEqual({ start: 3, end: 3 });
    expect(data(summary)['shadowedSeqs']).toEqual([3]);
    const offload = repaired.find((event) => event['type'] === 'image/offload')!;
    expect((data(offload)['targets'] as JsonObject[])[0]!['seq']).toBe(3);
  });

  it('sourceEventSeqs 的 [start,end] 存储形态按端点平移（合法 surface replacement）', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
          id: 'a1',
        },
      }, { surfaceOp: 'append' }),
      ev(4, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(5, 'system/message', {
        turn: 1,
        step: 1,
        message: { id: 's2', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'replaced' }] },
      }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [[2, 3]] }),
      ev(6, 'step/end', { turn: 1, step: 1 }),
      ev(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const replacement = readLog(result.file!).events.find((event) => event['type'] === 'system/message'
      && typeof event['surfaceOp'] === 'object')!;
    expect(replacement['sourceEventSeqs']).toEqual([[3, 4]]);
    expect(replacement['surfaceOp']).toEqual({ op: 'replace', startSeq: 3, endSeq: 4 });
  });

  it('forked-tool-result-* 的 id 后缀随事件 seq 平移', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
          id: 'a1',
        },
      }, { surfaceOp: 'append' }),
      ev(4, 'tool/result', {
        turn: 1,
        step: 1,
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
        message: {
          id: 'forked-tool-result-call_1-4',
          role: 'tool',
          source: { kind: 'tool', callId: 'call_1' },
          toolCallId: 'call_1',
          content: [{ type: 'text', text: 'r' }],
          isError: true,
        },
      }, { surfaceOp: 'append' }),
      ev(5, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(6, 'step/end', { turn: 1, step: 1 }),
      ev(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const toolResult = readLog(result.file!).events.find((event) => event['type'] === 'tool/result')!;
    expect(toolResult['seq']).toBe(5);
    expect((data(toolResult)['message'] as JsonObject)['id']).toBe('forked-tool-result-call_1-5');
  });

  it('普通 tool/result 的 forked 前缀 id 不因缺 TOOL_NOT_STARTED 而改写', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
          id: 'a1',
        },
      }, { surfaceOp: 'append' }),
      ev(4, 'tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'read', arguments: '{}' }),
      ev(5, 'tool/result', {
        turn: 1,
        step: 1,
        message: {
          id: 'forked-tool-result-call_1-5',
          role: 'tool',
          source: { kind: 'tool', callId: 'call_1' },
          toolCallId: 'call_1',
          content: [{ type: 'text', text: 'r' }],
        },
      }, { surfaceOp: 'append' }),
      ev(6, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(7, 'step/end', { turn: 1, step: 1 }),
      ev(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const toolResult = readLog(result.file!).events.find((event) => event['type'] === 'tool/result')!;
    expect(toolResult['seq']).toBe(6);
    expect((data(toolResult)['message'] as JsonObject)['id']).toBe('forked-tool-result-call_1-5');
  });

  it('tool-workflow/agent-*.seq 是成员序号，不随事件 seq 平移', () => {
    const home = makeHome();
    writeLog(home, 4, [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: 'u1' }, { surfaceOp: 'append' }),
      ev(3, 'tool-workflow/run-start', { runId: 'r1', name: 'wf' }),
      ev(4, 'tool-workflow/agent-start', { runId: 'r1', seq: 7, label: 'a', childId: 'c1' }),
      ev(5, 'system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
      ev(6, 'step/end', { turn: 1, step: 1 }),
      ev(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    const agent = readLog(result.file!).events.find((event) => event['type'] === 'tool-workflow/agent-start')!;
    expect(agent['seq']).toBe(5);
    expect(data(agent)['seq']).toBe(7);
  });

  it('同时存在 v3/v4 时只修最高代（v4），v3 字节不动', () => {
    const home = makeHome();
    const v3Events = [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'step/start', { turn: 1, step: 1 }),
      ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'h3', role: 'system', source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
      ev(3, 'user/message', { role: 'user', content: [{ type: 'text', text: 'v3' }], source: { kind: 'user' }, id: 'u3' }, { surfaceOp: 'append' }),
    ];
    const v3File = writeLog(home, 3, v3Events);
    const v3Before = readFileSync(v3File);
    const v4File = writeLog(home, 4, corruptEvents());
    const v4Before = readFileSync(v4File);

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(result.file).toBe(v4File);
    expect(readFileSync(v3File)).toEqual(v3Before);
    expect(readFileSync(v4File)).not.toEqual(v4Before);
  });

  it('日志在别的 projectKey 下 → 按 id 全项目定位并修复', () => {
    const home = makeHome();
    const otherCwd = '/tmp/dsh-repair-other-work';
    const file = writeLog(home, 4, corruptEvents(), {}, otherCwd);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(result.file).toBe(file);
  });

  it('同一 id 出现在两个 project 目录 → 不猜，返回 unsupported', () => {
    const home = makeHome();
    const first = writeLog(home, 4, corruptEvents());
    const second = writeLog(home, 4, corruptEvents(), {}, '/tmp/dsh-repair-second-work');
    const firstBefore = readFileSync(first);
    const secondBefore = readFileSync(second);

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('unsupported');
    expect(readFileSync(first)).toEqual(firstBefore);
    expect(readFileSync(second)).toEqual(secondBefore);
  });

  it('另一个 project 目录只有空残留（lock/备份）→ 仍修有正式日志的目录', () => {
    const home = makeHome();
    const file = writeLog(home, 4, corruptEvents());
    const stale = dshSessionDir(home, '/tmp/dsh-repair-stale-work', SESSION_ID);
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'session.lock'), '');
    writeFileSync(join(stale, 'session.v4.jsonl.zstd.pre-head-repair-old'), 'backup');

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(result.file).toBe(file);
  });

  it.skipIf(process.platform === 'win32')('project 目录是 symlink 时不重复计数', () => {
    const home = makeHome();
    const file = writeLog(home, 4, corruptEvents());
    const root = join(home, 'sessions');
    symlinkSync(join(root, dshProjectKey(CWD)), join(root, 'linked-project'), 'dir');

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(result.file).toBe(file);
  });

  it('目录里存在更高代（v5）→ 不修旧代，返回 unsupported', () => {
    const home = makeHome();
    const v4File = writeLog(home, 4, corruptEvents());
    const v4Before = readFileSync(v4File);
    const dir = dshSessionDir(home, CWD, SESSION_ID);
    writeFileSync(
      join(dir, 'session.v5.jsonl.zstd'),
      zstdCompressFrame(Buffer.from(`${JSON.stringify({ type: 'session', version: 5, id: SESSION_ID, createdAt: 1 })}\n`, 'utf8')),
    );

    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('unsupported');
    expect(readFileSync(v4File)).toEqual(v4Before);
  });

  it.skipIf(process.platform === 'win32')('重写后保留原文件权限（0600 不放宽）', () => {
    const home = makeHome();
    const file = writeLog(home, 4, corruptEvents());
    chmodSync(file, 0o600);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(result.backup!).mode & 0o777).toBe(0o600);
  });

  it('restoreDshSessionHeadRepair 恢复修复前字节', () => {
    const home = makeHome();
    const file = writeLog(home, 4, corruptEvents());
    const before = readFileSync(file);
    const result = repairDshSessionHead({ home, cwd: CWD, sessionId: SESSION_ID });
    expect(result.status).toBe('repaired');
    expect(readFileSync(file)).not.toEqual(before);
    expect(restoreDshSessionHeadRepair(result)).toBe(true);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(result.backup!)).toBe(false);
  });
});

