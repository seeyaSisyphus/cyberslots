// @vitest-environment jsdom
/**
 * 提问卡自定义回答的**乐观回显**保真（M10 P2 收口）。
 *
 * `answerPermissionTo` 在 permission.resolved 回推前先就地定格卡面：`answeredNote`
 * 必须与主进程落库（SessionManager）、fold（messageFold）以及引擎收到的
 * `extension_ui_response.value` 同源 —— 首尾空白与 editor 多行正文都不得被裁剪。
 * 空值判定（`__note__` / `__cancelled__` 哨兵）另用 trim 副本，纯空白仍不算作答。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { useChatStore } from './chatStore';

const SID = 's-answer-note';

type AskUser = Extract<UnifiedMessage, { kind: 'ask_user' }>;

function askMsg(requestId: string): AskUser {
  return {
    kind: 'ask_user',
    id: `ask-${requestId}`,
    turnId: 1,
    requestId,
    question: '名字？',
    options: [],
    createdAt: 1000,
  };
}

beforeEach(() => {
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionAnswerPermission: vi.fn(async () => undefined),
  };
  useChatStore.setState({ ui: {} });
});

/** 渲染层已有一张提问卡 → 走乐观应答 → 返回该卡的最新状态。 */
async function answer(requestId: string, note?: string): Promise<AskUser | undefined> {
  useChatStore.setState({
    ui: { [SID]: { messages: [askMsg(requestId)] } } as never,
  });
  await useChatStore.getState().answerPermissionTo(SID, requestId, undefined, note);
  const msg = (useChatStore.getState().ui[SID]?.messages ?? []).find(
    (m) => m.kind === 'ask_user' && m.requestId === requestId,
  );
  return msg as AskUser | undefined;
}

describe('chatStore.answerPermissionTo 自定义回答乐观回显', () => {
  it('★ 首尾空白原值回显（不裁成 "Draft answer"），哨兵仍 __note__', async () => {
    const msg = await answer('q1', '  Draft answer  ');
    expect(msg?.answeredNote).toBe('  Draft answer  ');
    expect(msg?.answeredOptionId).toBe('__note__');
  });

  it('★ editor 多行正文逐字节保真', async () => {
    const multiline = 'Line 1\n  缩进行\n\nLine 4\n';
    const msg = await answer('q2', multiline);
    expect(msg?.answeredNote).toBe(multiline);
    expect(msg?.answeredOptionId).toBe('__note__');
  });

  it('纯空白不算作答：不写 answeredNote，哨兵为 __cancelled__', async () => {
    const msg = await answer('q3', '   ');
    expect(msg?.answeredNote).toBeUndefined();
    expect(msg?.answeredOptionId).toBe('__cancelled__');
  });
});
