// @vitest-environment jsdom
/**
 * SessionCard 错误卡双态分流回归（引擎失败 ≠ 回合失败）：
 * - 未应答回合（尾部 user 后无 turn_end）→ 「重试」走 retryLast；
 * - 已应答 / 纯启动失败（user 之前已有 turn_end，或尾部无 user）→
 *   「重连引擎」走 sessionWarmUp，绝不调用 retryLast（重复提问事故锚点：
 *   引擎握手超时后点重试把用户上一条提问原样再发一遍）。
 * - hasUnansweredUserTurn 纯函数边界：空 / 无 user / user 后 error（未应答）/
 *   user 前 turn_end（已应答）/ 多轮混合。
 */

import type { Mock } from 'vitest';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard, { hasUnansweredUserTurn } from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-retry-1',
  engine: 'kimi',
  title: '错误分流测试',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'error',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

const msg = (m: Partial<UnifiedMessage> & { kind: UnifiedMessage['kind']; id: string }): UnifiedMessage =>
  m as UnifiedMessage;

/** 已应答形态：user → turn_end →（启动失败的）error。 */
const answeredFlow: UnifiedMessage[] = [
  msg({ kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 100 }),
  msg({ kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: 200 }),
  msg({ kind: 'error', id: 'e1', turnId: 0, message: '会话启动失败: 握手超时', createdAt: 300 }),
];

/** 未应答形态：user → error（回合内报错，无任何 turn_end）。 */
const unansweredFlow: UnifiedMessage[] = [
  msg({ kind: 'user', id: 'u1', turnId: 1, text: '第一问', createdAt: 100 }),
  msg({ kind: 'error', id: 'e1', turnId: 1, message: 'provider 5xx', createdAt: 200 }),
];

async function mountCard(meta: SessionMeta, messages: UnifiedMessage[]): Promise<HTMLDivElement> {
  useChatStore.setState({
    ui: { [meta.id]: { hydrated: true, messages } as unknown as SessionUiState },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<SessionCard meta={meta} column="inbox" selected={false} hydrate={true} />);
  });
  return container;
}

/** 错误卡动作按钮（红色小按钮，位于 err/10 横幅内）。 */
function actionButton(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('div.border-err\\/30 button');
}

describe('hasUnansweredUserTurn 纯函数', () => {
  it('空 / undefined / 无 user → false（无从重试）', () => {
    expect(hasUnansweredUserTurn(undefined)).toBe(false);
    expect(hasUnansweredUserTurn([])).toBe(false);
    expect(hasUnansweredUserTurn([msg({ kind: 'turn_end', id: 'te', turnId: 1, stopReason: 'end_turn' })])).toBe(false);
  });

  it('user 后无 turn_end（含尾部 error）→ true（未应答，可重试提问）', () => {
    expect(hasUnansweredUserTurn(unansweredFlow)).toBe(true);
    expect(hasUnansweredUserTurn([msg({ kind: 'user', id: 'u', turnId: 1, text: '问' })])).toBe(true);
  });

  it('user 之前已有 turn_end（error 收尾同样算已应答）→ false', () => {
    expect(hasUnansweredUserTurn(answeredFlow)).toBe(false);
    // error 回合不产统计行（messageFold 契约），但上一轮 turn_end 仍在 → 已应答。
    expect(
      hasUnansweredUserTurn([
        msg({ kind: 'user', id: 'u1', turnId: 1, text: '一', createdAt: 1 }),
        msg({ kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'error', createdAt: 2 }),
        msg({ kind: 'user', id: 'u2', turnId: 2, text: '二', createdAt: 3 }),
        msg({ kind: 'error', id: 'e2', turnId: 2, message: 'boom', createdAt: 4 }),
      ]),
    ).toBe(true); // u2 之后到尾部没有 turn_end → u2 未应答
  });

  it('多轮混合：尾部是 turn_end → false；再补一条 user → true', () => {
    const twoTurns = [
      msg({ kind: 'user', id: 'u1', turnId: 1, text: '一' }),
      msg({ kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn' }),
      msg({ kind: 'user', id: 'u2', turnId: 2, text: '二' }),
      msg({ kind: 'turn_end', id: 'te2', turnId: 2, stopReason: 'end_turn' }),
    ];
    expect(hasUnansweredUserTurn(twoTurns)).toBe(false);
    expect(hasUnansweredUserTurn([...twoTurns, msg({ kind: 'user', id: 'u3', turnId: 3, text: '三' })])).toBe(true);
  });
});

describe('SessionCard 错误卡双态分流', () => {
  let retryLastMock: Mock;
  let warmUpMock: Mock;

  beforeEach(() => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    retryLastMock = vi.fn().mockResolvedValue(true);
    warmUpMock = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionWarmUp: warmUpMock,
    };
    useChatStore.setState(initialState, true);
    const originalSettings = useChatStore.getState().settings;
    useChatStore.setState({
      settings: originalSettings ? { ...originalSettings, language: 'zh' } : null,
      ui: {},
      sending: {},
      dispatching: {},
      queues: {},
      cancelling: {},
      retryLast: retryLastMock,
    });
  });

  afterEach(async () => {
    for (const r of roots) {
      await act(async () => {
        r.unmount();
      });
    }
    roots.length = 0;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    delete (window as unknown as { cyberslots?: unknown }).cyberslots;
    useChatStore.setState(initialState, true);
  });

  it('未应答回合：显示「重试」按钮，点击调用 retryLast（原行为保持）', async () => {
    const container = await mountCard(mockMeta(), unansweredFlow);
    const btn = actionButton(container);
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('重试');
    expect(btn?.textContent).not.toContain('重连引擎');

    await act(async () => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(retryLastMock).toHaveBeenCalledWith('s-retry-1');
    expect(warmUpMock).not.toHaveBeenCalled();
  });

  it('已应答错误（启动失败）：显示「重连引擎」，点击走 sessionWarmUp 绝不 retryLast', async () => {
    const container = await mountCard(mockMeta(), answeredFlow);
    const btn = actionButton(container);
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('重连引擎');
    expect(btn?.textContent).not.toContain('重试');

    await act(async () => {
      btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(warmUpMock).toHaveBeenCalledWith('s-retry-1');
    // 核心锚点：引擎握手失败后点按钮不得把旧提问再发一遍。
    expect(retryLastMock).not.toHaveBeenCalled();
  });

  it('错误消息未入水合流（竞态）：无消息 → 守卫倾向「重连」侧', async () => {
    const container = await mountCard(mockMeta(), []);
    const btn = actionButton(container);
    // lastError 对空流返回 null → 错误横幅不渲染（meta.status=error 但无 err 行），
    // 无按钮可点 = 无重复发送路径。
    expect(btn).toBeNull();
    expect(retryLastMock).not.toHaveBeenCalled();
  });

  it('错误消息在流内但尾部无 user（如引擎自发回合失败）→ 重连引擎', async () => {
    const container = await mountCard(mockMeta(), [
      msg({ kind: 'user', id: 'u1', turnId: 1, text: '一', createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: 2 }),
      msg({ kind: 'error', id: 'e1', turnId: 5, message: 'engine-exited', createdAt: 3 }),
    ]);
    const btn = actionButton(container);
    expect(btn?.textContent).toContain('重连引擎');
  });
});
