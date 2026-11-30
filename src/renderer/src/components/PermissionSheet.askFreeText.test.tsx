// @vitest-environment jsdom

/**
 * 提问卡「自定义回答」走原生通道还是降级的**真源回归**。
 *
 * 事故（2026-10-01）：该判定此前是 PermissionSheet 就地硬编码的一串
 * `engine === '…'`（kimi/claude/codex/opencode/omp），dsh 接入时漏项 ——
 * 用户在 dsh 会话敲自定义回答被降级成「取消提问 + 原文排进发送队列」，卡片显示
 * 「已跳过」、引擎侧报 `ask_user_question failed`，而 `DshAdapter` 其实完整消费
 * `custom`。本用例把「dsh 必须走原生通道」钉死，并反向钉住「不支持的引擎仍走降级」。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { engineSupportsAskUserFreeText } from '@shared/engineCapabilities';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import PermissionSheet from './PermissionSheet';

function askMsg(): Extract<UnifiedMessage, { kind: 'ask_user' }> {
  return {
    id: 'ask-1',
    kind: 'ask_user',
    createdAt: Date.now(),
    turnId: 1,
    requestId: 'req-ask-1',
    question: '选哪个？',
    options: [
      { optionId: 'opt-1', name: 'A', kind: 'allow_once' },
      { optionId: 'opt-2', name: '跳过', kind: 'reject_once' },
    ],
  };
}

function seed(engine: EngineId, msg: UnifiedMessage = askMsg()): string {
  const sessionId = `test-note-${engine}`;
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        title: 'test',
        cwd: 'D:\\test',
        chatMode: 'work',
        engine,
        status: 'awaiting',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as unknown as SessionMeta,
    ],
    ui: {
      [sessionId]: {
        messages: [msg],
        models: { current: engine, available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
      },
    },
    snoozedDecisions: {},
    queues: {},
  });
  return sessionId;
}

/** 渲染提问卡 → 在自定义回答输入行敲字并回车 → 返回该会话的队列快照。 */
async function submitNote(sessionId: string, text: string): Promise<{ enqueued: number }> {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => {
    root.render(<PermissionSheet sessionId={sessionId} />);
  });
  const input = host.querySelector<HTMLInputElement>('input');
  expect(input, '提问卡必须渲染自定义回答输入行').not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input!, text);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await act(async () => {
    root.unmount();
  });
  return { enqueued: (useChatStore.getState().queues[sessionId] ?? []).length };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('提问卡自定义回答：原生通道 vs 降级（单一真源 = engineCapabilities.askUserFreeText）', () => {
  it('★ dsh（本次事故正主）：自定义回答走原生通道带 note，且**不进**发送队列', async () => {
    const sessionId = seed('dsh');
    const calls: Array<{ sessionId: string; requestId: string; note?: string }> = [];
    vi.stubGlobal('cyberslots', {
      sessionAnswerPermission: (req: { sessionId: string; requestId: string; note?: string }) => {
        calls.push(req);
        return Promise.resolve();
      },
    });

    const { enqueued } = await submitNote(sessionId, '我的自定义回答');

    // 事故形态：旧实现会走降级（answer(无 note) + enqueueTo）—— 这里必须两样都不成立。
    expect(calls, 'dsh 必须走原生通道（带 note）').toEqual([
      { sessionId, requestId: 'req-ask-1', note: '我的自定义回答' },
    ]);
    expect(enqueued, 'dsh 的原生作答不得排进发送队列').toBe(0);
  });

  it('★ 真源谓词逐格：六家 native / 未知引擎保守判否', () => {
    for (const e of ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh'] as const) {
      expect(engineSupportsAskUserFreeText(e), `${e} 应支持自由文本`).toBe(true);
    }
    expect(engineSupportsAskUserFreeText(undefined)).toBe(false);
    expect(engineSupportsAskUserFreeText('newbie')).toBe(false);
  });

  it('★ 源码断言：PermissionSheet 的自定义回答门控必须调用 engineSupportsAskUserFreeText', () => {
    // 保留的 4 处源码断言之一：collectCapabilityConsumed 只扫 `capabilities?.<bit>`
    // 快照位正则，而 askUserFreeText 不是快照位、本文件全文零 capabilities 字样 ——
    // 只靠能力面门禁抓不到「渲染层改回硬编码引擎名」这条回归。本断言是唯一守卫：
    // 退回 `engine === '…'` 手写名单即红。
    const src = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/PermissionSheet.tsx'),
      'utf8',
    );
    expect(src, '门控调用缺失 —— 自定义回答可能已退回硬编码引擎名单').toContain(
      'engineSupportsAskUserFreeText(',
    );
    // 可失败性自检：把调用换回硬编码形态后，同一判据必须不再命中（证明断言不是恒真）。
    expect(src.replaceAll('engineSupportsAskUserFreeText(', 'legacyFreeTextEngine('), '可失败性自检失效').not.toContain(
      'engineSupportsAskUserFreeText(',
    );
  });
});

/**
 * 自由文本「原值提交」（M10 P2）：必填校验用 trim 副本，**提交值不裁** ——
 * 首尾空白与多行 editor 正文必须原样到达 `sessionAnswerPermission`（再原样进
 * Pi 的 `extension_ui_response.value`，见 PiAdapter 用例）。
 */
describe('提问卡自定义回答：原值提交（不裁首尾空白 / 保留多行）', () => {
  function stubAnswer(): Array<{ sessionId: string; requestId: string; note?: string }> {
    const calls: Array<{ sessionId: string; requestId: string; note?: string }> = [];
    vi.stubGlobal('cyberslots', {
      sessionAnswerPermission: (req: { sessionId: string; requestId: string; note?: string }) => {
        calls.push(req);
        return Promise.resolve();
      },
    });
    return calls;
  }

  it('★ 首尾空白原值上送（不裁成 "padded answer"）', async () => {
    const sessionId = seed('pi');
    const calls = stubAnswer();
    await submitNote(sessionId, '  padded answer  ');
    expect(calls).toEqual([{ sessionId, requestId: 'req-ask-1', note: '  padded answer  ' }]);
  });

  it('★ 纯空白不算作答（必填校验走 trim 副本，且不会把空白串当回答上送）', async () => {
    const sessionId = seed('pi');
    const calls = stubAnswer();
    const { enqueued } = await submitNote(sessionId, '   ');
    expect(calls, '纯空白不得被当作自定义回答提交').toEqual([]);
    expect(enqueued, '纯空白也不该进降级队列').toBe(0);
  });

  it('★ editor 多行 prefill：多行框承载原文，提交值逐字节保真', async () => {
    const prefill = 'Line 1\n  indented line 2\n\nLine 4\n';
    const sessionId = seed('pi', { ...askMsg(), requestId: 'req-multi', prefill });
    const calls = stubAnswer();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} />);
    });
    // 多行内容必须用多行框承载（单行 input 的 value 清洗会吞掉换行）。
    const field = host.querySelector<HTMLTextAreaElement>('textarea');
    expect(field, '多行 prefill 必须渲染 textarea').not.toBeNull();
    expect(field!.value).toBe(prefill);

    const sendBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('发送') || b.textContent?.includes('Send'),
    );
    expect(sendBtn, '预填非空 → 发送按钮可用').toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });
    expect(calls).toEqual([{ sessionId, requestId: 'req-multi', note: prefill }]);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('★ 请求级 allowFreeText:false 时隐藏自由文本输入框，不再无条件渲染 input/textarea', async () => {
    const sessionId = seed('omp', { ...askMsg(), requestId: 'req-no-ft', allowFreeText: false });
    stubAnswer();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} />);
    });

    expect(host.querySelector('input')).toBeNull();
    expect(host.querySelector('textarea')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('★ 主进程拒收自由文本时：不乐观写入 noteAskUserAnswer（卡片保持待答），保留输入草稿并弹出 Toast', async () => {
    const sessionId = seed('omp', { ...askMsg(), requestId: 'req-reject-ft', allowFreeText: true });
    vi.stubGlobal('cyberslots', {
      sessionAnswerPermission: () =>
        Promise.reject(new Error("Error invoking remote method 'session:answerPermission': Error: 当前提问不支持自由文本回答")),
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} />);
    });

    const input = host.querySelector<HTMLInputElement>('input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'keep my draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    // 卡片仍未定格为 answeredOptionId='__note__'，草稿仍保留在 input 中
    const card = useChatStore
      .getState()
      .ui[sessionId]?.messages.find((m) => m.kind === 'ask_user' && m.requestId === 'req-reject-ft');
    expect(card && card.kind === 'ask_user' ? card.answeredOptionId : undefined).toBeUndefined();
    expect(card && card.kind === 'ask_user' ? card.answeredNote : undefined).toBeUndefined();
    expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('keep my draft');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('★ 非原生自由文本引擎降级入队：enqueueTo 返回 false 或抛错时不答复卡片、不清空输入并显式告警；answer 失败时回滚已入队项', async () => {
    const origEnqueue = useChatStore.getState().enqueueTo;
    const origRemove = useChatStore.getState().removeQueued;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // 1) enqueueTo 返回 false → 不调用 sessionAnswerPermission、不标 answeredOptionId、保留草稿、弹 warn Toast
      const sessionId = seed('newbie' as unknown as EngineId, { ...askMsg(), requestId: 'req-fb-false', allowFreeText: true });
      const answerSpy = vi.fn(async () => undefined);
      const enqueueFalse = vi.fn(async () => false);
      const removeSpy = vi.fn();
      vi.stubGlobal('cyberslots', { sessionAnswerPermission: answerSpy });
      useToastStore.setState({ active: null });
      useChatStore.setState({ enqueueTo: enqueueFalse as never, removeQueued: removeSpy as never });

      await act(async () => {
        root.render(<PermissionSheet sessionId={sessionId} />);
      });
      const input = host.querySelector<HTMLInputElement>('input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(input, 'preserve-on-false');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      expect(enqueueFalse).toHaveBeenCalledTimes(1);
      expect(answerSpy).not.toHaveBeenCalled();
      expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('preserve-on-false');
      expect(useToastStore.getState().active?.kind).toBe('warn');

      // 2) enqueueTo 抛错 → 同样保留输入且不调用 sessionAnswerPermission
      useToastStore.setState({ active: null });
      const enqueueReject = vi.fn(async () => {
        throw new Error('outbox rejected');
      });
      useChatStore.setState({ enqueueTo: enqueueReject as never });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(enqueueReject).toHaveBeenCalledTimes(1);
      expect(answerSpy).not.toHaveBeenCalled();
      expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('preserve-on-false');
      expect(useToastStore.getState().active?.kind).toBe('warn');

      // 3) enqueueTo 成功但 sessionAnswerPermission 抛错 → 回滚 removeQueued、保留输入
      useToastStore.setState({ active: null });
      const enqueueOk = vi.fn(async () => true);
      const answerFail = vi.fn(async () => {
        throw new Error('answer ipc failed');
      });
      vi.stubGlobal('cyberslots', { sessionAnswerPermission: answerFail });
      useChatStore.setState({ enqueueTo: enqueueOk as never, removeQueued: removeSpy as never });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(enqueueOk).toHaveBeenCalledTimes(1);
      expect(answerFail).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('preserve-on-false');
      expect(useToastStore.getState().active?.kind).toBe('warn');
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      useChatStore.setState({ enqueueTo: origEnqueue, removeQueued: origRemove });
      useToastStore.setState({ active: null });
    }
  });
});
