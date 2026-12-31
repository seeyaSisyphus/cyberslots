// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  orderApprovalOptionsForCompactCard,
  splitPermissionSheetOptions,
} from '@shared/approvalOptions';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import PermissionSheet from './PermissionSheet';

const roots: Root[] = [];
const initialState = useChatStore.getState();

function seedPerm(sessionId: string, options: Extract<UnifiedMessage, { kind: 'permission' }>['options']) {
  const msg: UnifiedMessage = {
    id: `perm-${sessionId}`,
    kind: 'permission',
    createdAt: 1,
    turnId: 1,
    requestId: `browser:${sessionId}`,
    origin: 'browser',
    title: '[浏览器] 输入 #p (10 字符)',
    options,
  };
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        title: 't',
        cwd: '/ws',
        chatMode: 'work',
        engine: 'kimi',
        status: 'awaiting',
        createdAt: 1,
        updatedAt: 1,
      } as unknown as SessionMeta,
    ],
    ui: {
      [sessionId]: {
        messages: [msg],
        models: { current: 'kimi', available: [] },
        modes: { current: 'yolo', available: ['default', 'yolo'], planMode: false },
        commands: [],
      } as never,
    },
    snoozedDecisions: {},
  });
}

describe('approvalOptions 统一拆分与排序契约', () => {
  it('splitPermissionSheetOptions 将 allow_session_all 隔离到 elevated 且主行保持 1/2/3=允许/本会话/拒绝', () => {
    const split4 = splitPermissionSheetOptions([
      { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
      { optionId: 'allow_session', name: '本会话允许该源站', kind: 'allow_always' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
    ]);
    expect(split4.primary.map((p) => [p.shortcutKey, p.option.optionId])).toEqual([
      [1, 'allow'],
      [2, 'allow_session'],
      [3, 'reject'],
    ]);
    expect(split4.elevated.map((e) => e.optionId)).toEqual(['allow_session_all']);

    const split3 = splitPermissionSheetOptions([
      { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
    ]);
    expect(split3.primary.map((p) => [p.shortcutKey, p.option.optionId])).toEqual([
      [1, 'allow'],
      [2, 'reject'],
    ]);
    expect(split3.elevated.map((e) => e.optionId)).toEqual(['allow_session_all']);

    expect(
      orderApprovalOptionsForCompactCard([
        { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
        { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
      ]).map((o) => o.optionId),
    ).toEqual(['allow', 'allow_session_all', 'reject']);
  });
});

describe('PermissionSheet 顶级分层视觉与快捷键隔离', () => {
  beforeEach(() => {
    useChatStore.setState(initialState, true);
  });

  afterEach(() => {
    act(() => {
      while (roots.length > 0) roots.pop()?.unmount();
    });
    document.body.innerHTML = '';
  });

  it('主行显示 1/2/3 且按风险分层配色，allow_session_all 独立隔离在下方弱红区且无数字角标', async () => {
    const answerSpy = vi.fn().mockResolvedValue(undefined);
    const prevBridge = (window as unknown as { cyberslots?: unknown }).cyberslots;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(typeof prevBridge === 'object' && prevBridge ? prevBridge : {}),
      sessionAnswerPermission: answerSpy,
    };
    try {
      seedPerm('s-sheet-tier', [
        { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
        { optionId: 'allow_session', name: '本会话允许在 http://127.0.0.1:8941 输入敏感字段', kind: 'allow_always' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
        {
          optionId: 'allow_session_all',
          name: '本会话允许全部',
          kind: 'allow_always',
          description: '换会话后失效',
        },
      ]);

      const el = document.createElement('div');
      document.body.appendChild(el);
      const root = createRoot(el);
      roots.push(root);
      await act(async () => {
        root.render(<PermissionSheet sessionId="s-sheet-tier" />);
      });

      const buttons = Array.from(el.querySelectorAll('button'));
      const byText = (label: string) => buttons.find((b) => b.textContent?.includes(label))!;
      const allowOnce = byText('本次允许');
      const allowSession = byText('本会话允许在 http://127.0.0.1:8941 输入敏感字段');
      const reject = byText('拒绝');
      const allowAll = byText('本会话允许全部');

      expect(allowOnce.querySelector('kbd')?.textContent).toBe('1');
      expect(allowSession.querySelector('kbd')?.textContent).toBe('2');
      expect(reject.querySelector('kbd')?.textContent).toBe('3');
      expect(allowAll.querySelector('kbd')).toBeNull();

      expect(allowOnce.className).toContain('bg-accent');
      expect(allowOnce.className).toContain('text-white');
      expect(allowSession.className).toContain('bg-accent/15');
      expect(allowSession.className).toContain('text-ink');
      expect(reject.className).toContain('bg-ink/5');
      expect(reject.className).not.toContain('border-line');
      expect(allowAll.className).toContain('bg-err/10');
      expect(allowAll.className).toContain('text-err');
      expect(allowAll.className.split(/\s+/)).not.toContain('w-full');

      await act(async () => {
        allowAll.click();
      });
      expect(answerSpy).toHaveBeenCalledWith({
        sessionId: 's-sheet-tier',
        requestId: 'browser:s-sheet-tier',
        optionId: 'allow_session_all',
      });
    } finally {
      (window as unknown as { cyberslots?: unknown }).cyberslots = prevBridge;
    }
  });
});
