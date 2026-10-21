// @vitest-environment jsdom

/**
 * 提问卡「自定义回答」走原生通道还是降级的**真源回归**。
 *
 * 事故（2026-10-01）：该判定此前是 PermissionSheet 就地硬编码的一串
 * `engine === '…'`（kimi/claude/codex/opencode/omp-rpc），dsh 接入时漏项 ——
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
import PermissionSheet from './PermissionSheet';

function askMsg(): UnifiedMessage {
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

function seed(engine: EngineId): string {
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
        messages: [askMsg()],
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

  it('★ antigravity（unsupported）：维持降级 —— 不带 note 应答 + 原文排进队列', async () => {
    const sessionId = seed('antigravity');
    const calls: Array<{ note?: string }> = [];
    vi.stubGlobal('cyberslots', {
      sessionAnswerPermission: (req: { note?: string }) => {
        calls.push(req);
        return Promise.resolve();
      },
    });

    const { enqueued } = await submitNote(sessionId, '我的自定义回答');

    expect(calls[0]?.note, '不支持的引擎不得把 note 当原生答案上送').toBeUndefined();
    expect(enqueued, '降级路径必须把原文排进队列').toBe(1);
  });

  it('★ 真源谓词逐格：六家 native / agy 不支持 / 未知引擎保守判否', () => {
    for (const e of ['kimi', 'codex', 'opencode', 'omp-rpc', 'claude', 'dsh'] as const) {
      expect(engineSupportsAskUserFreeText(e), `${e} 应支持自由文本`).toBe(true);
    }
    expect(engineSupportsAskUserFreeText('antigravity')).toBe(false);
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
