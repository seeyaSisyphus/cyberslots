/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { describe, expect, it } from 'vitest';

import { CodeViewer } from './CodeViewer';
import { computeLineDiff, EMPTY_LINE_DIFF } from './diffRows';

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
