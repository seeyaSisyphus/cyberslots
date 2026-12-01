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

  it('多行 <br> 纯文本全选 → true', () => {
    const { el, select } = setup('第一行<br>第二行');
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(true);
  });

  it('多行 <br> + 多个文件胶囊全选 → true', () => {
    const { el, select } = setup(
      '第一行 <span data-chip="1" data-name="a.ts" data-path="/x/a.ts">a.ts</span>\u00A0<br>第二行 <span data-chip="1" data-name="b.tsx" data-path="/x/b.tsx">b.tsx</span>\u00A0',
    );
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(true);
  });

  it('<div> 块级换行（含空行与末尾哨兵 <br>）全选 → true', () => {
    const { el, select } = setup('<div>第一行</div><div><br></div><div>第二行</div>');
    select();
    expect(isFullSelection(el, window.getSelection()!)).toBe(true);

    // 末尾哨兵 <br> 不被选区覆盖时，仍应判定为全选。
    const { el: el2 } = setup('第一行<br>第二行<br>');
    const range = document.createRange();
    range.setStart(el2.firstChild!, 0);
    range.setEnd(el2.childNodes[2]!, 3);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(isFullSelection(el2, sel)).toBe(true);
  });

  it('多行部分选中（只选第一行或漏选末尾胶囊）→ false', () => {
    const { el, select } = setup('第一行<br>第二行');
    select(0, 3);
    expect(isFullSelection(el, window.getSelection()!)).toBe(false);

    const { el: elWithChip, select: selectWithChip } = setup(
      '第一行<br>第二行 <span data-chip="1" data-name="a.ts" data-path="/x/a.ts">a.ts</span>\u00A0',
    );
    selectWithChip(0, 7); // '第一行' + '第二行 '，未包含 a.ts
    expect(isFullSelection(elWithChip, window.getSelection()!)).toBe(false);
  });

  it('仅含文件胶囊（选区覆盖胶囊节点，即使 Selection.toString() 为空）→ true', () => {
    const { el } = setup('<span data-chip="1" data-name="a.ts" data-path="/x/a.ts">a.ts</span>\u00A0');
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(isFullSelection(el, sel)).toBe(true);
  });

  it('无选区或选区落在输入框外部 → false', () => {
    const { el } = setup('hello world');
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    expect(isFullSelection(el, sel)).toBe(false);

    const outside = document.createElement('div');
    outside.textContent = 'hello world';
    document.body.appendChild(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    sel.addRange(range);
    expect(isFullSelection(el, sel)).toBe(false);
  });

  it('模拟真实 Chromium Selection.toString()（<br> 产出 \\n 且跳过 user-select:none 胶囊）仍判定为全选 → true', () => {
    const { el } = setup(
      '第一行 <span data-chip="1" data-name="a.ts" data-path="/x/a.ts">a.ts</span>\u00A0<br>第二行 <span data-chip="1" data-name="b.tsx" data-path="/x/b.tsx">b.tsx</span>\u00A0',
    );
    const range = document.createRange();
    range.selectNodeContents(el);
    const chromiumLikeSel = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      // 真实 Chromium 下 <br> 产出 \n，且 .oc-file-chip 的 user-select:none 使胶囊文字被省略。
      toString: () => '第一行 \u00A0\n第二行 \u00A0',
    } as unknown as Selection;
    expect(isFullSelection(el, chromiumLikeSel)).toBe(true);
  });
});
