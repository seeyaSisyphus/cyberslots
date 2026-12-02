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
 *  ⑥ 回答信息 tip 新增指标行（API 调用 / LLM 执行时间 / 工具调用 / 工具耗时 / 预估费用）：
 *     仅当 metrics / turnCost 传入时渲染；估算调用次数带 `≈`；缺省耗时显示 `—`。
 *     无 metrics / turnCost 时这 5 行必须完全不渲染（回归保护）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TurnStats } from './TurnParts';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

type TurnEndMsg = Extract<RemoteMessage, { kind: 'turn_end' }>;

describe('TurnStats · 移动端回合统计行与自适应换行', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // 新增指标行的标签走 i18n；钉死 zh 以免测试机 navigator.language 漂移。
    useI18nStore.setState({ locale: 'zh' });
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

  it('无 token / 无用时但有单回合指标时照常渲染（ⓘ tip 可达）', () => {
    // 可达性回归：早退条件若只判 metaParts/tokenParts，无 token 的回合整行不渲染，
    // 新指标与费用一条都看不到。
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-metrics-only',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
    };

    act(() => {
      root.render(
        <TurnStats
          msg={msg}
          turnTexts={[]}
          metrics={{ calls: 3, estimatedCalls: true, toolCalls: 0 }}
          onToast={() => undefined}
        />
      );
    });

    const btn = host.querySelector('button[aria-label="回答信息"]');
    expect(btn, 'ⓘ 按钮未渲染').toBeTruthy();
    act(() => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = host.textContent ?? '';
    expect(text).toContain('API 调用次数');
    expect(text).toContain('≈ 3');
    expect(text).toContain('工具调用次数');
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

  it('outputDurationMs=0 时保留 token 与用时，但不回退墙钟显示速率', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-no-rate',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
      durationMs: 12000,
      apiDurationMs: 8000,
      outputDurationMs: 0,
      usage: { inputTokens: 1200, outputTokens: 340 },
    };

    act(() => {
      root.render(<TurnStats msg={msg} turnTexts={['完成回答']} onToast={() => undefined} />);
    });

    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 与 apiDurationMs 均缺省时不回退墙钟 durationMs 冒算 t/s', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-no-timing',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
      durationMs: 12000,
      usage: { inputTokens: 1200, outputTokens: 340 },
    };

    act(() => {
      root.render(<TurnStats msg={msg} turnTexts={['完成回答']} onToast={() => undefined} />);
    });

    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 缺省而 apiDurationMs 在位时使用 apiDurationMs 计算 t/s', () => {
    const msg: TurnEndMsg = {
      kind: 'turn_end',
      id: 'te-api-fallback',
      turnId: 1,
      stopReason: 'completed',
      createdAt: Date.now(),
      durationMs: 12000,
      apiDurationMs: 4000,
      usage: { inputTokens: 1200, outputTokens: 340 },
    };

    act(() => {
      root.render(<TurnStats msg={msg} turnTexts={['完成回答']} onToast={() => undefined} />);
    });

    const text = host.textContent ?? '';
    expect(text).toContain('85.0 t/s');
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

  // ── 回答信息 tip 新增指标行（契约 203：用例必须「能红」——本组用例已在实现侧
  //    做坏过一次自检：把 `fmtInt(metrics.toolCalls)` 临时换成常量 '0' 后，
  //    第一/第二条用例的 `工具调用次数 → 3` 断言当场变红；改回实现后恢复绿。） ──
  const clickInfo = (): void => {
    const btn = host.querySelector('button[aria-label="回答信息"]') as HTMLButtonElement | null;
    expect(btn).toBeTruthy();
    act(() => {
      btn!.click();
    });
  };

  /** 信息卡是 grid-cols-[auto_1fr]，子节点按「标签 / 值」成对排列 —— 逐对取出，
   *  这样断言钉的是**该行的值**，不会被时间戳等其它文本里的数字假绿。 */
  const infoRows = (): Record<string, string> => {
    const grid = host.querySelector('.grid') as HTMLElement | null;
    expect(grid).toBeTruthy();
    const kids = Array.from(grid!.children) as HTMLElement[];
    const rows: Record<string, string> = {};
    for (let i = 0; i + 1 < kids.length; i += 2) {
      rows[kids[i].textContent ?? ''] = kids[i + 1].textContent ?? '';
    }
    return rows;
  };

  const statsMsg = (id: string): TurnEndMsg => ({
    kind: 'turn_end',
    id,
    turnId: 1,
    stopReason: 'completed',
    createdAt: Date.now(),
    durationMs: 60000,
  });

  it('点按 ⓘ 后信息卡渲染 5 行新指标（API 调用/LLM 时间/工具调用/工具耗时/预估费用）', () => {
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-x')}
          turnTexts={[]}
          onToast={() => undefined}
          metrics={{ calls: 5, estimatedCalls: false, llmMs: 42_000, toolCalls: 3, toolMs: 12_000 }}
          turnCost={{ messageId: 'te-x', cost: 0.42, currency: 'usd' }}
        />
      );
    });

    clickInfo();
    const text = host.textContent ?? '';
    expect(text).toContain('API 调用次数');
    expect(text).toContain('LLM 执行时间');
    expect(text).toContain('工具调用次数');
    expect(text).toContain('工具调用耗时');
    expect(text).toContain('预估费用');
    // 逐行钉值（不是「页面上某处出现过」）
    const rows = infoRows();
    expect(rows['API 调用次数']).toBe('5');
    expect(rows['LLM 执行时间']).toBe('42s');
    expect(rows['工具调用次数']).toBe('3');
    expect(rows['工具调用耗时']).toBe('12s');
    expect(rows['预估费用']).toBe('$0.42');
  });

  it('estimatedCalls 时调用次数带 ≈；llmMs/toolMs 缺省时对应值为 —', () => {
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-y')}
          turnTexts={[]}
          onToast={() => undefined}
          metrics={{ calls: 7, estimatedCalls: true, toolCalls: 2 }}
        />
      );
    });

    clickInfo();
    const text = host.textContent ?? '';
    const rows = infoRows();
    expect(rows['API 调用次数']).toBe('≈ 7');
    expect(rows['LLM 执行时间']).toBe('—');
    expect(rows['工具调用次数']).toBe('2');
    expect(rows['工具调用耗时']).toBe('—');
    // 未传 turnCost → 费用行不渲染
    expect(text).not.toContain('预估费用');
    expect(rows['预估费用']).toBeUndefined();
  });

  it('不传 metrics / turnCost 时新指标 5 行完全不渲染（回归保护）', () => {
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-z')}
          turnTexts={[]}
          onToast={() => undefined}
        />
      );
    });

    clickInfo();
    const text = host.textContent ?? '';
    // 信息卡本身确实打开了（既有行在位），排除「没展开所以断言空过」的假绿
    expect(text).toContain('完成时间');
    expect(text).not.toContain('API 调用次数');
    expect(text).not.toContain('LLM 执行时间');
    expect(text).not.toContain('工具调用次数');
    expect(text).not.toContain('工具调用耗时');
    expect(text).not.toContain('预估费用');
  });

  it('传入 conclusionText 时按共享结论真源显示/复制结论，传空串隐藏结论钮，未传回退末段正文', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    // 1) 传入多段合并结论（例如完整方案 + 补充说明）
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-conc-1')}
          turnTexts={['过程陈述', '完整方案', '补充说明']}
          conclusionText={'完整方案\n\n补充说明'}
          onToast={() => undefined}
        />,
      );
    });
    const copyConcBtn = host.querySelector('button[aria-label="只复制最终结论"]') as HTMLButtonElement | null;
    expect(copyConcBtn).toBeTruthy();
    act(() => {
      copyConcBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith('完整方案\n\n补充说明');

    // 2) 传入空串（无独立结论）→ 隐藏「只复制最终结论」按钮
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-conc-2')}
          turnTexts={['仅有过程陈述']}
          conclusionText=""
          onToast={() => undefined}
        />,
      );
    });
    expect(host.querySelector('button[aria-label="只复制最终结论"]')).toBeNull();
    expect(host.querySelector('button[aria-label="复制回答"]')).toBeTruthy();

    // 3) 不传 conclusionText → 向后兼容回退到 turnTexts 末段
    writeText.mockClear();
    act(() => {
      root.render(
        <TurnStats
          msg={statsMsg('te-conc-3')}
          turnTexts={['上一段', '最后一段']}
          onToast={() => undefined}
        />,
      );
    });
    const fallbackBtn = host.querySelector('button[aria-label="只复制最终结论"]') as HTMLButtonElement | null;
    expect(fallbackBtn).toBeTruthy();
    act(() => {
      fallbackBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith('最后一段');
  });
});
