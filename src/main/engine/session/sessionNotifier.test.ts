import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { maybeNotify, notifyGoalComplete, notifySessionError, notifyTaskComplete } from './sessionNotifier';

const meta: SessionMeta = {
  id: 's1',
  title: '会话',
  engine: 'kimi',
  cwd: '',
  chatMode: 'work',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
  pinned: false,
  sidechat: false,
};

function hostWith(messages: UnifiedMessage[]) {
  const notify = vi.fn();
  const host = {
    settings: { get: () => ({ notifications: { taskComplete: true, question: true, error: true } }) },
    notify,
    getMessages: () => messages,
    deferredCompletion: new Set<string>(),
  };
  return { host, notify };
}

const questionEvent = (requestId: string, extra: Partial<Extract<EngineEvent, { type: 'permission.request' }>> = {}) =>
  ({
    type: 'permission.request',
    turnId: 1,
    requestId,
    isQuestion: true,
    title: '确认？',
    options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    ...extra,
  }) as EngineEvent;

const askUser = (requestId: string, extra: Partial<Extract<UnifiedMessage, { kind: 'ask_user' }>> = {}): UnifiedMessage =>
  ({
    kind: 'ask_user',
    id: `ask-${requestId}`,
    turnId: 1,
    requestId,
    question: '确认？',
    options: [],
    createdAt: 1,
    ...extra,
  }) as UnifiedMessage;

describe('maybeNotify permission.request 同 surface 去重', () => {
  it('无同 requestId 卡片时通知一次', () => {
    const { host, notify } = hostWith([]);
    maybeNotify(host, meta, questionEvent('q1'), () => false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'question', requestId: 'q1' }));
  });

  it('同 requestId 未答卡重放不重复通知', () => {
    const { host, notify } = hostWith([askUser('q1')]);
    maybeNotify(host, meta, questionEvent('q1'), () => false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('已答旧卡重放仍是 duplicate（不重复弹卡）', () => {
    const { host, notify } = hostWith([askUser('q1', { answeredOptionId: 'a', resolvedAt: 2 })]);
    maybeNotify(host, meta, questionEvent('q1'), () => false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('显式 reopen（返回上一题）可重新通知；普通重放仍不重复（桌面/移动同口径）', () => {
    const { host, notify } = hostWith([askUser('q1', { answeredOptionId: 'a', resolvedAt: 2 })]);
    maybeNotify(host, meta, questionEvent('q1', { reopen: true }), () => false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'question', requestId: 'q1' }));

    // 同一已答卡不带 reopen 的重放：折叠层与远程审批同样视为 duplicate。
    maybeNotify(host, meta, questionEvent('q1'), () => false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('同 requestId 的原位 background/blocking 升级只通知一次', () => {
    const { host, notify } = hostWith([askUser('q1', { blocking: true })]);
    maybeNotify(host, meta, questionEvent('q1', { background: true, blocking: false }), () => false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('不同 requestId 仍正常通知', () => {
    const { host, notify } = hostWith([askUser('q2')]);
    maybeNotify(host, meta, questionEvent('q1'), () => false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('非提问审批的重放同样按 requestId 去重', () => {
    const permissionMessage = {
      kind: 'permission',
      id: 'perm-q1',
      turnId: 1,
      requestId: 'q1',
      title: '审批',
      options: [],
      createdAt: 1,
    } as UnifiedMessage;
    const { host, notify } = hostWith([permissionMessage]);
    maybeNotify(host, meta, questionEvent('q1', { isQuestion: false }), () => false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('derivedKind === "xagent" 子会话静默跳过全部桌面通知（避免不可点孤儿通知与重复弹窗）', () => {
    const { host, notify } = hostWith([]);
    const xagentMeta: SessionMeta = {
      ...meta,
      id: 'child-xagent-1',
      parentId: 's1',
      derivedKind: 'xagent',
      title: 'Subagent (reviewer)',
    };

    maybeNotify(host, xagentMeta, questionEvent('x-q1', { origin: 'browser', isQuestion: false }), () => false);
    maybeNotify(host, xagentMeta, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, () => false);
    maybeNotify(host, xagentMeta, { type: 'error', turnId: 1, message: 'boom', source: 'engine' }, () => false);
    maybeNotify(host, xagentMeta, { type: 'turn.retry.exhausted', turnId: 1, retryId: 'r-1', attempts: 3, message: 'fail' }, () => false);
    notifyGoalComplete(host, xagentMeta, 'finish goal');
    notifyTaskComplete(host, xagentMeta);
    notifySessionError(host, xagentMeta, 'err');

    expect(notify).not.toHaveBeenCalled();

    // 对照：普通会话同一事件正常触发通知
    maybeNotify(host, meta, questionEvent('normal-q1'), () => false);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
