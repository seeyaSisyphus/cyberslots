// @vitest-environment jsdom
// setSegments 原位还原回归测试：回退/队列编辑把消息回填输入框时，
// 文件胶囊必须按 msg.text 里的 `名(路径)` 标记位置重建，而不是等
// value 回填 effect 统一追加到正文末尾。

import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import ChipInput, { type ChipInputHandle } from './ChipInput';

const FILE_PATH = 'C:\\proj\\src\\foo.ts';

interface Harness {
  container: HTMLDivElement;
  root: Root;
  ref: RefObject<ChipInputHandle>;
  value: string;
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>，
  // 不再能赋给 ChipInput 的具名回调 props。
  onChange: Mock<(v: string) => void>;
  onFileChipsChange: Mock<(refs: { name: string; path: string; dir: boolean }[]) => void>;
}

function mount(): Harness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const ref = createRef<ChipInputHandle>();
  const value = '';
  const onChange: Mock<(v: string) => void> = vi.fn();
  const onFileChipsChange: Mock<(refs: { name: string; path: string; dir: boolean }[]) => void> = vi.fn();
  act(() => {
    root.render(
      <ChipInput
        ref={ref}
        value={value}
        onChange={onChange}
        onFileChipsChange={onFileChipsChange}
      />,
    );
  });
  return { container, root, ref, value, onChange, onFileChipsChange };
}

function rerender(h: Harness, value: string): void {
  act(() => {
    h.root.render(
      <ChipInput
        ref={h.ref}
        value={value}
        onChange={h.onChange}
        onFileChipsChange={h.onFileChipsChange}
      />,
    );
  });
}

describe('ChipInput.setSegments', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('文件胶囊在正文前 → 回填后仍在正文前，且受控 value 重渲染不再把胶囊追加到末尾', async () => {
    const h = mount();
    await act(async () => {});
    const serializedBeforeTrim = `foo.ts(${FILE_PATH}) 正文`;

    act(() => {
      h.ref.current?.setSegments([
        { type: 'file', name: 'foo.ts', path: FILE_PATH },
        { type: 'text', text: ' 正文' },
      ]);
    });

    const el = h.container.querySelector<HTMLElement>('[data-composer-input]')!;
    const chip = el.querySelector<HTMLElement>('[data-filepath]');
    expect(chip).not.toBeNull();
    expect(el.textContent?.replace(/\u00A0/g, ' ')).toBe('foo.ts 正文');
    // chip 是第一个 DOM 节点，后面的 nbsp + 正文才算原位置。
    expect(el.firstElementChild).toBe(chip);
    expect(h.ref.current?.getSerializedText().replace(/\u00A0/g, ' ').trim()).toBe(serializedBeforeTrim);

    // emit 出的受控 value 带胶囊后的 nbsp（序列化为普通空格）。
    expect(h.onChange).toHaveBeenLastCalledWith(' 正文');
    expect(h.onFileChipsChange).toHaveBeenLastCalledWith([
      { name: 'foo.ts', path: FILE_PATH, dir: false },
    ]);

    // 模拟 React 提交受控 value：修复前 value effect 会把 text 写回 DOM，
    // 再把旧胶囊统一 append 到末尾，导致顺序翻转。
    rerender(h, ' 正文');
    await act(async () => {});
    const rerendered = h.container.querySelector<HTMLElement>('[data-composer-input]')!;
    expect(rerendered.firstElementChild?.getAttribute('data-filepath')).toBe(FILE_PATH);
    expect(rerendered.textContent?.replace(/\u00A0/g, ' ')).toBe('foo.ts 正文');

    act(() => h.root.unmount());
  });

  it('正文在前文件胶囊在后 → 顺序同样保持', async () => {
    const h = mount();
    await act(async () => {});

    act(() => {
      h.ref.current?.setSegments([
        { type: 'text', text: '帮我看看 ' },
        { type: 'file', name: 'foo.ts', path: FILE_PATH },
      ]);
    });

    const el = h.container.querySelector<HTMLElement>('[data-composer-input]')!;
    expect(el.textContent?.replace(/\u00A0/g, ' ').trimEnd()).toBe('帮我看看 foo.ts');
    expect(el.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(el.lastElementChild?.getAttribute('data-filepath')).toBe(FILE_PATH);
    expect(h.ref.current?.getSerializedText().trim()).toBe(`帮我看看 foo.ts(${FILE_PATH})`);

    act(() => h.root.unmount());
  });

  it('同路径文件胶囊可重复插入：一条消息多处引用同一文件', async () => {
    const h = mount();
    await act(async () => {});

    act(() => {
      h.ref.current?.insertFileChip('foo.ts', FILE_PATH);
    });
    act(() => {
      h.ref.current?.insertFileChip('foo.ts', FILE_PATH);
    });

    const el = h.container.querySelector<HTMLElement>('[data-composer-input]')!;
    const chips = el.querySelectorAll<HTMLElement>(`[data-filepath]`);
    expect(chips.length).toBe(2);
    expect(h.onFileChipsChange).toHaveBeenLastCalledWith([
      { name: 'foo.ts', path: FILE_PATH, dir: false },
      { name: 'foo.ts', path: FILE_PATH, dir: false },
    ]);
    expect(h.ref.current?.getSerializedText().replace(/\u00A0/g, ' ').trim()).toBe(
      `foo.ts(${FILE_PATH}) foo.ts(${FILE_PATH})`,
    );

    act(() => h.root.unmount());
  });
});
