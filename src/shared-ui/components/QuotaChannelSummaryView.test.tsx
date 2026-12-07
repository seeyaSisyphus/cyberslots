// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  QuotaChannelSummaryView,
  type QuotaChannelLineItem,
} from './QuotaChannelSummaryView';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: JSX.Element): void {
  act(() => {
    root.render(node);
  });
}

function spanByText(text: string): HTMLElement | null {
  return (
    Array.from(container.querySelectorAll<HTMLElement>('span')).find(
      (span) => span.textContent === text,
    ) ?? null
  );
}

function labelSpan(text: string): HTMLElement | null {
  return (
    Array.from(container.querySelectorAll<HTMLElement>('span.truncate')).find(
      (span) => span.textContent === text,
    ) ?? null
  );
}

describe('QuotaChannelSummaryView', () => {
  it('channels 为空时渲染 null', () => {
    render(<QuotaChannelSummaryView channels={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('多通道多窗口：行布局、色阶、高亮、resetsText 与 stale 提示', () => {
    const channels: QuotaChannelLineItem[] = [
      {
        key: 'claude',
        dotClass: 'bg-ok',
        label: 'Claude',
        highlight: true,
        percent: 42,
        tone: 'ok',
        windows: [
          { window: '5h', label: '5h', percent: 42, tone: 'ok', resetsText: 'in 2h' },
          { window: 'weekly', label: '7d', percent: 88, tone: 'warn' },
        ],
      },
      {
        key: 'codex',
        dotClass: 'bg-err',
        label: 'Codex',
        percent: 7,
        tone: 'err',
        resetsText: 'in 1d',
      },
    ];

    render(<QuotaChannelSummaryView channels={channels} staleText="stale 5m" className="custom" />);

    const summary = container.firstElementChild;
    expect(summary?.className).toContain('space-y-1');
    expect(summary?.className).toContain('custom');

    // 无 windows 的通道回落到单条 5h 窗口，百分比/resetsText 取通道级字段
    expect(container.textContent).toContain('Claude');
    expect(container.textContent).toContain('Codex');
    expect(container.textContent).toContain('42%');
    expect(container.textContent).toContain('88%');
    expect(container.textContent).toContain('7%');
    expect(container.textContent).toContain('in 2h');
    expect(container.textContent).toContain('in 1d');

    // 色阶按窗口 tone 映射
    expect(spanByText('42%')?.className).toContain('text-ok');
    expect(spanByText('88%')?.className).toContain('text-warn');
    expect(spanByText('7%')?.className).toContain('text-err');

    // highlight 只影响通道名，不改变点标
    expect(labelSpan('Claude')?.className).toContain('font-medium');
    expect(labelSpan('Claude')?.className).toContain('text-ink');
    expect(labelSpan('Codex')?.className).toContain('text-ink-faint');

    // 第二个通道前插入跨列间隔行，通道名跨自身窗口行数
    const spacer = container.querySelector<HTMLElement>('div[aria-hidden="true"]');
    expect(spacer?.style.gridRow).toBe('3');
    expect(spacer?.style.gridColumn).toBe('1 / -1');
    const claudeLabel = labelSpan('Claude')?.parentElement;
    expect(claudeLabel?.style.gridColumn).toBe('1');
    expect(claudeLabel?.style.gridRow).toBe('1 / span 2');
    const codexLabel = labelSpan('Codex')?.parentElement;
    expect(codexLabel?.style.gridRow).toBe('4');

    // 无 resetsText 的窗口渲染等宽占位，有 resetsText 的窗口渲染文本
    expect(container.querySelectorAll('span[aria-hidden="true"][style*="grid-column: 4"]').length).toBe(1);
    expect(spanByText('in 2h')?.style.gridColumn).toBe('4');
    expect(spanByText('in 1d')?.style.gridColumn).toBe('4');

    const stale = container.querySelector<HTMLElement>('[data-account-stale]');
    expect(stale?.textContent).toBe('stale 5m');
  });

  it('未传 staleText / className 时不渲染 stale 行且使用默认容器类', () => {
    const channels: QuotaChannelLineItem[] = [
      {
        key: 'solo',
        dotClass: 'bg-ok',
        label: 'Solo',
        percent: 100,
        tone: 'ok',
        windows: [{ window: '5h', label: '5h', percent: 100, tone: 'ok' }],
      },
    ];

    render(<QuotaChannelSummaryView channels={channels} />);

    expect(container.querySelector('[data-account-stale]')).toBeNull();
    const summary = container.firstElementChild;
    expect(summary?.className).toContain('space-y-1');
    expect(summary?.className).not.toContain('undefined');
    expect(container.querySelector('div[aria-hidden="true"]')).toBeNull();
    expect(spanByText('100%')?.className).toContain('text-ok');
  });
});
