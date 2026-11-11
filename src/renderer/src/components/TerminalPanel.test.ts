// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import {
  TERMINAL_SCROLLBAR_GUTTER,
  calculateTerminalDimensions,
  fitTerminal,
  readCellSize,
} from './TerminalPanel';

/** 模拟 xterm 实例与内部渲染数据 */
function createMockTerminal(opts?: {
  cols?: number;
  rows?: number;
  cellW?: number;
  cellH?: number;
}): Terminal {
  const cellW = opts?.cellW ?? 8;
  const cellH = opts?.cellH ?? 17;
  let currentCols = opts?.cols ?? 80;
  let currentRows = opts?.rows ?? 24;
  const mockClear = vi.fn();
  const mockResize = vi.fn((cols: number, rows: number) => {
    currentCols = cols;
    currentRows = rows;
  });

  const element = document.createElement('div');
  element.className = 'terminal xterm';

  const mockTerm = {
    element,
    get cols() {
      return currentCols;
    },
    get rows() {
      return currentRows;
    },
    resize: mockResize,
    _core: {
      _renderService: {
        dimensions: {
          css: {
            cell: { width: cellW, height: cellH },
          },
        },
        clear: mockClear,
      },
    },
  } as unknown as Terminal & {
    resize: ReturnType<typeof vi.fn>;
    _core: { _renderService: { clear: ReturnType<typeof vi.fn> } };
  };

  return mockTerm;
}

describe('readCellSize', () => {
  it('正确从 _core._renderService 读取单元格宽高', () => {
    const term = createMockTerminal({ cellW: 7.8, cellH: 16 });
    expect(readCellSize(term)).toEqual({ w: 7.8, h: 16 });
  });

  it('缺失 element 时返回 null', () => {
    const term = { element: null } as unknown as Terminal;
    expect(readCellSize(term)).toBeNull();
  });
});

describe('calculateTerminalDimensions', () => {
  it('精准扣除 host padding 与滚动条安全间隙 TERMINAL_SCROLLBAR_GUTTER，杜绝文字与滚动条重合', () => {
    const cellW = 8;
    const cellH = 16;
    const term = createMockTerminal({ cols: 80, rows: 24, cellW, cellH });

    const host = document.createElement('div');
    // 模拟容器：宽 800px，高 400px
    Object.defineProperty(host, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 400, configurable: true });
    host.style.paddingLeft = '10px';
    host.style.paddingRight = '2px';
    host.style.paddingTop = '6px';
    host.style.paddingBottom = '6px';

    const dims = calculateTerminalDimensions(term, host);
    expect(dims).not.toBeNull();

    // 可用宽 = 800 - 10 - 2 = 788px
    // 扣除安全间距 14px 后内容宽 = 788 - 14 = 774px
    // 列数 = floor(774 / 8) = 96
    const expectedCols = Math.floor((800 - 10 - 2 - TERMINAL_SCROLLBAR_GUTTER) / cellW);
    // 可用高 = 400 - 6 - 6 = 388px，行数 = floor(388 / 16) = 24
    const expectedRows = Math.floor((400 - 6 - 6) / cellH);

    expect(dims?.cols).toBe(expectedCols);
    expect(dims?.rows).toBe(expectedRows);

    // 核心契约验证：文字最右侧像素绝不落入右边缘滚动条区域
    const textRightEdge = 10 + dims!.cols * cellW; // 10 + 96 * 8 = 778px
    // 垂直滚动条贴在右侧，位置在 host 内部右边缘（x >= 800 - 2 - 4 = 794px 附近）
    const scrollbarLeftEdge = 800 - 2 - 4; // 794px
    // 文字与滚动条之间的空隙必须 >= 10px
    expect(scrollbarLeftEdge - textRightEdge).toBeGreaterThanOrEqual(10);
  });

  it('容器尺寸为 0（如初始 hidden）时优雅返回 null，不抛异常', () => {
    const term = createMockTerminal();
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: 0, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 0, configurable: true });

    expect(calculateTerminalDimensions(term, host)).toBeNull();
  });

  it('极窄容器时保证保底 2 列与 1 行', () => {
    const term = createMockTerminal({ cellW: 10, cellH: 20 });
    const host = document.createElement('div');
    // 可用宽度仅 15px，扣除 14px gutter 后不足 1 列，应保底为 2 列
    Object.defineProperty(host, 'clientWidth', { value: 15, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 25, configurable: true });

    const dims = calculateTerminalDimensions(term, host);
    expect(dims).toEqual({ cols: 2, rows: 1 });
  });
});

describe('fitTerminal', () => {
  it('尺寸变化时清屏并调用 term.resize', () => {
    const term = createMockTerminal({ cols: 50, rows: 10, cellW: 8, cellH: 16 });
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: 600, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 300, configurable: true });

    const dims = fitTerminal(term, host);
    expect(dims).not.toBeNull();
    expect(term.cols).toBe(dims?.cols);
    expect(term.rows).toBe(dims?.rows);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((term as any)._core._renderService.clear).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((term as any).resize).toHaveBeenCalledWith(dims?.cols, dims?.rows);
  });

  it('尺寸相同时不产生重复 resize 与 clear 调用', () => {
    const term = createMockTerminal({ cols: 80, rows: 24, cellW: 8, cellH: 16 });
    const host = document.createElement('div');
    // 精确构造与现有 80×24 一致的 host
    // (contentW / 8) = 80 => contentW = 640 => availW = 654
    Object.defineProperty(host, 'clientWidth', { value: 654, configurable: true });
    // (availH / 16) = 24 => availH = 384
    Object.defineProperty(host, 'clientHeight', { value: 384, configurable: true });

    const dims = fitTerminal(term, host);
    expect(dims?.cols).toBe(80);
    expect(dims?.rows).toBe(24);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((term as any)._core._renderService.clear).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((term as any).resize).not.toHaveBeenCalled();
  });
});
