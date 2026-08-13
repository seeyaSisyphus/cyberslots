// @vitest-environment jsdom
// 输入框「全选 → 复制/剪切带图」的全选判定单测：isFullSelection 用「选中文本
// == 全文」判定 Ctrl+A 是否覆盖整个 editable（图片缩略图在 editable 之外，无法
// 被文本选择覆盖，故全选判定是决定图片是否随复制/剪切带走的唯一闸口）。

import { describe, expect, it } from 'vitest';

import { isFullSelection } from './ChipInput';

/** 造一个 contentEditable div 并设置全文，返回 { el, select }。 */
function setup(html: string): { el: HTMLDivElement; select: (start?: number, end?: number) => void } {
  const el = document.createElement('div');
  el.contentEditable = 'true';
  el.innerHTML = html;
  document.body.appendChild(el);
  const select = (start = 0, end?: number): void => {
    const textLen = (el.textContent ?? '').length;
    const endPos = end ?? textLen;
    const range = document.createRange();
    // 用 tree walker 找到覆盖 [start, end) 的文本节点边界，模拟浏览器选区。
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let acc = 0;
    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;
    let node: Text | null;
    while ((node = walk.nextNode() as Text | null)) {
      const len = node.textContent?.length ?? 0;
      if (startNode === null && acc + len > start) {
        startNode = node;
        startOffset = start - acc;
      }
      if (acc + len >= endPos) {
        endNode = node;
        endOffset = endPos - acc;
        break;
      }
      acc += len;
    }
    if (startNode && endNode) {
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
    }
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  };
  return { el, select };
}

describe('isFullSelection', () => {
  it('纯文本全选 → true', () => {
    const { el, select } = setup('hello world');
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(true);
  });

  it('部分选中（只选一半）→ false', () => {
    const { el, select } = setup('hello world');
    select(0, 5);
    expect(isFullSelection(el, window.getSelection()!)).toBe(false);
  });

  it('折叠光标（未选中任何文本）→ false', () => {
    const { el } = setup('hello world');
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(isFullSelection(el, sel)).toBe(false);
  });

  it('含胶囊（chip 文本计入全文）的全选 → true', () => {
    const { el, select } = setup('这是正文 <span data-chip="1" data-name="f" data-path="/x/f.ts">f.ts</span> 结尾');
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(true);
  });

  it('空 editable（无文本）→ false（由 isEmpty 分支另行处理纯图片场景）', () => {
    const { el, select } = setup('');
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(false);
  });
});
