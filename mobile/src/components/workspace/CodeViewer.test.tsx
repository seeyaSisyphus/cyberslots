/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useI18nStore } from '../../i18n';

import { CodeViewer, type CodeViewerSelection } from './CodeViewer';
import { computeLineDiff, EMPTY_LINE_DIFF } from '@shared/diffRows';

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('CodeViewer 只读渲染', () => {
  it('渲染行号 + hljs token，并给修改块行挂 amber gutter', async () => {
    const host = document.createElement('div');
    host.style.height = '300px';
    document.body.appendChild(host);
    const root = createRoot(host);
    const text = `const a = 1;
const b = 3;
`;
    const lineDiff = computeLineDiff(`const a = 1;
const b = 2;
`, text);
    await act(async () => {
      root.render(<CodeViewer text={text} ext="ts" lineDiff={lineDiff} />);
    });
    const rows = host.querySelectorAll('.pv-row');
    expect(rows).toHaveLength(3);
    expect(host.querySelector('.hljs-keyword')).toBeTruthy();
    expect(host.querySelector('.pv-diff-gutter-mod')?.textContent).toContain('2');
    await act(async () => root.unmount());
    host.remove();
  });

  it('空文件显示占位，不产出行元素', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<CodeViewer text="" ext="txt" lineDiff={EMPTY_LINE_DIFF} />);
    });
    expect(host.textContent).toContain('空文件');
    expect(host.querySelector('.pv-row')).toBeNull();
    await act(async () => root.unmount());
    host.remove();
  });
});

describe('CodeViewer 选区「添加到对话」气泡', () => {
  beforeAll(() => {
    // jsdom 无布局引擎：Range 几何 API 是生产代码计算气泡锚点的必经路径，stub 之。
    const rect = { left: 10, right: 100, top: 10, bottom: 30, width: 90, height: 20 } as unknown as DOMRect;
    const rectList = [rect] as unknown as DOMRectList;
    Range.prototype.getClientRects = () => rectList;
    Range.prototype.getBoundingClientRect = () => rect;
  });

  it('选中文本 → 气泡浮现（portal 到 body）→ 点击回调快照与行号并收起', async () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      host.style.height = '300px';
      document.body.appendChild(host);
      const root = createRoot(host);
      const text = 'const a = 1;\nconst b = 2;\n';
      const onAddSelection = vi.fn<(sel: CodeViewerSelection) => void>();
      await act(async () => {
        root.render(<CodeViewer text={text} ext="ts" lineDiff={EMPTY_LINE_DIFF} onAddSelection={onAddSelection} />);
      });

      // 模拟用户长按选中第 2 行代码文本。
      const row2 = host.querySelectorAll('.pv-row')[1]!;
      const code2 = row2.querySelector('.pv-code')!;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(code2);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('添加到对话'));
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      expect(onAddSelection).toHaveBeenCalledWith({ text: 'const b = 2;', startLine: 2, endLine: 2 });
      // 点击后气泡收起、原生选区被清空。
      expect(Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent?.includes('添加到对话'))).toBe(false);
      expect(sel?.isCollapsed).toBe(true);

      await act(async () => root.unmount());
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('选区收起（collapsed）或移出后气泡隐藏；未传 onAddSelection 时不渲染气泡', async () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      host.style.height = '300px';
      document.body.appendChild(host);
      const root = createRoot(host);
      const text = 'const a = 1;\n';
      const onAddSelection = vi.fn<(sel: CodeViewerSelection) => void>();
      await act(async () => {
        root.render(<CodeViewer text={text} ext="ts" lineDiff={EMPTY_LINE_DIFF} onAddSelection={onAddSelection} />);
      });
      const row1 = host.querySelectorAll('.pv-row')[0]!;
      const code1 = row1.querySelector('.pv-code')!;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(code1);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent?.includes('添加到对话'))).toBe(true);

      // 选区被清空 → 气泡收起。
      sel?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent?.includes('添加到对话'))).toBe(false);

      // 未传回调：整条链路关闭，选中也无气泡。
      await act(async () => {
        root.render(<CodeViewer text={text} ext="ts" lineDiff={EMPTY_LINE_DIFF} />);
      });
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent?.includes('添加到对话'))).toBe(false);
      expect(onAddSelection).not.toHaveBeenCalled();

      await act(async () => root.unmount());
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
