// @vitest-environment jsdom
/**
 * 回归验证：协议兼容性降级 / 未认证 CLI 提醒不得挂到每个对话窗口顶部
 * （保留在全局齿轮小黄点、设置页诊断卡与一次性 Toast，避免遮挡对话内容区）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ChatView from './ChatView';

const roots: Root[] = [];

describe('ChatView does not render per-conversation compat banner', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('omits engine-compat-banner inside conversation even when compatAudit and uncertified cliVersions exist', async () => {
    const sessionId = 'test-session-no-compat-banner';
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'No Compat Banner Test',
          cwd: '/tmp/test',
          chatMode: 'work',
          engine: 'dsh',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
      compatAudit: {
        logFile: '/tmp/compat.jsonl',
        engines: {
          dsh: [{ kind: 'unknown-event', detail: 'turn.ended.before-start', count: 3, firstTs: 1, lastTs: 10 }],
        },
      },
      cliVersions: {
        versions: [{ engine: 'dsh', current: '9.9.9-uncertified', state: 'current', channel: 'npm' }],
        updating: [],
        queued: [],
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<ChatView sessionId={sessionId} />);
    });

    expect(host.querySelector('[data-testid="engine-compat-banner"]')).toBeNull();
  });
});
