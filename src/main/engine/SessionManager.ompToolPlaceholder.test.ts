import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineAdapter } from './EngineAdapter';
import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-omp-dot-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, engine: EngineId): void {
  const meta = {
    id: 's1',
    engine,
    title: 's1',
    cwd: '',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionMeta;
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', {
    meta,
    adapter: { dispose: async () => undefined } as unknown as EngineAdapter,
    adapterLastUsedAt: Date.now(),
  });
}

function writeMessages(messages: unknown[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', 's1.json'), JSON.stringify(messages), 'utf8');
}

function incidentRows(engine: EngineId): unknown[] {
  return [
    { kind: 'user', id: 'u1', turnId: 1, text: '审核', createdAt: 1 },
    { kind: 'thinking', id: 'think-dot', turnId: 1, text: '.', messageId: 'msg-9', streaming: false, createdAt: 2 },
    { kind: 'text', id: 'text-dot', turnId: 1, text: '.', messageId: 'msg-9', streaming: false, createdAt: 3 },
    { kind: 'tool_call', id: 'call-1', turnId: 1, toolCallId: 'read_47', title: 'src/a.ts', status: 'completed', createdAt: 4 },
    { kind: 'text', id: 'answer', turnId: 1, text: '审核完成。', messageId: 'msg-10', streaming: false, createdAt: 5 },
    { kind: 'turn_end', id: 'end-1', turnId: 1, engine, stopReason: 'end_turn', createdAt: 6 },
  ];
}

describe('OMP 工具占位点历史加载期收敛', () => {
  it('★ 用户截图对应消息库：OMP 重载后思考点与正文点都消失，工具卡和结论保留', () => {
    const sm = makeSM();
    injectSession(sm, 'omp');
    writeMessages(incidentRows('omp'));
    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1', 'call-1', 'answer', 'end-1']);
  });

  it('引擎定点：相同回合在 codex 标记下原样保留', () => {
    const sm = makeSM();
    injectSession(sm, 'codex');
    writeMessages(incidentRows('codex'));
    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1', 'think-dot', 'text-dot', 'call-1', 'answer', 'end-1']);
  });

  it('OMP 末尾待定单点与同消息正常正文后的点均不误删', () => {
    const sm = makeSM();
    injectSession(sm, 'omp');
    writeMessages([
      { kind: 'text', id: 'tail-dot', turnId: 1, text: '.', messageId: 'msg-tail', streaming: true, createdAt: 1 },
      { kind: 'text', id: 'body', turnId: 2, text: '正常正文', messageId: 'msg-normal', streaming: false, createdAt: 2 },
      { kind: 'text', id: 'body-dot', turnId: 2, text: '.', messageId: 'msg-normal', streaming: false, createdAt: 3 },
      { kind: 'tool_call', id: 'call-2', turnId: 2, toolCallId: 'read_2', title: 'src/b.ts', status: 'completed', createdAt: 4 },
      { kind: 'turn_end', id: 'end-1', turnId: 1, engine: 'omp', stopReason: 'end_turn', createdAt: 5 },
      { kind: 'turn_end', id: 'end-2', turnId: 2, engine: 'omp', stopReason: 'end_turn', createdAt: 6 },
    ]);
    const out = sm.getMessages('s1');
    expect(out.map((m) => m.id)).toEqual(['tail-dot', 'body', 'call-2', 'end-1', 'end-2']);
    expect(out[0]).toMatchObject({ streaming: false });
    expect(out[1]).toMatchObject({ text: '正常正文.' });
  });
});
