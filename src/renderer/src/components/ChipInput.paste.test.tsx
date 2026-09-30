// @vitest-environment jsdom
//
// 大段纯文本粘贴走 insertHTML 的**接线锚点**。
//
// 背景：`document.execCommand('insertText')` 在 contenteditable 上把每个 '\n' 落成
// 一个块级元素，耗时随行数超线性（真实 Chromium 实测 1.0k 行 1.6s → 13.6k 行 317s，
// 每翻倍约 ×4），粘贴大段代码/日志会整窗假死；且它会把行首空格改写成 nbsp、
// 末尾凭空多一个换行。改走 `insertHTML` 后快 100~2000 倍且逐字节保真，并保留原生撤销。
//
// 分工：
//   · **真实行为**（耗时 / 保真 / 撤销 / 光标）由真实 Chromium 探针坐实 ——
//     `probes/_chip-paste/_chip-paste-probe.cjs`（改动前后各跑一次，输出可逐格对照）；
//   · **函数本体**（第一组）锁通道选择与载荷形状 —— 哪种文本走哪条命令、
//     HTML 载荷是否按行转义并拼 `<br>`、失败时是否兜底；
//   · **接线**（第二组）挂载真实组件、派发真实 paste 事件，锁「调用点真的接上了」——
//     本仓有「测试说绿、接线却整段消失」的前科，只测函数本体时把调用点改回
//     insertText 仍会全绿，那正是假死回归的形态。
//
// 注意：接线组用 createRoot 挂载，afterEach 必须 unmount（见下方 mounted 注释）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import ChipInput, { insertPlainText, type ChipInputHandle } from './ChipInput';

/** 记录 execCommand 调用并按需返回成功/失败。 */
function spyExecCommand(returnValue = true): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => returnValue);
  (document as unknown as { execCommand: unknown }).execCommand = spy;
  return spy;
}

/** 挂载真实 ChipInput（接线测试用；只测函数本体的用例不需要）。 */
function mountInput(): { container: HTMLDivElement; root: Root; ref: RefObject<ChipInputHandle> } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const ref = createRef<ChipInputHandle>();
  act(() => {
    root.render(<ChipInput ref={ref} value="" onChange={() => {}} />);
  });
  mounted.push({ root, container });
  return { container, root, ref };
}

/** 已挂载的根：afterEach 必须 unmount —— 只清 document.body 不 unmount 会让
 *  React 删 portal 容器时抛 NotFoundError（unhandled error → 退出码 1，
 *  用例全绿也阻断打包，由 test/packGate.smoke.test.ts 守门）。 */
const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function unmountAll(): void {
  for (const { root, container } of mounted.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
}

/** 向输入框派发真实的 paste 事件（与用户 Ctrl+V 同一条 onPaste）。 */
function dispatchPaste(el: HTMLElement, plain: string, html?: string): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      getData: (type: string) => (type === 'text/plain' ? plain : type === 'text/html' ? (html ?? '') : ''),
      items: [],
    },
  });
  el.dispatchEvent(event);
}

describe('insertPlainText 通道选择', () => {
  let spy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    spy = spyExecCommand(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  });

  it('单行文本走 insertText（无 O(n²) 风险，行为与历史一致）', () => {
    insertPlainText('hello world');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('insertText', false, 'hello world');
  });

  it('空串直接短路 —— 不得调用任何命令（insertHTML(\'\') 会插入多余换行）', () => {
    insertPlainText('');
    expect(spy).not.toHaveBeenCalled();
  });

  it('多行文本走 insertHTML，且按行拼 <br>', () => {
    insertPlainText('a\nb');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('insertHTML', false, 'a<br>b');
  });

  it('多行文本的 HTML 元字符必须转义（否则会被当成标签解析）', () => {
    insertPlainText('<script>x</script>\n&amp; &lt;');
    const [, , html] = spy.mock.calls[0]!;
    expect(html).toBe('&lt;script&gt;x&lt;/script&gt;<br>&amp;amp; &amp;lt;');
    // 断言没有任何未转义的尖括号（唯一允许的是我们拼的 <br>）
    expect(html.replace(/<br>/g, '')).not.toMatch(/[<>]/);
  });

  it('CRLF / 孤立 CR 归一为 LF（与 Chromium 的 insertText 同口径）', () => {
    insertPlainText('a\r\nb\rc');
    expect(spy).toHaveBeenCalledWith('insertHTML', false, 'a<br>b<br>c');
  });

  it('保留行首空格与行尾空格（不得改写成 nbsp）', () => {
    insertPlainText('    indented\n  tail  ');
    const [, , html] = spy.mock.calls[0]!;
    expect(html).toBe('    indented<br>  tail  ');
    expect(html).not.toMatch(/ /);
  });

  it('空行 → 连续 <br>（不得丢行）', () => {
    insertPlainText('a\n\nb');
    expect(spy).toHaveBeenCalledWith('insertHTML', false, 'a<br><br>b');
  });

  it('insertHTML 不可用（返回 false）→ 兜底回退 insertText，不丢内容', () => {
    spy.mockReturnValue(false);
    insertPlainText('a\nb');
    expect(spy).toHaveBeenNthCalledWith(1, 'insertHTML', false, 'a<br>b');
    expect(spy).toHaveBeenNthCalledWith(2, 'insertText', false, 'a\nb');
  });

  it('insertHTML 成功（返回 true）→ 不得再走 insertText（否则内容重复插入）', () => {
    insertPlainText('a\nb');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls.every((c) => c[0] === 'insertHTML')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 接线锚点：上面测的是函数本体，这里测**调用点真的接上了**。
//
// 为什么必须单独锁：本仓有「文档/测试说已交付、工作区接线却整段消失」的前科。
// 把 `onPaste` 里的 `insertPlainText(text)` 改回 `execCommand('insertText')`，
// 上面 9 例仍然全绿 —— 那正是 14s 假死回归的形态。这两条用例专门盯接线。
// ---------------------------------------------------------------------------
describe('ChipInput.onPaste 接线（真实 paste 事件）', () => {
  let spy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    spy = spyExecCommand(true);
  });

  afterEach(() => {
    unmountAll();
    vi.restoreAllMocks();
    delete (document as unknown as { execCommand?: unknown }).execCommand;
    document.body.innerHTML = '';
  });

  it('多行纯文本粘贴 → onPaste 走 insertHTML（不是 insertText）', async () => {
    const { container } = mountInput();
    await act(async () => {});
    const el = container.querySelector<HTMLElement>('[data-composer-input]')!;

    act(() => {
      dispatchPaste(el, 'a\nb\nc');
    });

    expect(spy).toHaveBeenCalledWith('insertHTML', false, 'a<br>b<br>c');
    expect(spy.mock.calls.some((c) => c[0] === 'insertText')).toBe(false);
  });

  it('「复制提问」回粘（text/html 带 data-cyberslots-copy）的多行正文 → 也走 insertHTML', async () => {
    const { container } = mountInput();
    await act(async () => {});
    const el = container.querySelector<HTMLElement>('[data-composer-input]')!;

    // 与 buildQuestionCopyHtml 产物同形：正文整段在一个文本节点里（\n 原样保留）。
    const body = '第一行\n第二行\n第三行';
    const html = `<div data-cyberslots-copy="1">${body}</div>`;
    act(() => {
      dispatchPaste(el, body, html);
    });

    // 关键：这条路径此前被漏掉（walk → putText 仍走 execCommand），
    // 粘贴长回答会 O(n²) 卡死。
    expect(spy.mock.calls.some((c) => c[0] === 'insertHTML')).toBe(true);
  });

  it('单行纯文本粘贴 → 仍走 insertText（行为与历史一致）', async () => {
    const { container } = mountInput();
    await act(async () => {});
    const el = container.querySelector<HTMLElement>('[data-composer-input]')!;

    act(() => {
      dispatchPaste(el, 'hello');
    });

    expect(spy).toHaveBeenCalledWith('insertText', false, 'hello');
    expect(spy.mock.calls.some((c) => c[0] === 'insertHTML')).toBe(false);
  });
});
