/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

function turnEnd(outputDurationMs: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${outputDurationMs}`,
    turnId: 1,
    stopReason: 'end_turn',
    createdAt: 12_000,
    durationMs: 12_000,
    apiDurationMs: 8_000,
    outputDurationMs,
    usage: { inputTokens: 1_200, outputTokens: 340 },
  };
}

describe('TurnStats · 桌面端纯输出速率', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({ settings: { language: 'zh' }, sessions: [], ui: {} } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  async function render(msg: UnifiedMessage): Promise<void> {
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId="s-rate" />);
    });
  }

  it('优先使用输出区间，不用 API 或回合墙钟作分母', async () => {
    await render(turnEnd(4_000));
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('85.0 t/s');
    expect(text).toContain('12s');
  });

  it('outputDurationMs=0 时保留 token 与用时，但不回退墙钟显示速率', async () => {
    await render(turnEnd(0));
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 与 apiDurationMs 均缺省时不回退墙钟 durationMs 冒算 t/s', async () => {
    await render({
      kind: 'turn_end',
      id: 'te-no-timing',
      turnId: 1,
      stopReason: 'end_turn',
      createdAt: 12_000,
      durationMs: 12_000,
      usage: { inputTokens: 1_200, outputTokens: 340 },
    });
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 缺省而 apiDurationMs 在位时使用 apiDurationMs 计算 t/s', async () => {
    await render({
      kind: 'turn_end',
      id: 'te-api-only',
      turnId: 1,
      stopReason: 'end_turn',
      createdAt: 12_000,
      durationMs: 12_000,
      apiDurationMs: 4_000,
      usage: { inputTokens: 1_200, outputTokens: 340 },
    });
    const text = host.textContent ?? '';
    expect(text).toContain('85.0 t/s');
  });
});

describe('TurnStats · Codex 会话 Provider 目录', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({
      settings: { language: 'zh' },
      sessions: [{ id: 's-provider', engine: 'codex', modelId: 'custom-model', codexProviderId: 'custom' }],
      ui: {},
      codexCatalog: [{ slug: 'custom-model', displayName: 'Global Friendly', efforts: ['low'], defaultEffort: 'low' }],
      codexDefaultEffort: 'low',
      codexProviderCatalogs: {
        custom: {
          providerId: 'custom',
          providerLabel: 'Custom',
          source: 'probe',
          ready: true,
          defaultEffort: 'max',
          models: [{ slug: 'custom-model', displayName: 'Custom Friendly', efforts: ['low', 'max'], defaultEffort: 'max' }],
        },
      },
    } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('旧回合缺快照时使用会话 Provider 的友好名与默认档，不读全局目录', async () => {
    await act(async () => {
      root.render(<MessageItem msg={turnEnd(4_000)} sessionId="s-provider" />);
    });
    const infoButton = host.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(infoButton).not.toBeNull();
    await act(async () => infoButton?.focus());
    expect(host.textContent).toContain('Custom Friendly');
    expect(host.textContent).toContain('Max');
    expect(host.textContent).not.toContain('Global Friendly');
  });
});

describe('TurnStats · 桌面端窄宽自适应从上行 token 换行', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({ settings: { language: 'zh' }, sessions: [], ui: {} } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function installWidthMock(initialWidth: number, itemWidths: number[], prefixWidth = 54): {
    setWidth: (next: number) => void;
    restore: () => void;
  } {
    let width = initialWidth;
    let observerCb: (() => void) | undefined;

    function applyGeometry(): void {
      const container = host.querySelector('.group\\/stats') as HTMLElement | null;
      if (!container) return;
      Object.defineProperty(container, 'clientWidth', { get: () => width, configurable: true });
      const prefix = container.firstElementChild as HTMLElement | null;
      if (prefix) {
        Object.defineProperty(prefix, 'offsetWidth', { value: prefixWidth, configurable: true });
      }
      const items = container.querySelectorAll<HTMLElement>('[data-stat-item]');
      items.forEach((el, idx) => {
        Object.defineProperty(el, 'offsetWidth', { value: itemWidths[idx] ?? 40, configurable: true });
      });
    }

    class MockResizeObserver {
      constructor(cb: () => void) {
        observerCb = cb;
      }
      observe(): void {
        applyGeometry();
        observerCb?.();
      }
      unobserve(): void {}
      disconnect(): void {}
    }

    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    return {
      setWidth: (next: number) => {
        width = next;
        applyGeometry();
        observerCb?.();
      },
      restore: () => {
        globalThis.ResizeObserver = origRO;
      },
    };
  }

  const richTurnEnd = (stopReason: 'end_turn' | 'cancelled' = 'end_turn'): UnifiedMessage => ({
    kind: 'turn_end',
    id: `te-${stopReason}`,
    turnId: 1,
    stopReason,
    createdAt: 12_000,
    durationMs: 256_000,
    outputDurationMs: 81_904,
    usage: { inputTokens: 3_930_000, cachedInputTokens: 3_607_740, outputTokens: 14_800 },
  });

  it('宽度仅放不下「图标 + 统计」时，图标留在首行、从上行 token 起整体换到第二行', async () => {
    // 图标区 54 + 间距 6 + 5项统计(99+46+59+40+33 + 4*19 = 353) = 413 > 375；第二行 353 <= 373 可单行放完
    const mock = installWidthMock(375, [99, 46, 59, 40, 33]);
    try {
      await act(async () => {
        root.render(
          <MessageItem
            msg={richTurnEnd()}
            sessionId="s-wrap"
            conclusionText="最终结论"
            turnCost={{ messageId: 'te-end_turn', cost: 0.45, currency: 'cny' }}
          />,
        );
      });

      const statsRoot = host.querySelector('.group\\/stats') as HTMLElement;
      expect(statsRoot.classList.contains('flex-col')).toBe(true);

      const prefix = statsRoot.firstElementChild as HTMLElement;
      expect(prefix.querySelectorAll('button').length).toBe(3);
      for (const btn of Array.from(prefix.querySelectorAll('button'))) {
        expect(btn.classList.contains('shrink-0')).toBe(true);
      }
      expect(prefix.textContent).not.toContain('↑');

      const rows = Array.from(statsRoot.querySelectorAll('[data-stat-row]'));
      expect(rows).toHaveLength(1);
      const items = Array.from(rows[0]!.querySelectorAll('[data-stat-item]'));
      expect(items.map((el) => el.textContent)).toEqual([
        '↑ 3.93M (91.8%)',
        '↓ 14.8k',
        '180.7 t/s',
        '4m 16s',
        '¥0.45',
      ]);
      for (const item of items) {
        expect(item.classList.contains('whitespace-nowrap')).toBe(true);
      }
    } finally {
      mock.restore();
    }
  });

  it('极窄分栏（292px）按项折行且无行首/行尾悬空点号，变宽后自动恢复单行', async () => {
    const mock = installWidthMock(292, [99, 46, 59, 40, 33]);
    try {
      await act(async () => {
        root.render(
          <MessageItem
            msg={richTurnEnd()}
            sessionId="s-narrow"
            conclusionText="最终结论"
            turnCost={{ messageId: 'te-end_turn', cost: 0.45, currency: 'cny' }}
          />,
        );
      });

      const statsRoot = host.querySelector('.group\\/stats') as HTMLElement;
      expect(statsRoot.classList.contains('flex-col')).toBe(true);

      const rows = Array.from(statsRoot.querySelectorAll('[data-stat-row]'));
      expect(rows).toHaveLength(2);
      expect(Array.from(rows[0]!.querySelectorAll('[data-stat-item]')).map((el) => el.textContent)).toEqual([
        '↑ 3.93M (91.8%)',
        '↓ 14.8k',
        '180.7 t/s',
      ]);
      expect(rows[0]!.querySelectorAll('[data-stat-sep]').length).toBe(2);
      expect(rows[0]!.textContent?.endsWith('·')).toBe(false);

      expect(Array.from(rows[1]!.querySelectorAll('[data-stat-item]')).map((el) => el.textContent)).toEqual([
        '4m 16s',
        '¥0.45',
      ]);
      expect(rows[1]!.querySelectorAll('[data-stat-sep]').length).toBe(1);
      expect(rows[1]!.textContent?.startsWith('·')).toBe(false);

      // 拖拽变宽后（经 200ms 尾沿节流）自动恢复单行
      vi.useFakeTimers();
      try {
        await act(async () => {
          mock.setWidth(520);
          vi.advanceTimersByTime(250);
        });
      } finally {
        vi.useRealTimers();
      }
      expect(statsRoot.classList.contains('flex-col')).toBe(false);
      expect(statsRoot.querySelectorAll('[data-stat-row]')).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('已停止回合换行时「已停止」留在首行且无尾点，从 ↑ 上行 token 起换到第二行', async () => {
    const mock = installWidthMock(360, [99, 46, 59, 40, 33], 100);
    try {
      await act(async () => {
        root.render(
          <MessageItem
            msg={richTurnEnd('cancelled')}
            sessionId="s-stopped"
            conclusionText="最终结论"
            turnCost={{ messageId: 'te-cancelled', cost: 0.45, currency: 'cny' }}
          />,
        );
      });

      const statsRoot = host.querySelector('.group\\/stats') as HTMLElement;
      expect(statsRoot.classList.contains('flex-col')).toBe(true);

      const prefix = statsRoot.firstElementChild as HTMLElement;
      expect(prefix.textContent).toContain('已停止');
      expect(prefix.textContent?.endsWith('·')).toBe(false);

      const rows = Array.from(statsRoot.querySelectorAll('[data-stat-row]'));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.textContent?.startsWith('↑ 3.93M (91.8%)')).toBe(true);

      // 变宽恢复单行时保留「已停止 · ↑ ...」之间的桥接点号
      vi.useFakeTimers();
      try {
        await act(async () => {
          mock.setWidth(560);
          vi.advanceTimersByTime(250);
        });
      } finally {
        vi.useRealTimers();
      }
      expect(statsRoot.classList.contains('flex-col')).toBe(false);
      expect(statsRoot.textContent).toContain('已停止·↑ 3.93M (91.8%)');
    } finally {
      mock.restore();
    }
  });
});
