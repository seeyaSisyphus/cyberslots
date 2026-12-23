import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ask-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  return sm;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId = 'kimi'): { answerCalls: unknown[] } {
  const answerCalls: unknown[] = [];
  const adapter = makeFakeEngineAdapter({
    answerPermission: (requestId, optionId, note) => {
      answerCalls.push({ requestId, optionId, note });
    },
    dispose: async () => undefined,
  });
  sessionManagerSeam(sm).sessions.set(
    id,
    createTestLiveSession(makeTestSessionMeta(id, engine, { modelId: 'deepseek-chat' }), { adapter }),
  );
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
    await sm.answerPermission('s1', 'req-q1', undefined, '我手写的自定义回答');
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

    await sm.answerPermission('s2', 'req-q2', ['opt-b', 'opt-a']);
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

    await sm.answerPermission('s3', 'req-q3', undefined, '  Draft answer  ');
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
    await sm.answerPermission('s4', 'req-q4', undefined, multiline);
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

    await sm.answerPermission('s5', 'req-q5', undefined, '   ');
    await sm.flushMessageWrites('s5');

    // 原文仍透传给适配器（由适配器判定空白 = cancelled）；落库侧不写空白回答。
    expect(answerCalls).toEqual([{ requestId: 'req-q5', optionId: undefined, note: '   ' }]);
    const updated = sm.getMessages('s5').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q5');
    if (updated && updated.kind === 'ask_user') {
      expect(updated.answeredNote).toBeUndefined();
      expect(updated.answeredOptionId).toBeUndefined();
    }
  });

  it('★ 主进程统一闸门：allowFreeText:false 的 ask_user 卡提交自由文本时抛错拒收，零适配器调用、零落库，随后选合法选项正常完成', async () => {
    const sm = makeSM();
    const { answerCalls } = injectSession(sm, 's6', 'omp');
    await sm.saveMessages('s6', [
      {
        kind: 'ask_user',
        id: 'ask-6',
        turnId: 1,
        requestId: 'req-q6',
        question: '确认执行？',
        allowFreeText: false,
        options: [
          { optionId: 'yes', name: '是', kind: 'allow_once' },
          { optionId: 'no', name: '否', kind: 'reject_once' },
        ],
        createdAt: 1000,
      },
    ]);

    expect(() => sm.answerPermission('s6', 'req-q6', undefined, '随便输点自由文本')).toThrow(
      /不支持自由文本|free-text/i,
    );
    await sm.flushMessageWrites('s6');

    expect(answerCalls).toHaveLength(0);
    const afterReject = sm.getMessages('s6').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q6');
    if (afterReject && afterReject.kind === 'ask_user') {
      expect(afterReject.answeredNote).toBeUndefined();
      expect(afterReject.answeredOptionId).toBeUndefined();
      expect(afterReject.resolvedAt).toBeUndefined();
    }

    // 随后改选合法选项 yes 正常透传并落库
    await sm.answerPermission('s6', 'req-q6', 'yes');
    await sm.flushMessageWrites('s6');
    expect(answerCalls).toEqual([{ requestId: 'req-q6', optionId: 'yes', note: undefined }]);
    const afterValid = sm.getMessages('s6').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q6');
    if (afterValid && afterValid.kind === 'ask_user') {
      expect(afterValid.answeredOptionId).toBe('yes');
      expect(afterValid.answeredNote).toBeUndefined();
    }
  });

  it('★ 适配器层本地拒收抛错时（即便旧卡缺 allowFreeText 字段），主进程也不得提前落库污染 answeredNote/__note__', async () => {
    const sm = makeSM();
    injectSession(sm, 's7', 'omp');
    const live = sessionManagerSeam(sm).sessions.get('s7')!;
    let attempts = 0;
    live.adapter!.answerPermission = (requestId: string, optionId?: string | string[], note?: string) => {
      attempts += 1;
      if (note) {
        throw new Error('This question does not accept free-text input.');
      }
      void requestId;
      void optionId;
    };
    await sm.saveMessages('s7', [
      {
        kind: 'ask_user',
        id: 'ask-7',
        turnId: 1,
        requestId: 'req-q7',
        question: '旧卡无 allowFreeText',
        options: [{ optionId: 'A', name: 'A', kind: 'allow_once' }],
        createdAt: 1000,
      },
    ]);

    expect(() => sm.answerPermission('s7', 'req-q7', undefined, 'illegal note')).toThrow(/free-text/);
    await sm.flushMessageWrites('s7');
    expect(attempts).toBe(1);
    const card = sm.getMessages('s7').find((m) => m.kind === 'ask_user' && m.requestId === 'req-q7');
    if (card && card.kind === 'ask_user') {
      expect(card.answeredOptionId).toBeUndefined();
      expect(card.answeredNote).toBeUndefined();
    }
  });

  it('★ 异步表单提交失败时不落库、不掩盖错误；在途重复点击 ignored 时不覆写原答案', async () => {
    const sm = makeSM();
    injectSession(sm, 's8', 'opencode');
    const live = sessionManagerSeam(sm).sessions.get('s8')!;
    let resolveFirst!: (v: { ok: boolean }) => void;
    let callIdx = 0;
    live.adapter!.answerPermission = (_req, optId) => {
      callIdx += 1;
      if (callIdx === 1) {
        return Promise.resolve({ ok: false, error: new Error('HTTP 500 boom') });
      }
      if (callIdx === 2) {
        return new Promise((res) => {
          resolveFirst = res;
        });
      }
      // 并发第三次（模拟提交在途时重复点击 B）直接 ignored
      void optId;
      return { ok: false, ignored: true };
    };
    await sm.saveMessages('s8', [
      {
        kind: 'ask_user',
        id: 'ask-8',
        turnId: 1,
        requestId: 'frm_gate#0',
        question: '确认提交？',
        options: [
          { optionId: 'a', name: 'A', kind: 'allow_once' },
          { optionId: 'b', name: 'B', kind: 'allow_once' },
        ],
        createdAt: 1000,
      },
    ]);

    // 1) 异步失败 → Promise reject，卡片保持未答（重载/水合亦不残留 answeredOptionId）
    await expect(sm.answerPermission('s8', 'frm_gate#0', 'a')).rejects.toThrow('HTTP 500 boom');
    await sm.flushMessageWrites('s8');
    const afterFail = sm.getMessages('s8').find((m) => m.kind === 'ask_user' && m.requestId === 'frm_gate#0');
    if (afterFail && afterFail.kind === 'ask_user') {
      expect(afterFail.answeredOptionId).toBeUndefined();
      expect(afterFail.resolvedAt).toBeUndefined();
    }

    // 2) 重试 A 在途 + 重复点 B 被 ignored → A 成功后只落库 'a'，绝不被 'b' 覆盖
    const pFirst = sm.answerPermission('s8', 'frm_gate#0', 'a');
    await Promise.resolve();
    const pDup = sm.answerPermission('s8', 'frm_gate#0', 'b');
    await expect(Promise.resolve(pDup)).resolves.toBeUndefined();
    // 尚未落库
    const mid = sm.getMessages('s8').find((m) => m.kind === 'ask_user' && m.requestId === 'frm_gate#0');
    if (mid && mid.kind === 'ask_user') {
      expect(mid.answeredOptionId).toBeUndefined();
    }
    resolveFirst({ ok: true });
    await pFirst;
    await sm.flushMessageWrites('s8');
    const done = sm.getMessages('s8').find((m) => m.kind === 'ask_user' && m.requestId === 'frm_gate#0');
    expect(done).toMatchObject({ kind: 'ask_user', answeredOptionId: 'a' });
  });

  it('★ 会话经 error 状态、turnOpen 收尾与 pendingDispatchAbort 清零后必唤醒 addEngineIdleListener', async () => {
    const sm = makeSM();
    injectSession(sm, 's9', 'opencode');
    const idleFired = vi.fn();
    sm.addEngineIdleListener('opencode', idleFired);

    // 进入运行态后经 error 终结
    sessionManagerSeam(sm).onEngineEvent('s9', { type: 'session.status', status: 'running' });
    sessionManagerSeam(sm).onEngineEvent('s9', { type: 'turn.started', turnId: 1 });
    expect(idleFired).not.toHaveBeenCalled();

    // session.status='error' 与 turn.ended 依次收口，turnOpen 清零后才算无 blocker → 触发空闲监听
    sessionManagerSeam(sm).onEngineEvent('s9', { type: 'session.status', status: 'error' });
    sessionManagerSeam(sm).onEngineEvent('s9', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(idleFired).toHaveBeenCalledTimes(1);
  });
});
