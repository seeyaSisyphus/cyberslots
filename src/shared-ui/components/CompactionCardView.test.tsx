/**
 * @vitest-environment jsdom
 *
 * CompactionCardView（跨端共享表现层）契约测试：
 *  ① labels 由调用端注入（共享层不依赖 i18n，无 provider 也能渲染）；
 *  ② spinner 只在进行态出现；
 *  ③ failed 分支使用 .text-err（class 形式，不再有 inline color-mix）；
 *  ④ wrapMetrics 切换指标行排版（移动端 flex-wrap / 桌面端单行）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CompactionCardView, type CompactionCardViewLabels } from './CompactionCardView';

const LABELS: CompactionCardViewLabels = {
  failed: 'COMPACT_FAILED',
  notCompacted: 'NOT_COMPACTED',
  compacting: 'COMPACTING',
  autoCompacted: 'AUTO_COMPACTED',
  compacted: 'COMPACTED',
  tokensSaved: 'TOKENS_SAVED',
};

const COMPLETED_TITLE = '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k';

describe('CompactionCardView (shared-ui)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  const render = (node: JSX.Element): void => {
    act(() => {
      root.render(node);
    });
  };

  it('labels 由调用端注入（无 i18n provider 也可渲染）', () => {
    render(
      <CompactionCardView
        title={COMPLETED_TITLE}
        status="completed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.textContent).toContain('COMPACTED');
    expect(container.textContent).toContain('TOKENS_SAVED');
    expect(container.textContent).toContain('−922k');
    expect(container.textContent).not.toContain('已压缩上下文');
  });

  it('spinner 只在「进行中」态出现', () => {
    render(
      <CompactionCardView
        title="正在压缩上下文…"
        status="in_progress"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();
    expect(container.textContent).toContain('COMPACTING');
    expect(container.querySelector('.activity-text')).not.toBeNull();

    render(
      <CompactionCardView
        title={COMPLETED_TITLE}
        status="completed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
  });

  it('兜底压缩卡显示状态未知，不再渲染 spinner 或已压缩', () => {
    render(
      <CompactionCardView
        title="正在压缩上下文…"
        status="in_progress"
        fallbackSettled
        labels={{ ...LABELS, unknown: 'UNKNOWN' }}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.textContent).toContain('UNKNOWN');
    expect(container.textContent).not.toContain('COMPACTING');
    expect(container.textContent).not.toContain('COMPACTED');
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
  });

  it('failed 分支使用 .text-err（class 形式）并铺出注入文案', () => {
    render(
      <CompactionCardView
        title="Compaction failed: Nothing to compact (session too small)"
        status="failed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.textContent).toContain('COMPACT_FAILED');
    expect(container.textContent).toContain('Nothing to compact (session too small)');
    expect(container.querySelector('.text-err')).not.toBeNull();
    expect(container.querySelector('.activity-text')).toBeNull();
    // 不再使用移动端旧实现的 inline color-mix
    expect(container.innerHTML).not.toContain('color-mix');
  });

  it('wrapMetrics=true → 指标行为 flex-wrap；false → 单行', () => {
    const metricsRow = (): HTMLElement | null => {
      const rows = Array.from(container.querySelectorAll('div'));
      return (
        rows.find(
          (el) =>
            el.className.includes('font-mono') &&
            el.className.includes('pl-[21px]') &&
            el.className.includes('tabular-nums'),
        ) ?? null
      );
    };

    render(
      <CompactionCardView
        title={COMPLETED_TITLE}
        status="completed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
        wrapMetrics
      />,
    );
    const wrapped = metricsRow();
    expect(wrapped).not.toBeNull();
    expect(wrapped!.className).toContain('flex-wrap');
    expect(wrapped!.className).toContain('gap-y-0.5');

    render(
      <CompactionCardView
        title={COMPLETED_TITLE}
        status="completed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
        wrapMetrics={false}
      />,
    );
    const single = metricsRow();
    expect(single).not.toBeNull();
    expect(single!.className).not.toContain('flex-wrap');
    expect(single!.className).toContain('gap-1.5');
  });

  it('不可解析但非空标题 → 如实铺原文（绝不冒认「已压缩」）', () => {
    render(
      <CompactionCardView
        title="Compaction failed: Nothing to compact (session too small)"
        status="completed"
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    expect(container.textContent).toContain('Nothing to compact (session too small)');
    expect(container.textContent).not.toContain('COMPACTED');
  });

  it('完成态无指标但带附加说明 → 铺出兜底原文（fallback 分支）', () => {
    render(
      <CompactionCardView
        text={'已压缩上下文\n第一行说明\n第二行说明'}
        labels={LABELS}
        spinner={<span data-testid="spinner" />}
      />,
    );
    const body = container.querySelector('.whitespace-pre-wrap');
    expect(body).not.toBeNull();
    expect(body!.textContent).toBe('已压缩上下文\n第一行说明\n第二行说明');
  });

  it('canceled 分支用 notCompacted 文案，且空白不可解析标题返回 null', () => {
    render(
      <CompactionCardView title="正在压缩上下文…" status="canceled" labels={LABELS} spinner={<span />} />,
    );
    expect(container.textContent).toContain('NOT_COMPACTED');

    render(<CompactionCardView title="   " status="completed" labels={LABELS} spinner={<span />} />);
    expect(container.firstElementChild).toBeNull();
  });
});
