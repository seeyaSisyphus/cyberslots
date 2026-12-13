/**
 * @vitest-environment jsdom
 *
 * 报错卡信息分层渲染锚点（移动端）—— 与桌面 `MessageItem.errorCard.test.tsx` **同构**。
 *
 * 双端同构是本次改动的核心约束：同一故障在手机上必须能看到与桌面**相同的信息量**
 * （来源/错误码/HTTP 状态/原文摘录）。刻意不对称的只有呈现细节（展开区高度上限、
 * 无「复制原文」按钮），不涉及信息本身 —— 那类差异不在本文件断言范围。
 *
 * 防退化重点：无 detail 的旧消息必须维持旧观感（RPC 投影对存量消息不带 detail）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { StreamRenderCtxContext, findActiveRetryCardId, type StreamRenderContext } from './streamContext';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const errMsg = (extra: Partial<Extract<RemoteMessage, { kind: 'error' }>> = {}): RemoteMessage =>
  ({
    kind: 'error',
    id: 'e1',
    turnId: 1,
    message: 'invalid_request_error: temperature must be <= 2',
    createdAt: 1,
    ...extra,
  }) as RemoteMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: RemoteMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageBubble msg={msg} />);
  });
  return host;
}

async function toggleRaw(el: HTMLElement): Promise<void> {
  const btn = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('查看原文'));
  expect(btn, '应存在「查看原文」按钮').toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  // jsdom 无 navigator.language，初始 locale 会落到 en —— 显式钉中文，
  // 否则断言的是英文文案（与桌面端测试同口径）。
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机报错卡 · 向后兼容', () => {
  it('无 detail：只有 message，不渲染新增 UI', async () => {
    const el = await render(errMsg());
    expect(el.textContent).toContain('temperature must be <= 2');
    expect(el.textContent).not.toContain('查看原文');
    expect(el.querySelector('pre')).toBeNull();
    // ★ meta 行的**存在性**断言（不能只断文本 —— 空 div 的 textContent 是空串，
    //   `not.toContain` 对「空 meta 行」恒真，是审核实测确认过的假绿形态）。
    expect(el.querySelector('[data-testid="error-meta"]')).toBeNull();
  });

  it('★ 仅 status 时 meta 行必须存在（与桌面同判据，信息量不得分叉）', async () => {
    const el = await render(errMsg({ detail: { status: 500 } }));
    const meta = el.querySelector('[data-testid="error-meta"]');
    expect(meta, '仅 status 也必须渲染 meta 行').toBeTruthy();
    expect(meta!.textContent).toContain('HTTP 500');
  });
});

describe('手机报错卡 · 卡面 meta 行', () => {
  it('来源徽标 + 错误码 + HTTP 状态三者齐显（与桌面同信息量）', async () => {
    const el = await render(
      errMsg({ detail: { source: 'provider', code: 'invalid_request_error', status: 400 } }),
    );
    expect(el.textContent).toContain('上游服务');
    expect(el.textContent).toContain('invalid_request_error');
    expect(el.textContent).toContain('HTTP 400');
  });

  it('三态来源文案与桌面逐字一致', async () => {
    for (const [source, label] of [
      ['provider', '上游服务'],
      ['engine', '引擎'],
      ['client', '本程序'],
    ] as const) {
      act(() => root.unmount());
      host.remove();
      useI18nStore.setState({ locale: 'zh' });
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      const el = await render(errMsg({ detail: { source } }));
      expect(el.textContent, `${source} 应显示 ${label}`).toContain(label);
    }
  });
  it('★ cause 优先 source：引擎配置只显示一个徽标，不再出现「本程序」', async () => {
    const el = await render(
      errMsg({
        detail: {
          source: 'client',
          cause: 'engine-config',
          impact: 'blocking',
          phase: 'config',
          code: 'claude.config.corrupt',
        },
      }),
    );
    expect(el.textContent).toContain('引擎配置');
    expect(el.textContent).not.toContain('本程序');
  });
});

describe('手机报错卡 · 原文展开', () => {
  const withRaw = (over: Partial<{ text: string; chars: number; truncated: boolean }> = {}) =>
    errMsg({
      detail: {
        source: 'provider',
        status: 422,
        raw: { text: '{"error":{"message":"bad temperature"}}', chars: 34, truncated: false, ...over },
      },
    });

  it('默认折叠，点击后就地展开脱敏正文', async () => {
    const el = await render(withRaw());
    expect(el.textContent).toContain('查看原文');
    expect(el.textContent).not.toContain('bad temperature');
    await toggleRaw(el);
    expect(el.textContent).toContain('bad temperature');
    expect(el.textContent).toContain('收起原文');
    expect(el.querySelector('pre')).toBeTruthy();
  });

  it('截断态显示「共 N 字符」提示', async () => {
    const el = await render(withRaw({ chars: 25_000, truncated: true }));
    expect(el.textContent).toContain('25000');
    expect(el.textContent).toContain('头部摘录');
  });

  it('★ 未截断不显示规模提示（与桌面同判据；缺此负例则移动端判据退化无守卫）', async () => {
    const el = await render(withRaw({ truncated: false }));
    expect(el.textContent).not.toContain('头部摘录');
  });

  it('无 raw 时不给入口', async () => {
    const el = await render(errMsg({ detail: { source: 'engine', code: 'crash' } }));
    expect(el.textContent).not.toContain('查看原文');
  });
});

describe('手机报错卡 · 防溢出契约不被破坏', () => {
  it('超长原文展开后仍在防溢出容器内（min-w-0 + anywhere 断行）', async () => {
    const longBody = 'x'.repeat(5000);
    const el = await render(
      errMsg({ detail: { raw: { text: longBody, chars: 5000, truncated: false } } }),
    );
    await toggleRaw(el);
    const card = el.querySelector('.rounded-xl') as HTMLElement;
    expect(card.className).toContain('min-w-0');
    expect(card.className).toContain('max-w-full');
    // 展开区自身也必须可断行（否则长 JSON 撑破 360px 视口）
    const pre = el.querySelector('pre') as HTMLElement;
    expect(pre.className).toContain('[overflow-wrap:anywhere]');
    expect(pre.className).toContain('overflow-auto');
  });
});

describe('手机报错卡 · 自动重试与 429 限流状态（立即重试 / 取消 / 耗尽）', () => {
  let rHost: HTMLDivElement;
  let rRoot: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    useI18nStore.setState({ locale: 'zh' });
    rHost = document.createElement('div');
    document.body.appendChild(rHost);
    rRoot = createRoot(rHost);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => rRoot.unmount());
    rHost.remove();
  });

  async function renderBubble(msg: RemoteMessage, ctx: StreamRenderContext): Promise<HTMLElement> {
    await act(async () => {
      rRoot.render(
        <StreamRenderCtxContext.Provider value={ctx}>
          <MessageBubble msg={msg} />
        </StreamRenderCtxContext.Provider>,
      );
    });
    return rHost;
  }

  it('429 waiting 绑定到当前错误卡时显示限流冷却倒计时、立即重试与取消，非激活卡不展示', async () => {
    const onRetryNow = vi.fn();
    const onCancelRetry = vi.fn();
    const nextAt = Date.now() + 60_000;
    const msg = errMsg({ id: 'err-active', turnId: 1 });
    const otherMsg = errMsg({ id: 'err-older', turnId: 0 });
    const ctx: StreamRenderContext = {
      activeRetryCardId: 'err-active',
      activeRetry: {
        turnId: 1,
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        nextAt,
        reason: 'rate-limit',
        canRetryNow: true,
        message: 'HTTP 429',
      },
      onRetryNow,
      onCancelRetry,
    };

    const el = await renderBubble(msg, ctx);
    expect(el.textContent).toContain('↻ 限流冷却中 1/3 · 60s 后重试');
    const retryNowBtn = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '立即重试');
    const cancelBtn = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消');
    expect(retryNowBtn).toBeTruthy();
    expect(cancelBtn).toBeTruthy();

    await act(async () => {
      retryNowBtn!.click();
      cancelBtn!.click();
    });
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    expect(onCancelRetry).toHaveBeenCalledTimes(1);

    const inactiveEl = await renderBubble(otherMsg, ctx);
    expect(inactiveEl.textContent).not.toContain('限流冷却中');
    expect(inactiveEl.textContent).not.toContain('立即重试');
  });

  it('canRetryNow=false 或 undefined 时隐藏立即重试，429 running 展示恢复重试与取消', async () => {
    const elWait = await renderBubble(errMsg({ id: 'err-1', turnId: 1 }), {
      activeRetryCardId: 'err-1',
      activeRetry: {
        turnId: 1,
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        nextAt: Date.now() + 10_000,
        reason: 'transient',
        canRetryNow: false,
        message: 'retry',
      },
      onCancelRetry: vi.fn(),
    });
    expect(elWait.textContent).toContain('↻ 自动重试 1/3 · 10s');
    expect([...elWait.querySelectorAll('button')].some((b) => b.textContent?.trim() === '立即重试')).toBe(false);
    expect([...elWait.querySelectorAll('button')].some((b) => b.textContent?.trim() === '取消')).toBe(true);

    const elUndef = await renderBubble(errMsg({ id: 'err-undef', turnId: 1 }), {
      activeRetryCardId: 'err-undef',
      activeRetry: {
        turnId: 1,
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        nextAt: Date.now() + 10_000,
        reason: 'transient',
        message: 'engine retry',
      },
      onRetryNow: vi.fn(),
      onCancelRetry: vi.fn(),
    });
    expect([...elUndef.querySelectorAll('button')].some((b) => b.textContent?.trim() === '立即重试')).toBe(false);

    const elRun = await renderBubble(errMsg({ id: 'err-2', turnId: 2 }), {
      activeRetryCardId: 'err-2',
      activeRetry: {
        turnId: 2,
        attempt: 2,
        maxAttempts: 3,
        phase: 'running',
        reason: 'rate-limit',
        message: '429',
      },
      onCancelRetry: vi.fn(),
    });
    expect(elRun.textContent).toContain('↻ 限流冷却完成 2/3 · 执行中…');
    expect([...elRun.querySelectorAll('button')].some((b) => b.textContent?.trim() === '取消')).toBe(true);
  });

  it('提前 exhausted 态显示实际 attempt 次数，findActiveRetryCardId 缺卡时不误绑旧卡', async () => {
    const onContinueErrorTurn = vi.fn();
    const el = await renderBubble(
      errMsg({
        id: 'err-ex',
        turnId: 3,
        retry: { attempt: 1, maxAttempts: 3, exhausted: true, reason: 'rate-limit' },
      }),
      { onContinueErrorTurn },
    );
    expect(el.textContent).toContain('已重试 1 次仍失败');
    expect(el.textContent).not.toContain('已重试 3 次仍失败');
    const continueBtn = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重试当前任务');
    expect(continueBtn).toBeTruthy();
    await act(async () => {
      continueBtn!.click();
    });
    expect(onContinueErrorTurn).toHaveBeenCalledTimes(1);

    expect(
      findActiveRetryCardId([errMsg({ id: 'old-err', turnId: 2 })], {
        turnId: 5,
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        message: '429',
      }),
    ).toBeUndefined();
    expect(
      findActiveRetryCardId([errMsg({ id: 'fallback-err', turnId: 2 })], {
        attempt: 1,
        maxAttempts: 3,
        phase: 'waiting',
        message: '429',
      }),
    ).toBe('fallback-err');
  });
});
