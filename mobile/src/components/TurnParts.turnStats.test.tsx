/**
 * @vitest-environment jsdom
 *
 * 手机端回合统计行（TurnStats）单行展示与自适应换行测试。
 *
 * 契约：
 *  ① 单行放得下时，按钮 + 状态/用时 + 间隔符 + token 统计同行并列呈现；
 *  ② 放不下换行时，第一行为按钮 + 状态（如「已停止」）+ 用时（如「106m 57s」），
 *     token 统计（↑上行 · ↓下行 · t/s 速率）独立放置在第二行；
 *  ③ 换行时第一行末尾无多余点号 ·，第二行开头无多余点号 ·；
 *  ④ 无 token 统计时仅展示第一行用时与状态，不生成空第二行；
 *  ⑤ 无内容时返回 null。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TurnStats } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';

type TurnEndMsg = Extract<RemoteMessage, { kind: 'turn_end' }>;

describe('TurnStats · 移动端回合统计行与自适应换行', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('无任何统计数据且未停止时返回 null', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-1',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
    };

    act(() => {
      root.render(
        <TurnStats
          msg={msg}
          turnTexts={[]}
          onToast={() => undefined}
        />
      );
    });

    expect(host.firstElementChild).toBeNull();
  });

  it('正常有 token 与用时，默认单行展示', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-2',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
      durationMs: 12000,
      usage: {
        inputTokens: 1200,
        outputTokens: 340,
      },
      outputDurationMs: 4000,
    };

    act(() => {
      root.render(
        <TurnStats
          msg={msg}
          turnTexts={['完成回答']}
          onToast={() => undefined}
        />
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('12s');
    expect(text).toContain('↑ 1.2k');
    expect(text).toContain('↓ 340');
    expect(text).toContain('85.0 t/s');

    // 默认单行排布（不带 flex-col）
    const flexContainer = host.querySelector('.flex');
    expect(flexContainer?.classList.contains('flex-col')).toBe(false);
  });

  it('放不下时自适应换行：第一行包含已停止与用时，第二行包含 token 统计', async () => {
    // 模拟用户截图中的数据：已停止、用时 106m 57s、8.27M (99.3%)、452.4k、87.5 t/s
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-3',
      turnId: 1,
      createdAt: Date.now(),
      stopReason: 'cancelled',
      durationMs: 6417000, // 106m 57s
      usage: {
        inputTokens: 8270000,
        cachedInputTokens: 8212110, // ~99.3%
        outputTokens: 452400,
      },
      outputDurationMs: 5170000,
    };

    // 在挂载前劫持 ResizeObserver，触发 check 时模拟小屏宽度（available < needed）
    class MockSmallResizeObserver {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        // 模拟小屏：available 150px，needed (160 + ...) > 150px
        const container = host.querySelector('.-my-1') as HTMLElement;
        const meta = host.querySelector('.-my-1 .shrink-0') as HTMLElement;
        if (container) Object.defineProperty(container, 'clientWidth', { value: 150, configurable: true });
        if (meta) Object.defineProperty(meta, 'offsetWidth', { value: 160, configurable: true });
        this.cb();
      }
      unobserve() {}
      disconnect() {}
    }

    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockSmallResizeObserver as unknown as typeof ResizeObserver;
    try {
      await act(async () => {
        root.render(
          <TurnStats
            msg={msg}
            turnTexts={['结论文本']}
            onToast={() => undefined}
          />
        );
      });

      // 触发换行后容器应切为 flex-col
      const outerFlex = host.querySelector('.-my-1 > .flex');
      expect(outerFlex?.classList.contains('flex-col')).toBe(true);

      // 第一行为 meta 区域：含已停止与 106m 57s
      const firstRow = outerFlex?.firstElementChild as HTMLElement;
      expect(firstRow).toBeTruthy();
      expect(firstRow.textContent).toContain('已停止');
      expect(firstRow.textContent).toContain('106m 57s');
      expect(firstRow.textContent).not.toContain('8.27M');

      // 第二行为 token 区域：含 token 与 t/s
      const secondRow = outerFlex?.lastElementChild as HTMLElement;
      expect(secondRow).toBeTruthy();
      expect(secondRow).not.toBe(firstRow);
      expect(secondRow.textContent).toContain('8.27M');
      expect(secondRow.textContent).toContain('452.4k');
      expect(secondRow.textContent).toContain('t/s');
      expect(secondRow.textContent).not.toContain('已停止');
      expect(secondRow.textContent).not.toContain('106m 57s');
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });

  it('仅有用时与已停止而无 token 统计时，单行渲染且无空第二行', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-4',
      turnId: 1,
      createdAt: Date.now(),
      stopReason: 'cancelled',
      durationMs: 45000,
    };

    act(() => {
      root.render(
        <TurnStats
          msg={msg}
          turnTexts={[]}
          onToast={() => undefined}
        />
      );
    });

    const text = host.textContent ?? '';
    expect(text).toContain('已停止');
    expect(text).toContain('45s');
    expect(text).not.toContain('↑');
    expect(text).not.toContain('↓');

    // 只有一个子区域，不换行
    const outerFlex = host.querySelector('.-my-1 > .flex');
    expect(outerFlex?.classList.contains('flex-col')).toBe(false);
  });
});
