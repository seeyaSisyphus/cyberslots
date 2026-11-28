/**
 * @vitest-environment jsdom
 *
 * MessageBubble / PlanDocCard / StreamPane · Worktree 实施回归单测：
 *  - P0-2：awaiting 审批挂起态下，主会话 ctx.busy=true 但 ctx.planActionBusy=false，
 *          PlanDocCard「在 Worktree 中实施」必须保持可点击并传入 (msg.id, msg.planExitRequestId)，
 *          同时普通「按此计划实施」仍按 busy 禁用；worktreeBusy=true 时全部按钮（含批注重审）禁用并显示 BrandSpinner；
 *  - P1-5：StreamPane 外层注入 StreamRenderCtxContext value={null}，阻断主会话 context 穿透到嵌套子代理转录 / 泳道；
 *          直接向 MessageBubble 传入 props 时优先级高于 context。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { MessageBubble } from './MessageBubble';
import { SessionIdContext } from './sessionScope';
import { StreamPane } from './StreamPane';
import { buildRenderItems, StreamRenderCtxContext } from './streamContext';

function makePlanMessage(
  patch: Partial<Extract<RemoteMessage, { kind: 'text' }>> = {},
): Extract<RemoteMessage, { kind: 'text' }> {
  return {
    kind: 'text',
    id: 'msg-plan-wt-1',
    turnId: 1,
    text: '# 实现方案\n\n- 第 1 步',
    streaming: false,
    createdAt: 1000,
    planDoc: true,
    planExitRequestId: 'req-exit-9',
    ...patch,
  };
}

describe('MessageBubble / StreamPane · Plan Worktree 回归', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      await act(async () => {
        r.unmount();
      });
      root = null;
    }
    host.remove();
    vi.restoreAllMocks();
  });

  it('awaiting 态（busy=true、planActionBusy=false）不误禁用「在 Worktree 中实施」，并传入 (msg.id, msg.planExitRequestId)', async () => {
    const onImplementInWorktree = vi.fn();
    const onImplement = vi.fn();
    const msg = makePlanMessage();

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionIdContext.Provider value="sess-await">
          <StreamRenderCtxContext.Provider
            value={{
              busy: true,
              awaiting: true,
              planActionBusy: false,
              planWorktreeBusy: false,
              canReviewPlan: true,
              onImplementPlan: onImplement,
              onImplementPlanInWorktree: onImplementInWorktree,
            }}
          >
            <MessageBubble
              msg={msg}
              busy
              canReviewPlan
              onImplementPlan={onImplement}
            />
          </StreamRenderCtxContext.Provider>
        </SessionIdContext.Provider>,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const wtBtn = buttons.find((b) => b.textContent?.includes('在 Worktree 中实施'));
    const implBtn = buttons.find((b) => b.textContent?.includes('按此计划实施'));

    expect(wtBtn).toBeDefined();
    expect(wtBtn?.disabled).toBe(false);
    expect(implBtn?.disabled).toBe(true);

    await act(async () => {
      wtBtn!.click();
    });
    expect(onImplementInWorktree).toHaveBeenCalledWith('msg-plan-wt-1', 'req-exit-9');
  });

  it('worktreeBusy=true 时禁用 Worktree 钮、展示 BrandSpinner，并同时禁用「根据批注重审方案」', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    const msg = makePlanMessage();

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionIdContext.Provider value="sess-wt-busy">
          <StreamRenderCtxContext.Provider
            value={{
              busy: false,
              planActionBusy: true,
              planWorktreeBusy: true,
              canReviewPlan: true,
              onImplementPlan: vi.fn(),
              onImplementPlanInWorktree: vi.fn(),
            }}
          >
            <MessageBubble msg={msg} canReviewPlan onImplementPlan={vi.fn()} />
          </StreamRenderCtxContext.Provider>
        </SessionIdContext.Provider>,
      );
    });

    const ta = host.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, '把第二条再细化');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const wtBusyBtn = buttons.find((b) => b.textContent?.includes('正在准备隔离区'));
    const reviewBtn = buttons.find((b) => b.textContent?.includes('根据批注重审方案'));
    const implBtn = buttons.find((b) => b.textContent?.includes('按此计划实施'));

    expect(wtBusyBtn?.disabled).toBe(true);
    expect(wtBusyBtn?.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(reviewBtn?.disabled).toBe(true);
    expect(implBtn?.disabled).toBe(true);

    await act(async () => {
      reviewBtn!.click();
      await Promise.resolve();
    });
    expect(callSpy).not.toHaveBeenCalled();
  });

  it('StreamPane 阻断外层 StreamRenderCtxContext 穿透，嵌套子代理 PlanDocCard 不渲染主会话 Worktree 入口', async () => {
    const leakedFn = vi.fn();
    const msg = makePlanMessage({ id: 'msg-subagent-plan' });
    const items = buildRenderItems([msg]);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionIdContext.Provider value="sess-parent">
          <StreamRenderCtxContext.Provider
            value={{
              busy: false,
              planActionBusy: false,
              planWorktreeBusy: false,
              onImplementPlanInWorktree: leakedFn,
            }}
          >
            <StreamPane items={items} ctx={{ sessionEngine: 'codex', busy: false }} scrollKey="sub-1" />
          </StreamRenderCtxContext.Provider>
        </SessionIdContext.Provider>,
      );
    });

    expect(host.textContent).not.toContain('在 Worktree 中实施');
    expect(leakedFn).not.toHaveBeenCalled();
  });

  it('MessageBubble 直接传入的 props（onImplementPlanInWorktree / planWorktreeBusy / planActionBusy）优先于 context', async () => {
    const ctxFn = vi.fn();
    const propFn = vi.fn();
    const msg = makePlanMessage({ id: 'msg-override', planExitRequestId: 'req-prop-7' });

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionIdContext.Provider value="sess-override">
          <StreamRenderCtxContext.Provider
            value={{
              busy: true,
              planActionBusy: true,
              planWorktreeBusy: true,
              onImplementPlanInWorktree: ctxFn,
            }}
          >
            <MessageBubble
              msg={msg}
              busy
              onImplementPlanInWorktree={propFn}
              planWorktreeBusy={false}
              planActionBusy={false}
            />
          </StreamRenderCtxContext.Provider>
        </SessionIdContext.Provider>,
      );
    });

    const wtBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('在 Worktree 中实施'),
    );
    expect(wtBtn?.disabled).toBe(false);

    await act(async () => {
      wtBtn!.click();
    });
    expect(propFn).toHaveBeenCalledWith('msg-override', 'req-prop-7');
    expect(ctxFn).not.toHaveBeenCalled();
  });
});
