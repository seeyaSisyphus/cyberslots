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

  it('★ 首尾空白原值落库：answeredNote 不裁，adapter 收到的也是原文', async () => {
    const sm = makeSM();
    const { answerCalls } = injectSession(sm, 's3', 'pi');
    await sm.saveMessages('s3', [
      {
        kind: 'ask_user',
        id: 'ask-3',
        turnId: 1,
        requestId: 'req-q3',
        question: '名字？',
        options: [],
        createdAt: 1000,
      },
    ]);

    sm.answerPermission('s3', 'req-q3', undefined, '  Draft answer  ');
    await sm.flushMessageWrites('s3');

    expect(answerCalls).toEqual([{ requestId: 'req-q3', optionId: undefined, note: '  Draft answer  ' }]);
    const updated = sm.getMessages('s3').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q3');
    if (updated && updated.kind === 'ask_user') {
      // 落库/回显与引擎收到的值同源（原文），哨兵仍是 __note__。
      expect(updated.answeredNote).toBe('  Draft answer  ');
      expect(updated.answeredOptionId).toBe('__note__');
    }
  });

  it('★ editor 多行原值落库：换行与行内缩进逐字节保真', async () => {
    const sm = makeSM();
    const { answerCalls } = injectSession(sm, 's4', 'pi');
    await sm.saveMessages('s4', [
      {
        kind: 'ask_user',
        id: 'ask-4',
        turnId: 1,
        requestId: 'req-q4',
        question: '改一下正文',
        options: [],
        createdAt: 1000,
      },
    ]);

    const multiline = 'Line 1\n  indented line 2\n\nLine 4\n';
    sm.answerPermission('s4', 'req-q4', undefined, multiline);
    await sm.flushMessageWrites('s4');

    expect(answerCalls).toEqual([{ requestId: 'req-q4', optionId: undefined, note: multiline }]);
    const updated = sm.getMessages('s4').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q4');
    if (updated && updated.kind === 'ask_user') {
      expect(updated.answeredNote).toBe(multiline);
      expect(updated.answeredOptionId).toBe('__note__');
    }
  });

  it('纯空白不算回答：不落 answeredNote/__note__（取消语义交给适配器与 resolved 折叠）', async () => {
    const sm = makeSM();
    const { answerCalls } = injectSession(sm, 's5', 'pi');
    await sm.saveMessages('s5', [
      {
        kind: 'ask_user',
        id: 'ask-5',
        turnId: 1,
        requestId: 'req-q5',
        question: '名字？',
        options: [],
        createdAt: 1000,
      },
    ]);

    sm.answerPermission('s5', 'req-q5', undefined, '   ');
    await sm.flushMessageWrites('s5');

    // 原文仍透传给适配器（由适配器判定空白 = cancelled）；落库侧不写空白回答。
    expect(answerCalls).toEqual([{ requestId: 'req-q5', optionId: undefined, note: '   ' }]);
    const updated = sm.getMessages('s5').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q5');
    if (updated && updated.kind === 'ask_user') {
      expect(updated.answeredNote).toBeUndefined();
      expect(updated.answeredOptionId).toBeUndefined();
    }
  });
});
