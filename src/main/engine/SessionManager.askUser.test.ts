import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ask-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    // workspaces 必须存在：构造函数会跑 sweepWorktreeWorkspaceEntities（读其长度）。
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
  } as SessionMeta;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId = 'kimi'): { answerCalls: unknown[] } {
  const answerCalls: unknown[] = [];
  const fakeAdapter = {
    answerPermission: (requestId: string, optionId?: string | string[], note?: string) => {
      answerCalls.push({ requestId, optionId, note });
    },
    dispose: async () => undefined,
  };
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine),
    adapter: fakeAdapter,
  });
  return { answerCalls };
}

describe('SessionManager.answerPermission 自定义回答落盘', () => {
  it('提交自定义回答文本时，同步将 answeredNote 与 __note__ 落盘，并透传 adapter', async () => {
    const sm = makeSM();
    const { answerCalls } = injectSession(sm, 's1', 'kimi');

    const askMsg: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-1',
      turnId: 1,
      requestId: 'req-q1',
      question: '要不要部署？',
      options: [
        { optionId: 'opt-yes', name: '部署', kind: 'allow_once' },
        { optionId: 'opt-skip', name: '跳过', kind: 'reject_once' },
      ],
      createdAt: 1000,
    };

    await sm.saveMessages('s1', [askMsg]);

    // 模拟来自手机端或桌面端的自定义回答
    sm.answerPermission('s1', 'req-q1', undefined, '我手写的自定义回答');
    await sm.flushMessageWrites('s1');

    // 验证透传给了 adapter
    expect(answerCalls).toEqual([
      { requestId: 'req-q1', optionId: undefined, note: '我手写的自定义回答' },
    ]);

    // 验证磁盘消息已立即更新
    const messages = sm.getMessages('s1');
    const updated = messages.find((m) => m.kind === 'ask_user' && m.requestId === 'req-q1');
    expect(updated).toBeDefined();
    if (updated && updated.kind === 'ask_user') {
      expect(updated.answeredNote).toBe('我手写的自定义回答');
      expect(updated.answeredOptionId).toBe('__note__');
      expect(updated.resolvedAt).toBeTypeOf('number');
    }
  });

  it('多选题提交选项数组时，正确保存首项哨兵与数组', async () => {
    const sm = makeSM();
    injectSession(sm, 's2', 'kimi');

    const askMsg: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-2',
      turnId: 1,
      requestId: 'req-q2',
      question: '请选择模块',
      multiSelect: true,
      options: [
        { optionId: 'opt-a', name: '模块A', kind: 'allow_once' },
        { optionId: 'opt-b', name: '模块B', kind: 'allow_once' },
      ],
      createdAt: 1000,
    };

    await sm.saveMessages('s2', [askMsg]);

    sm.answerPermission('s2', 'req-q2', ['opt-b', 'opt-a']);
    await sm.flushMessageWrites('s2');

    const messages = sm.getMessages('s2');
    const updated = messages.find((m) => m.kind === 'ask_user' && m.requestId === 'req-q2');
    if (updated && updated.kind === 'ask_user') {
      expect(updated.answeredOptionId).toBe('opt-b');
      expect(updated.answeredOptionIds).toEqual(['opt-b', 'opt-a']);
    }
  });
});
