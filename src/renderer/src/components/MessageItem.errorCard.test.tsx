/**
 * @vitest-environment jsdom
 *
 * 报错卡信息分层渲染锚点（桌面端）。
 *
 * 覆盖本次新增的三层结构：
 *   ① 卡面 —— message 恒显；来源徽标 / 错误码 / HTTP 状态仅在**有值**时渲染
 *   ② 就地展开 —— 「查看原文」按钮只在**有 raw** 时出现，展开后显示脱敏正文
 *   ③ 向后兼容 —— 无 detail 的旧消息（含存量历史）必须**逐字节维持旧观感**
 *
 * 关键防退化点：`detail` 全空时不得出现空 meta 行或空展开区（点了没反应的入口
 * 比没有入口更糟）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

const errMsg = (extra: Partial<Extract<UnifiedMessage, { kind: 'error' }>> = {}): UnifiedMessage =>
  ({
    kind: 'error',
    id: 'e1',
    turnId: 1,
    message: 'invalid_request_error: temperature must be <= 2',
    createdAt: 1,
    ...extra,
  }) as UnifiedMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-err" />);
  });
  return host;
}

/** 点按「查看原文」并等待状态落地。 */
async function toggleRaw(el: HTMLElement): Promise<void> {
  const btn = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('查看原文'));
  expect(btn, '应存在「查看原文」按钮').toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('报错卡 · 向后兼容（存量历史消息）', () => {
  it('无 detail：只有 message，不渲染徽标/meta/原文入口', async () => {
    const el = await render(errMsg());
    expect(el.textContent).toContain('temperature must be <= 2');
    // 不得出现任何新增 UI
    expect(el.textContent).not.toContain('查看原文');
    expect(el.textContent).not.toContain('上游服务');
    expect(el.querySelector('pre')).toBeNull();
    // ★ meta 行的**存在性**断言（不能只断文本 —— 空 div 的 textContent 是空串，
    //   `not.toContain` 对「空 meta 行」恒真，是审核实测确认过的假绿形态）。
    expect(el.querySelector('[data-testid="error-meta"]')).toBeNull();
  });

  it('detail 全为无效值：同样不渲染新增 UI（防「空 meta 行」）', async () => {
    const el = await render(errMsg({ detail: {} }));
    expect(el.textContent).toContain('temperature must be <= 2');
    expect(el.textContent).not.toContain('查看原文');
    expect(el.querySelector('[data-testid="error-meta"]')).toBeNull();
  });

  it('★ 仅 status 时 meta 行必须存在（判据真源在 @shared/errorDetail）', async () => {
    const el = await render(errMsg({ detail: { status: 500 } }));
    const meta = el.querySelector('[data-testid="error-meta"]');
    expect(meta, '仅 status 也必须渲染 meta 行').toBeTruthy();
    expect(meta!.textContent).toContain('HTTP 500');
  });
});

describe('报错卡 · 卡面 meta 行', () => {
  it('来源徽标 + 错误码 + HTTP 状态三者齐显', async () => {
    const el = await render(
      errMsg({ detail: { source: 'provider', code: 'invalid_request_error', status: 400 } }),
    );
    expect(el.textContent).toContain('上游服务');
    expect(el.textContent).toContain('invalid_request_error');
    expect(el.textContent).toContain('HTTP 400');
  });

  it('三态来源各自映射到「用户该去查什么」的文案', async () => {
    for (const [source, label] of [
      ['provider', '上游服务'],
      ['engine', '引擎'],
      ['client', '本程序'],
    ] as const) {
      act(() => root.unmount());
      host.remove();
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

  it('只有 source 时 meta 行仍渲染（来源本身是有效诊断信息）', async () => {
    const el = await render(errMsg({ detail: { source: 'engine' } }));
    expect(el.textContent).toContain('引擎');
  });
});

describe('报错卡 · 原文展开', () => {
  const withRaw = (over: Partial<{ text: string; chars: number; truncated: boolean }> = {}) =>
    errMsg({
      detail: {
        source: 'provider',
        status: 422,
        raw: { text: '{"error":{"message":"bad temperature"}}', chars: 34, truncated: false, ...over },
      },
    });

  it('有 raw 才给入口；点击前正文不可见（默认折叠）', async () => {
    const el = await render(withRaw());
    expect(el.textContent).toContain('查看原文');
    // 折叠态：正文不在 DOM 里（Collapsible 未挂载子树）
    expect(el.textContent).not.toContain('bad temperature');
  });

  it('点击后就地展开脱敏正文，按钮文案翻转为「收起原文」', async () => {
    const el = await render(withRaw());
    await toggleRaw(el);
    expect(el.textContent).toContain('bad temperature');
    expect(el.textContent).toContain('收起原文');
    expect(el.querySelector('pre')).toBeTruthy();
  });

  it('截断态显示「共 N 字符」提示（诚实告知只看到头部摘录）', async () => {
    const el = await render(withRaw({ chars: 25_000, truncated: true }));
    expect(el.textContent).toContain('25000');
    expect(el.textContent).toContain('头部摘录');
  });

  it('未截断不显示规模提示（不制造无谓噪音）', async () => {
    const el = await render(withRaw({ truncated: false }));
    expect(el.textContent).not.toContain('头部摘录');
  });

  it('无 raw 时不给入口（杜绝「点了展开一片空白」）', async () => {
    const el = await render(errMsg({ detail: { source: 'engine', code: 'crash' } }));
    expect(el.textContent).not.toContain('查看原文');
    expect(el.querySelector('pre')).toBeNull();
  });

  it('raw.text 为空串时不给入口', async () => {
    const el = await render(
      errMsg({ detail: { raw: { text: '', chars: 0, truncated: false } } }),
    );
    expect(el.textContent).not.toContain('查看原文');
  });
});

describe('报错卡 · 与重试行共存', () => {
  it('★ 重试当前任务调用原生 continue（回落逻辑在 store 内，组件不再分支）', async () => {
    const continueSpy = vi.spyOn(useChatStore.getState(), 'continueTurn').mockResolvedValue(true);
    try {
      const el = await render(errMsg({ retry: { attempt: 3, maxAttempts: 3, exhausted: true } }));
      const btn = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('重试当前任务'));
      expect(btn, '应存在「重试当前任务」按钮').toBeTruthy();
      await act(async () => {
        btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(continueSpy).toHaveBeenCalledWith('s-err');
    } finally {
      continueSpy.mockRestore();
    }
  });

  it('★ store.continueTurn：原生不可续时回落发送文本「继续」', async () => {
    const sendSpy = vi.spyOn(useChatStore.getState(), 'sendPromptTo').mockResolvedValue(undefined as never);
    const prev = (window as unknown as { cyberslots?: unknown }).cyberslots;
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...(prev as object | undefined),
      sessionContinue: vi.fn().mockResolvedValue(false),
    };
    try {
      expect(await useChatStore.getState().continueTurn('s-err')).toBe(false);
      expect(sendSpy).toHaveBeenCalledWith('s-err', '继续');
    } finally {
      (window as unknown as { cyberslots?: unknown }).cyberslots = prev;
      sendSpy.mockRestore();
    }
  });

  it('重试态与原文入口互不干扰（同一张卡内共存）', async () => {
    const el = await render(
      errMsg({
        detail: { source: 'provider', status: 500, raw: { text: 'boom body', chars: 9, truncated: false } },
        retry: { attempt: 3, maxAttempts: 3, exhausted: true },
      }),
    );
    // 重试行（文案来自 i18n errorRetryCurrent / errorRetryExhausted）
    expect(el.textContent).toContain('重试当前任务');
    expect(el.textContent).toContain('3 次');
    // 原文入口
    expect(el.textContent).toContain('查看原文');
    await toggleRaw(el);
    expect(el.textContent).toContain('boom body');
  });
});

describe('报错卡 · KAP 会话占用接管', () => {
  it('40931 卡片提供二次确认接管入口，确认后调用 IPC', async () => {
    const takeover = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: { sessionTakeover: typeof takeover } }).cyberslots = {
      sessionTakeover: takeover,
    };
    const el = await render(errMsg({ detail: { source: 'engine', code: 'session-occupied' } }));

    const open = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('接管会话'));
    expect(open, '40931 卡应提供接管入口').toBeTruthy();
    await act(async () => {
      open!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.textContent).toContain('确认接管');

    const confirm = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('确认接管'));
    expect(confirm, '二次确认按钮应出现').toBeTruthy();
    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(takeover).toHaveBeenCalledWith('s-err');
  });
});
