// @vitest-environment jsdom
/**
 * 移动端 UserMessageBubble 对 webDebugCard（4 类调试卡 + 真实消息 + disp- 与 steer- 桥接气泡）渲染回归。
 */
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebDebugCard } from '@shared/types';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, RemoteQueueConsumedItem } from '../rpc/protocol';
import type { QueuedMessage } from '../store/remoteStore';
import { useQueueTransitions } from '../pages/session/useQueueTransitions';
import { MessageBubble } from './MessageBubble';

const roots: Root[] = [];

beforeEach(() => {
  useI18nStore.getState().setLocale('zh');
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function renderBubble(msg: Extract<RemoteMessage, { kind: 'user' }>, previews?: string[]): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageBubble msg={msg} previews={previews} />);
  });
  return host;
}

describe('移动端 MessageBubble · webDebugCard 魔法贴卡同构渲染', () => {
  it.each([
    ['console', '控制台 · 3 条', ['[error] ReferenceError']],
    ['network', '网络 · 22 条', ['GET https://demo-app.example.com/api 500']],
    ['storage', '存储 · 2 条', ['auth_token']],
    ['mixed', '控制台+网络 · 5 条', ['[error] fail', 'POST /api 500']],
  ] as const)('渲染 %s 类型调试卡摘要并折叠原始报告，气泡采用 p-2.5 实体块环带', async (kind, expectedTitle, summary) => {
    const rawReport = `RAW_${kind.toUpperCase()}_REPORT_BODY_ONLY_IN_DETAILS`;
    const card: WebDebugCard = {
      kind,
      url: 'https://demo-app.example.com/ui',
      n: kind === 'console' ? 3 : kind === 'network' ? 22 : kind === 'storage' ? 2 : 5,
      prompt: '查这个异常',
      summary: [...summary],
    };
    const host = await renderBubble(
      {
        kind: 'user',
        id: `m-${kind}`,
        turnId: 1,
        text: rawReport,
        createdAt: 1,
        webDebugCard: card,
      },
      ['data:image/png;base64,AAA'],
    );

    const cardEl = host.querySelector(`[data-web-debug-card="${kind}"]`);
    expect(cardEl).not.toBeNull();
    expect(cardEl!.textContent).toContain(expectedTitle);
    expect(cardEl!.textContent).toContain('https://demo-app.example.com/ui');
    expect(cardEl!.textContent).toContain('查这个异常');
    expect(cardEl!.textContent).toContain(summary[0]);

    // 原始报告折叠在 <details><pre> 内，且气泡主干绝不重复铺原文
    const details = cardEl!.querySelector('details');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(details!.querySelector('summary')?.textContent).toBe('查看原始报告');
    expect(details!.querySelector('pre')?.textContent).toBe(rawReport);

    // 气泡外层使用 p-2.5（实体块环带），且图片容器带 mb-2
    const bubble = cardEl!.parentElement!;
    expect(bubble.className).toContain('p-2.5');
    expect(bubble.className).not.toContain('px-3');
    const imgWrap = bubble.querySelector('img')?.parentElement;
    expect(imgWrap?.className).toContain('mb-2');
  });

  it('useQueueTransitions 产出的 disp-* 与 steer-* 桥接气泡均保留 webDebugCard 并渲染摘要卡', async () => {
    const netCard: WebDebugCard = { kind: 'network', url: 'https://demo-app.example.com', n: 9, prompt: '出队查接口' };
    const steerCard: WebDebugCard = { kind: 'console', url: 'https://demo-app.example.com', n: 4, prompt: '引导查报错' };
    let capturedPending: RemoteMessage[] = [];

    function Harness({
      queue,
      consumed,
    }: {
      queue: QueuedMessage[];
      consumed?: RemoteQueueConsumedItem[];
    }): JSX.Element {
      const [pending, setPending] = useState<RemoteMessage[]>([]);
      capturedPending = pending;
      const refs = { windowRef: { current: { items: [] } } } as never;
      useQueueTransitions({
        sessionId: 's-mob-bridge',
        queue,
        consumedQueuedList: consumed,
        dismissConsumedQueued: vi.fn(),
        setPending,
        refs,
        syncState: 'idle',
      });
      return (
        <div>
          {pending.map((m) => (
            <MessageBubble key={m.id} msg={m} />
          ))}
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 初始挂载：含一条正在 steer 的 synced 队列项
    const steeringItem: QueuedMessage = {
      id: 'q-steer',
      text: 'RAW_STEER_DUMP',
      createdAt: 100,
      steering: true,
      synced: true,
      webDebugCard: steerCard,
    };
    await act(async () => {
      root.render(<Harness queue={[steeringItem]} consumed={[]} />);
    });

    // 1) steer 项从队列消失 → 产出 steer-q-steer 桥接气泡且携带 webDebugCard
    // 2) 同时收到 consumed 项 → 产出 disp-q-disp 桥接气泡且携带 webDebugCard
    await act(async () => {
      root.render(
        <Harness
          queue={[]}
          consumed={[{ id: 'q-disp', text: 'RAW_DISP_DUMP', webDebugCard: netCard }]}
        />,
      );
    });

    expect(capturedPending.map((m) => m.id)).toEqual(['steer-q-steer', 'disp-q-disp']);
    expect(host.querySelector('[data-web-debug-card="console"]')?.textContent).toContain('控制台 · 4 条');
    expect(host.querySelector('[data-web-debug-card="network"]')?.textContent).toContain('网络 · 9 条');
  });
});
