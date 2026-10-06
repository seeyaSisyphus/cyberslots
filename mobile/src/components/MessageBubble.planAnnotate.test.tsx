/**
 * @vitest-environment jsdom
 *
 * PlanDocCard 批注重审（codex/opencode/antigravity/dsh 的计划正文卡）：
 * 计划正文卡没有可结束的挂起审批卡，重审退化为「发一条批注消息」——
 * 必须带 nonce（服务端强制校验）且失败不静默（批注还回草稿）。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { SessionIdContext } from './sessionScope';
import { client, useRemoteStore } from '../store/remoteStore';
import type { RemoteMessage } from '../rpc/protocol';

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function planMsg(): Extract<RemoteMessage, { kind: 'text' }> {
  return {
    kind: 'text',
    id: 'msg-plan-1',
    turnId: 1,
    text: '# 实施计划\n\n1. 第一步\n2. 第二步',
    streaming: false,
    createdAt: 1000,
    planDoc: true,
  };
}

async function render(ui: JSX.Element): Promise<{ host: HTMLElement; root: ReturnType<typeof createRoot> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(ui); });
  return { host, root };
}

describe('PlanDocCard 批注重审', () => {
  it('底部有默认展开的批注输入框；填写后出现重审按钮', async () => {
    const { host, root } = await render(
      <SessionIdContext.Provider value="ses-plan">
        <MessageBubble msg={planMsg()} canReviewPlan />
      </SessionIdContext.Provider>,
    );
    const ta = host.querySelector('textarea');
    expect(ta, '计划卡必须默认展开批注输入框').toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta!, '把第二步拆细');
      ta!.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });
    const btn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations'),
    );
    expect(btn, '有批注内容后必须出现重审按钮').toBeTruthy();
    root.unmount();
    host.remove();
  });

  it('提交：带 nonce 发 session.send（文本含批注），成功后清空输入框', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    useRemoteStore.setState({ toast: null });
    const { host, root } = await render(
      <SessionIdContext.Provider value="ses-plan">
        <MessageBubble msg={planMsg()} canReviewPlan />
      </SessionIdContext.Provider>,
    );
    const ta = host.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta, '把第二步拆细');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });
    const btn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations'),
    )!;
    await act(async () => { btn.click(); await delay(20); });
    expect(callSpy).toHaveBeenCalledWith(
      'session.send',
      expect.objectContaining({ sessionId: 'ses-plan', text: expect.stringContaining('把第二步拆细'), nonce: expect.any(String) }),
      expect.anything(),
    );
    // 成功后输入框清空
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('失败（非忙拒）：批注还回草稿且提示，不静默丢失', async () => {
    const { RpcError } = await import('../rpc/client');
    const callSpy = vi.spyOn(client, 'call').mockRejectedValue(new RpcError(-32602, 'invalid_params') as never);
    const { host, root } = await render(
      <SessionIdContext.Provider value="ses-plan">
        <MessageBubble msg={planMsg()} canReviewPlan />
      </SessionIdContext.Provider>,
    );
    const ta = host.querySelector('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta, '把第二步拆细');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await delay(10);
    });
    const btn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations'),
    )!;
    await act(async () => { btn.click(); await delay(20); });
    // 批注原文落回会话草稿（用户回输入框可直接重发）
    expect(useRemoteStore.getState().drafts['ses-plan'] ?? '').toContain('把第二步拆细');
    callSpy.mockRestore();
    root.unmount();
    host.remove();
  });

  it('未注入门控（泳道/子代理转录）不渲染批注 UI（防 session.send 4004 失败）', async () => {
    const { host, root } = await render(
      <SessionIdContext.Provider value="ses-race-role">
        <MessageBubble msg={planMsg()} />
      </SessionIdContext.Provider>,
    );
    expect(host.querySelector('textarea'), '未门控不得渲染批注输入框').toBeNull();
    expect(
      Array.from(host.querySelectorAll('button')).some((b) => b.textContent?.includes('根据批注重审方案') || b.textContent?.includes('Re-review with annotations')),
      '未门控不得渲染重审按钮',
    ).toBe(false);
    root.unmount();
    host.remove();
  });
});

