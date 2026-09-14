/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { describe, expect, it, vi } from 'vitest';

import { CodeEditor } from './CodeEditor';
import { computeLineDiff, EMPTY_LINE_DIFF } from '@shared/diffRows';

describe('CodeEditor 编辑态 git gutter', () => {
  it('在行号行左缘渲染 add / mod / del 同口径色条', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onChange = vi.fn<(next: string) => void>();

    // b 被删除（红条挂到块后第 2 行），d 为纯新增（第 3 行绿色）。
    const draft = 'a\nc\nd';
    const lineDiff = computeLineDiff('a\nb\nc', draft);
    await act(async () => {
      root.render(<CodeEditor draft={draft} ext="ts" lineDiff={lineDiff} onChange={onChange} />);
    });

    expect(host.querySelector('.pv-diff-gutter-del')?.textContent).toContain('2');
    expect(host.querySelector('.pv-diff-gutter-add')?.textContent).toContain('3');

    // 相邻 del+add 合并为 mod（琥珀），与预览态/桌面端同一 diffRows 口径。
    const modDraft = 'a\nB';
    await act(async () => {
      root.render(<CodeEditor draft={modDraft} ext="ts" lineDiff={computeLineDiff('a\nb', modDraft)} onChange={onChange} />);
    });
    expect(host.querySelector('.pv-diff-gutter-mod')?.textContent).toContain('2');
    expect(host.querySelector('.pv-diff-gutter-del')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('未保存草稿更新且 diff 集合变化时刷新 gutter；无 diff 时不产出色条', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onChange = vi.fn<(next: string) => void>();

    const before = 'a\nb';
    await act(async () => {
      root.render(<CodeEditor draft={before} ext="ts" lineDiff={EMPTY_LINE_DIFF} onChange={onChange} />);
    });
    expect(host.querySelector('[class*="pv-diff-gutter"]')).toBeNull();

    const after = 'a\nB';
    await act(async () => {
      root.render(<CodeEditor draft={after} ext="ts" lineDiff={computeLineDiff(before, after)} onChange={onChange} />);
    });
    expect(host.querySelector('.pv-diff-gutter-mod')?.textContent).toContain('2');

    await act(async () => root.unmount());
    host.remove();
  });
});
